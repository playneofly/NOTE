const SESSION_TTL = 60 * 60 * 24 * 30;
const encoder = new TextEncoder();
let socialTablesReady = null;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function randomId() {
  return crypto.randomUUID();
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

async function digest(value) {
  return toBase64(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function derivePassword(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromBase64(salt), iterations: 100000, hash: "SHA-256" }, key, 256);
  return toBase64(bits);
}

function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const item = cookie.split(";").map(v => v.trim()).find(v => v.startsWith(name + "="));
  return item ? item.slice(name.length + 1) : null;
}

function sessionCookie(token, maxAge = SESSION_TTL) {
  return `note_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

async function currentUser(request, env) {
  const token = cookieValue(request, "note_session");
  if (!token) return null;
  const tokenHash = await digest(token);
  const row = await env.DB.prepare(
    "SELECT users.id, users.username, users.display_name, users.avatar_url, users.created_at FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?"
  ).bind(tokenHash, Math.floor(Date.now() / 1000)).first();
  return row || null;
}

async function ensureSocialTables(env) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS post_likes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, post_id))`,
    `CREATE TABLE IF NOT EXISTS post_reposts (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, post_id))`,
    `CREATE TABLE IF NOT EXISTS post_bookmarks (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, post_id))`,
    `CREATE TABLE IF NOT EXISTS post_interactions (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('like','repost','bookmark')), active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id,post_id,kind))`,
    `CREATE INDEX IF NOT EXISTS idx_post_interactions_post_kind_active ON post_interactions(post_id,kind,active)`,
    `CREATE INDEX IF NOT EXISTS idx_post_interactions_user_active ON post_interactions(user_id,active,kind)`,
    `CREATE TABLE IF NOT EXISTS post_replies (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 500), created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS post_quotes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 500), created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, type TEXT NOT NULL, post_id TEXT REFERENCES posts(id) ON DELETE CASCADE, read_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(user_id, actor_id, type, post_id))`,
    `CREATE INDEX IF NOT EXISTS idx_post_likes_post ON post_likes(post_id)`,
    `CREATE INDEX IF NOT EXISTS idx_post_reposts_post ON post_reposts(post_id)`,
    `CREATE INDEX IF NOT EXISTS idx_post_bookmarks_user ON post_bookmarks(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_post_replies_post ON post_replies(post_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_post_quotes_post ON post_quotes(post_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)`
  ];
  // Run schema creation as one D1 batch instead of 11 sequential round trips.
  await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  // One-time, repeat-safe migration from the legacy interaction tables.
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at) SELECT user_id,post_id,'like',1,created_at,datetime('now') FROM post_likes"),
    env.DB.prepare("INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at) SELECT user_id,post_id,'repost',1,created_at,datetime('now') FROM post_reposts"),
    env.DB.prepare("INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at) SELECT user_id,post_id,'bookmark',1,created_at,datetime('now') FROM post_bookmarks")
  ]);
}

async function ensureSocialTablesOnce(env) {
  if (!socialTablesReady) {
    socialTablesReady = ensureSocialTables(env).catch(error => {
      socialTablesReady = null;
      throw error;
    });
  }
  return socialTablesReady;
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (path === "/api/posts" || path.startsWith("/api/posts/") || path.startsWith("/api/users/") || path === "/api/bookmarks" || path === "/api/search" || path === "/api/diagnostics" || path === "/api/interactions") await ensureSocialTablesOnce(env);

  if (path === "/api/health" && method === "GET") return json({ ok: true, service: "NOTE API" });
  if (path === "/api/interactions" && method === "GET") {
    const viewer = await currentUser(request, env);
    if (!viewer) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    const ids = [...new Set((url.searchParams.get("ids") || "").split(",").map(v => v.trim()).filter(Boolean))].slice(0,100);
    if (!ids.length) return json({ posts: [] });
    if (ids.some(id => id.length > 128)) return json({ error: "شناسه نوشته نامعتبر است." }, 400);
    const placeholders = ids.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      "SELECT p.id,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=p.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked FROM posts p WHERE p.id IN ("+placeholders+")"
    ).bind(viewer.id, viewer.id, viewer.id, ...ids).all();
    return json({ posts: rows.results || [], serverTime: Date.now() });
  }

  if (path === "/api/diagnostics" && method === "GET") {
    const checks = {};
    for (const table of ["users", "sessions", "posts", "post_interactions"]) {
      try {
        const found = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = ?").bind(table).first();
        checks[table] = found ? "ok" : "missing";
      } catch (error) { checks[table] = "error"; console.error("NOTE diagnostic", table, error); }
    }
    return json({ ok: Object.values(checks).every(v => v === "ok"), database: env.DB ? "bound" : "missing", tables: checks });
  }

  if (path === "/api/register" && method === "POST") {
    const input = await request.json().catch(() => null);
    if (!input) return json({ error: "درخواست نامعتبر است." }, 400);
    const username = String(input.username || "").trim().toLowerCase();
    const displayName = String(input.displayName || "").trim();
    const password = String(input.password || "");
    if (!/^[a-z0-9_]{3,20}$/.test(username)) return json({ error: "یوزرنیم باید ۳ تا ۲۰ حرف انگلیسی، عدد یا _ باشد." }, 400);
    if (displayName.length < 1 || displayName.length > 40) return json({ error: "نام نمایشی باید حداکثر ۴۰ کاراکتر باشد." }, 400);
    if (password.length < 8 || password.length > 128) return json({ error: "رمز عبور باید حداقل ۸ کاراکتر باشد." }, 400);
    let stage = "password_salt";
    let createdUserId = null;
    try {
      const salt = toBase64(crypto.getRandomValues(new Uint8Array(16)));
      stage = "password_hash";
      const passwordHash = await derivePassword(password, salt);
      const id = randomId();
      createdUserId = id;
      stage = "insert_user";
      try {
        await env.DB.prepare("INSERT INTO users (id, username, display_name, password_hash, password_salt) VALUES (?, ?, ?, ?, ?)")
          .bind(id, username, displayName, passwordHash, salt).run();
      } catch (error) {
        const message = String(error?.message || error);
        console.error("NOTE register user insert failed:", message);
        if (/unique|constraint/i.test(message)) return json({ error: "این یوزرنیم قبلاً ثبت شده است." }, 409);
        throw error;
      }
      stage = "ensure_sessions_table";
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)").run();
      stage = "create_session_token";
      const token = toBase64(crypto.getRandomValues(new Uint8Array(32)));
      stage = "hash_session_token";
      const tokenHash = await digest(token);
      stage = "insert_session";
      await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(tokenHash, id, Math.floor(Date.now() / 1000) + SESSION_TTL).run();
      stage = "complete";
      return json({ user: { id, username, display_name: displayName } }, 201, { "set-cookie": sessionCookie(token) });
    } catch (error) {
      const detail = String(error?.message || error).slice(0, 240);
      if (createdUserId) {
        try {
          await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(createdUserId).run();
        } catch (cleanupError) {
          console.error("NOTE register rollback failed:", cleanupError);
        }
      }
      console.error("NOTE register failed at", stage, error);
      return json({ error: "خطای ثبت‌نام", stage, detail }, 500);
    }
  }

  if (path === "/api/login" && method === "POST") {
    const input = await request.json().catch(() => null);
    if (!input) return json({ error: "درخواست نامعتبر است." }, 400);
    const username = String(input.username || "").trim().toLowerCase();
    const password = String(input.password || "");
    const user = await env.DB.prepare("SELECT id, username, display_name, password_hash, password_salt FROM users WHERE username = ?").bind(username).first();
    if (!user || await derivePassword(password, user.password_salt) !== user.password_hash) {
      return json({ error: "یوزرنیم یا رمز عبور اشتباه است." }, 401);
    }
    const token = toBase64(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(await digest(token), user.id, Math.floor(Date.now() / 1000) + SESSION_TTL).run();
    return json({ user: { id: user.id, username: user.username, display_name: user.display_name } }, 200, { "set-cookie": sessionCookie(token) });
  }

  if (path === "/api/logout" && method === "POST") {
    const token = cookieValue(request, "note_session");
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await digest(token)).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (path === "/api/settings" && (method === "GET" || method === "PUT")) {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      is_private INTEGER NOT NULL DEFAULT 0,
      mention_policy TEXT NOT NULL DEFAULT 'everyone',
      reply_policy TEXT NOT NULL DEFAULT 'everyone',
      notify_likes INTEGER NOT NULL DEFAULT 1,
      notify_reposts INTEGER NOT NULL DEFAULT 1,
      notify_replies INTEGER NOT NULL DEFAULT 1,
      notify_follows INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`).run();
    await env.DB.prepare("INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)").bind(user.id).run();
    if (method === "GET") {
      const settings = await env.DB.prepare("SELECT is_private, mention_policy, reply_policy, notify_likes, notify_reposts, notify_replies, notify_follows FROM user_settings WHERE user_id=?").bind(user.id).first();
      return json({ settings });
    }
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object") return json({ error: "درخواست تنظیمات نامعتبر است." }, 400);
    const mention = ["everyone","following"].includes(input.mentionPolicy) ? input.mentionPolicy : "everyone";
    const reply = ["everyone","following"].includes(input.replyPolicy) ? input.replyPolicy : "everyone";
    const bit = v => v === true || v === 1 ? 1 : 0;
    await env.DB.prepare(`UPDATE user_settings SET is_private=?, mention_policy=?, reply_policy=?,
      notify_likes=?, notify_reposts=?, notify_replies=?, notify_follows=?, updated_at=datetime('now') WHERE user_id=?`)
      .bind(bit(input.privateAccount), mention, reply, bit(input.notifyLikes), bit(input.notifyReposts), bit(input.notifyReplies), bit(input.notifyFollows), user.id).run();
    return json({ ok: true });
  }

  if (path === "/api/password" && method === "PUT") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    const input = await request.json().catch(() => null);
    const currentPassword = String(input?.currentPassword || "");
    const newPassword = String(input?.newPassword || "");
    if (newPassword.length < 8 || newPassword.length > 128) return json({ error: "رمز جدید باید بین ۸ تا ۱۲۸ کاراکتر باشد." }, 400);
    const row = await env.DB.prepare("SELECT password_hash, password_salt FROM users WHERE id=?").bind(user.id).first();
    if (!row || await derivePassword(currentPassword, row.password_salt) !== row.password_hash) return json({ error: "رمز عبور فعلی صحیح نیست." }, 403);
    const salt = toBase64(crypto.getRandomValues(new Uint8Array(16)));
    const hash = await derivePassword(newPassword, salt);
    await env.DB.prepare("UPDATE users SET password_hash=?, password_salt=? WHERE id=?").bind(hash, salt, user.id).run();
    return json({ ok: true });
  }

  if (path === "/api/account" && method === "DELETE") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    const input = await request.json().catch(() => null);
    const password = String(input?.password || "");
    const row = await env.DB.prepare("SELECT password_hash, password_salt FROM users WHERE id=?").bind(user.id).first();
    if (!row || await derivePassword(password, row.password_salt) !== row.password_hash) return json({ error: "برای حذف حساب، رمز عبور فعلی را درست وارد کن." }, 403);
    await env.DB.prepare("DELETE FROM users WHERE id=?").bind(user.id).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (path === "/api/blocks" && (method === "GET" || method === "POST")) {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_blocks (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, blocked_user_id),
      CHECK (user_id <> blocked_user_id)
    )`).run();
    if (method === "GET") {
      const rows = await env.DB.prepare("SELECT u.username, u.display_name, u.avatar_url FROM user_blocks b JOIN users u ON u.id=b.blocked_user_id WHERE b.user_id=? ORDER BY b.created_at DESC").bind(user.id).all();
      return json({ blocks: rows.results || [] });
    }
    const input = await request.json().catch(() => null);
    const username = String(input?.username || "").trim().toLowerCase();
    const target = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(username).first();
    if (!target) return json({ error: "این کاربر پیدا نشد." }, 404);
    if (target.id === user.id) return json({ error: "نمی‌توانی خودت را مسدود کنی." }, 400);
    await env.DB.prepare("INSERT OR IGNORE INTO user_blocks (user_id, blocked_user_id) VALUES (?, ?)").bind(user.id, target.id).run();
    return json({ ok: true });
  }
  if (path.startsWith("/api/blocks/") && method === "DELETE") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    const username = decodeURIComponent(path.slice("/api/blocks/".length)).toLowerCase();
    await env.DB.prepare("DELETE FROM user_blocks WHERE user_id=? AND blocked_user_id=(SELECT id FROM users WHERE username=?)").bind(user.id, username).run();
    return json({ ok: true });
  }

  if (path === "/api/me" && method === "GET") {
    const user = await currentUser(request, env);
    return user ? json({ user }) : json({ user: null });
  }

  if (path === "/api/profile" && method === "PUT") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "ابتدا وارد حساب شوید." }, 401);
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object") return json({ error: "درخواست نامعتبر است." }, 400);
    const existing = await env.DB.prepare("SELECT display_name,bio,location,website,avatar_url,cover_url FROM users WHERE id=?").bind(user.id).first();
    if (!existing) return json({ error: "کاربر پیدا نشد." }, 404);
    const displayName = String(input.displayName ?? existing.display_name ?? "").trim();
    const bio = String(input.bio ?? existing.bio ?? "").trim();
    const location = String(input.location ?? existing.location ?? "").trim();
    const website = String(input.website ?? existing.website ?? "").trim();
    const hasAvatar = Object.prototype.hasOwnProperty.call(input, "avatarUrl") || Object.prototype.hasOwnProperty.call(input, "avatar");
    const hasBanner = Object.prototype.hasOwnProperty.call(input, "bannerUrl") || Object.prototype.hasOwnProperty.call(input, "banner") || Object.prototype.hasOwnProperty.call(input, "coverUrl");
    const avatarUrl = String(input.avatarUrl ?? input.avatar ?? existing.avatar_url ?? "").trim();
    const coverUrl = String(input.bannerUrl ?? input.banner ?? input.coverUrl ?? existing.cover_url ?? "").trim();
    if (displayName.length < 1 || displayName.length > 40) return json({ error: "نام نمایشی باید بین ۱ تا ۴۰ کاراکتر باشد." }, 400);
    if (bio.length > 160) return json({ error: "بیوگرافی حداکثر ۱۶۰ کاراکتر است." }, 400);
    if (location.length > 60) return json({ error: "موقعیت مکانی بیش از حد طولانی است." }, 400);
    if (website.length > 200) return json({ error: "آدرس وب‌سایت بیش از حد طولانی است." }, 400);
    if (website) {
      let parsedWebsite;
      try { parsedWebsite = new URL(website); } catch { return json({ error: "آدرس وب‌سایت معتبر نیست." }, 400); }
      if (!["http:","https:"].includes(parsedWebsite.protocol) || website.length > 500) return json({ error: "آدرس وب‌سایت باید با http یا https شروع شود." }, 400);
    }
    const validImage = value => !value || (value.length <= 280000 && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/.test(value));
    if ((hasAvatar && !validImage(avatarUrl)) || (hasBanner && !validImage(coverUrl))) return json({ error: "تصویر نامعتبر یا بیش از حد بزرگ است. تصویر را دوباره انتخاب کنید." }, 400);
    await env.DB.prepare("UPDATE users SET display_name=?, bio=?, location=?, website=?, avatar_url=?, cover_url=?, updated_at=datetime('now') WHERE id=?")
      .bind(displayName, bio, location, website, avatarUrl, coverUrl, user.id).run();
    const profile = await env.DB.prepare("SELECT id, username, display_name, bio, location, website, avatar_url, cover_url, created_at FROM users WHERE id=?").bind(user.id).first();
    return json({ ok: true, profile, user: profile });
  }


  if(path.startsWith("/api/users/")&&(path.endsWith("/followers")||path.endsWith("/following"))&&method==="GET"){
    const viewer=await currentUser(request,env);if(!viewer)return json({error:"ابتدا وارد حساب شوید."},401);
    const isFollowers=path.endsWith("/followers"),suffix=isFollowers?"/followers":"/following";
    const username=decodeURIComponent(path.slice("/api/users/".length,-suffix.length)).toLowerCase();
    const target=await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(username).first();
    if(!target)return json({error:"کاربر پیدا نشد."},404);
    const sql=isFollowers?"SELECT u.username,u.display_name,u.avatar_url FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.following_id=? ORDER BY f.created_at DESC LIMIT 100":"SELECT u.username,u.display_name,u.avatar_url FROM follows f JOIN users u ON u.id=f.following_id WHERE f.follower_id=? ORDER BY f.created_at DESC LIMIT 100";
    const rows=await env.DB.prepare(sql).bind(target.id).all();return json({users:rows.results||[]});
  }
  if (method === "GET") {
    const parts = path.split("/");
    if (parts.length === 6 && parts[1] === "api" && parts[2] === "users" && parts[4] === "interactions" && ["likes","reposts","bookmarks"].includes(parts[5])) {
      const viewer = await currentUser(request, env);
      if (!viewer) return json({ error: "ابتدا وارد حساب شوید." }, 401);
      const username = decodeURIComponent(parts[3]).trim().toLowerCase();
      const target = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(username).first();
      if (!target) return json({ error: "کاربر پیدا نشد." }, 404);
      if (target.id !== viewer.id) return json({ error: "این فهرست فقط در پروفایل خودت قابل مشاهده است." }, 403);
      const kind = parts[5] === "likes" ? "like" : parts[5] === "reposts" ? "repost" : "bookmark";
      const rows = await env.DB.prepare("SELECT p.id,p.body,p.created_at,p.user_id AS author_id,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,(SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=p.id) AS replies_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=p.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked,i.updated_at AS interaction_at FROM post_interactions i JOIN posts p ON p.id=i.post_id JOIN users u ON u.id=p.user_id WHERE i.user_id=? AND i.kind=? AND i.active=1 ORDER BY i.updated_at DESC LIMIT 100").bind(viewer.id,viewer.id,viewer.id,viewer.id,kind).all();
      return json({ posts: rows.results || [] });
    }
  }

  if (path.startsWith("/api/users/") && method === "GET") {
    const username = decodeURIComponent(path.slice("/api/users/".length)).trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) return json({ error: "نام کاربری نامعتبر است." }, 400);
    const viewer = await currentUser(request, env);
    if (!viewer) return json({ error: "برای مشاهده پروفایل‌ها ابتدا وارد حساب شوید." }, 401);
    const profile = await env.DB.prepare(`
      SELECT u.id, u.username, u.display_name, u.bio, u.location, u.website, u.avatar_url, u.cover_url, u.created_at,
      (SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) AS followers_count,
      (SELECT COUNT(*) FROM follows f WHERE f.follower_id=u.id) AS following_count,
      (SELECT COUNT(*) FROM posts p WHERE p.user_id=u.id) AS posts_count,
      CASE WHEN ? IS NOT NULL AND EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=? AND f.following_id=u.id) THEN 1 ELSE 0 END AS is_following,
      CASE WHEN ? = u.id THEN 1 ELSE 0 END AS is_me
      FROM users u WHERE u.username=?`).bind(viewer?.id || null, viewer?.id || null, viewer?.id || null, username).first();
    if (!profile) return json({ error: "کاربر پیدا نشد." }, 404);
    const privacy = await env.DB.prepare("SELECT is_private FROM user_settings WHERE user_id=?").bind(profile.id).first().catch(()=>null);
    const canSeePosts = !privacy?.is_private || profile.is_me || profile.is_following;
    const posts = canSeePosts ? await env.DB.prepare("SELECT p.id,p.body,p.created_at,p.user_id AS author_id,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,(SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=p.id) AS replies_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=p.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked FROM posts p JOIN users u ON u.id=p.user_id WHERE p.user_id=? ORDER BY p.created_at DESC,p.rowid DESC LIMIT 50").bind(viewer.id,viewer.id,viewer.id,profile.id).all() : {results:[]};
    profile.is_private = !!privacy?.is_private;
    return json({ profile, posts: posts.results || [], posts_hidden: !canSeePosts });
  }

  if ((path.startsWith("/api/users/") && path.endsWith("/follow")) && (method === "POST" || method === "DELETE")) {
    const viewer = await currentUser(request, env);
    if (!viewer) return json({ error: "برای دنبال‌کردن وارد حساب شوید." }, 401);
    const username = decodeURIComponent(path.slice("/api/users/".length, -"/follow".length)).trim().toLowerCase();
    const target = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(username).first();
    if (!target) return json({ error: "کاربر پیدا نشد." }, 404);
    if (target.id === viewer.id) return json({ error: "نمی‌توانید خودتان را دنبال کنید." }, 400);
    if (method === "POST") {
      await env.DB.prepare("INSERT OR IGNORE INTO follows (follower_id, following_id) VALUES (?, ?)").bind(viewer.id, target.id).run();
      await env.DB.prepare("INSERT OR IGNORE INTO notifications (id,user_id,actor_id,type,post_id) VALUES (?,?,?,?,NULL)").bind(randomId(),target.id,viewer.id,"follow").run();
    } else {
      await env.DB.prepare("DELETE FROM follows WHERE follower_id=? AND following_id=?").bind(viewer.id, target.id).run();
    }
    return json({ ok: true, following: method === "POST" });
  }


  const socialUser=await currentUser(request,env);
  const postParts=path.split("/");
  if(postParts.length===5&&postParts[1]==="api"&&postParts[2]==="posts"&&["like","repost","bookmark","reply","quote"].includes(postParts[4])){
    if(method!=="POST")return json({error:"متد درخواست برای این عملیات مجاز نیست.",allowed:"POST"},405,{allow:"POST"});
    if(!socialUser)return json({error:"برای انجام این کار ابتدا وارد حساب شوید."},401);
    let postId,action;
    try{postId=decodeURIComponent(postParts[3]);action=postParts[4]}catch{return json({error:"شناسه نوشته نامعتبر است."},400)}
    if(!postId||postId.length>128)return json({error:"شناسه نوشته نامعتبر است."},400);
    const target=await env.DB.prepare("SELECT id,user_id FROM posts WHERE id=?").bind(postId).first();
    if(!target)return json({error:"نوشته پیدا نشد."},404);
    let input;
    try{input=await request.json()}catch{return json({error:"بدنه درخواست باید JSON معتبر باشد."},400)}
    if(!input||typeof input!=="object"||Array.isArray(input))return json({error:"ساختار درخواست نامعتبر است."},400);
    if(input.postId!==postId||input.action!==action)return json({error:"شناسه نوشته یا نوع عملیات با مسیر API مطابقت ندارد."},400);
    if(["like","repost","bookmark"].includes(action)){
      if(input.operation!=="set"||typeof input.active!=="boolean")return json({error:"درخواست باید وضعیت نهایی active را مشخص کند."},400);
      // Idempotent write: retries and repeated requests cannot flip the state twice.
      const kind=action;
      await env.DB.prepare(
        "INSERT INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at) VALUES (?,?,?, ?,datetime('now'),datetime('now')) ON CONFLICT(user_id,post_id,kind) DO UPDATE SET active=excluded.active,updated_at=datetime('now')"
      ).bind(socialUser.id,postId,kind,input.active?1:0).run();
      const finalState=await env.DB.prepare(
        "SELECT EXISTS(SELECT 1 FROM post_interactions WHERE user_id=? AND post_id=? AND kind='like' AND active=1) AS liked,(SELECT COUNT(*) FROM post_interactions WHERE post_id=? AND kind='like' AND active=1) AS likesCount,EXISTS(SELECT 1 FROM post_interactions WHERE user_id=? AND post_id=? AND kind='repost' AND active=1) AS reposted,(SELECT COUNT(*) FROM post_interactions WHERE post_id=? AND kind='repost' AND active=1) AS repostsCount,EXISTS(SELECT 1 FROM post_interactions WHERE user_id=? AND post_id=? AND kind='bookmark' AND active=1) AS bookmarked"
      ).bind(socialUser.id,postId,postId,socialUser.id,postId,postId,socialUser.id,postId).first();
      if(!finalState)throw new Error("D1 did not return the final interaction state");
      const state={liked:Number(finalState.liked)===1,likesCount:Math.max(0,Number(finalState.likesCount)||0),reposted:Number(finalState.reposted)===1,repostsCount:Math.max(0,Number(finalState.repostsCount)||0),bookmarked:Number(finalState.bookmarked)===1};
      const finalActive=action==="like"?state.liked:action==="repost"?state.reposted:state.bookmarked;
      const count=action==="like"?state.likesCount:action==="repost"?state.repostsCount:null;
      if(finalActive&&target.user_id!==socialUser.id&&action!=="bookmark"){
        // Notification delivery must never turn a committed interaction into
        // an apparent API failure; the interaction state is already durable.
        try{
          await env.DB.prepare("INSERT OR IGNORE INTO notifications (id,user_id,actor_id,type,post_id) VALUES (?,?,?,?,?)").bind(randomId(),target.user_id,socialUser.id,action,postId).run();
        }catch(notificationError){console.error("NOTE interaction notification failed:",notificationError);}
      }
      return json({ok:true,postId,action,...state,active:finalActive,count});
    }
    const body=String(input?.body||"").trim();
    if(!body||body.length>500)return json({error:"متن باید بین ۱ تا ۵۰۰ کاراکتر باشد."},400);
    const id=randomId(),table=action==="reply"?"post_replies":"post_quotes";
    await env.DB.prepare("INSERT INTO "+table+" (id,user_id,post_id,body) VALUES (?,?,?,?)").bind(id,socialUser.id,postId,body).run();
    if(target.user_id!==socialUser.id)await env.DB.prepare("INSERT OR IGNORE INTO notifications (id,user_id,actor_id,type,post_id) VALUES (?,?,?,?,?)").bind(randomId(),target.user_id,socialUser.id,action,postId).run();
    const repliesCount=action==="reply"?(await env.DB.prepare("SELECT COUNT(*) AS n FROM post_replies WHERE post_id=?").bind(postId).first())?.n:undefined;
    return json({ok:true,id,postId,action,...(action==="reply"?{repliesCount:Math.max(0,Number(repliesCount)||0)}:{})},201);
  }
  if(path==="/api/bookmarks"&&method==="GET"){
    if(!socialUser)return json({error:"ابتدا وارد حساب شوید."},401);
    const rows=await env.DB.prepare("SELECT p.id,p.body,p.created_at,p.user_id AS author_id,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,(SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=p.id) AS replies_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,1 AS is_bookmarked FROM post_interactions b JOIN posts p ON p.id=b.post_id JOIN users u ON u.id=p.user_id WHERE b.user_id=? AND b.kind='bookmark' AND b.active=1 ORDER BY b.created_at DESC LIMIT 100").bind(socialUser.id,socialUser.id,socialUser.id).all();
    return json({posts:rows.results||[]});
  }
  if(path==="/api/notifications"&&(method==="GET"||method==="POST")){
    if(!socialUser)return json({error:"ابتدا وارد حساب شوید."},401);
    if(method==="POST"){await env.DB.prepare("UPDATE notifications SET read_at=datetime('now') WHERE user_id=? AND read_at IS NULL").bind(socialUser.id).run();return json({ok:true});}
    const rows=await env.DB.prepare("SELECT n.id,n.type,n.post_id,n.created_at,n.read_at,u.username,u.display_name,u.avatar_url FROM notifications n JOIN users u ON u.id=n.actor_id WHERE n.user_id=? ORDER BY n.created_at DESC LIMIT 100").bind(socialUser.id).all();
    const unread=await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL").bind(socialUser.id).first();
    return json({notifications:rows.results||[],unread:unread?.n||0});
  }
  if(path==="/api/search"&&method==="GET"){
    if(!socialUser)return json({error:"ابتدا وارد حساب شوید."},401);
    const q=(url.searchParams.get("q")||"").trim().slice(0,60);
    if(!q)return json({users:[],posts:[]});
    const term="%"+q.replace(/[%_]/g,"")+"%";
    const users=await env.DB.prepare("SELECT id,username,display_name,avatar_url FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 20").bind(term,term).all();
    const posts=await env.DB.prepare("SELECT p.id,p.body,p.created_at,p.user_id AS author_id,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,(SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=p.id) AS replies_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=p.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked FROM posts p JOIN users u ON u.id=p.user_id WHERE p.body LIKE ? ORDER BY p.created_at DESC LIMIT 30").bind(socialUser.id,socialUser.id,socialUser.id,term).all();
    return json({users:users.results||[],posts:posts.results||[]});
  }
  if(postParts.length===4&&postParts[1]==="api"&&postParts[2]==="posts"&&method==="GET"){
    if(!socialUser)return json({error:"ابتدا وارد حساب شوید."},401);
    const id=decodeURIComponent(postParts[3]);
    const post=await env.DB.prepare("SELECT p.id,p.body,p.created_at,p.user_id AS author_id,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1) AS likes_count,(SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1) AS reposts_count,(SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=p.id) AS replies_count,EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=p.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked,EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=p.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted,EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=p.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked FROM posts p JOIN users u ON u.id=p.user_id WHERE p.id=?").bind(socialUser.id,socialUser.id,socialUser.id,id).first();
    if(!post)return json({error:"نوشته پیدا نشد."},404);
    const replies=await env.DB.prepare("SELECT r.id,r.body,r.created_at,r.user_id AS author_id,u.username,u.display_name,u.avatar_url FROM post_replies r JOIN users u ON u.id=r.user_id WHERE r.post_id=? ORDER BY r.created_at ASC").bind(id).all();
    return json({post,replies:replies.results||[]});
  }
  if (path === "/api/posts" && method === "GET") {
    const user = await currentUser(request, env);
    if (!user) return json({ posts: [], authenticated: false });
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, is_private INTEGER NOT NULL DEFAULT 0, mention_policy TEXT NOT NULL DEFAULT 'everyone', reply_policy TEXT NOT NULL DEFAULT 'everyone', notify_likes INTEGER NOT NULL DEFAULT 1, notify_reposts INTEGER NOT NULL DEFAULT 1, notify_replies INTEGER NOT NULL DEFAULT 1, notify_follows INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS user_blocks (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, blocked_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, blocked_user_id), CHECK (user_id <> blocked_user_id))").run();
    const rows = await env.DB.prepare(
      "SELECT posts.id, posts.body, posts.created_at, posts.user_id AS author_id, users.username, users.display_name, users.avatar_url, (SELECT COUNT(*) FROM post_interactions l WHERE l.post_id=posts.id AND l.kind='like' AND l.active=1) AS likes_count, (SELECT COUNT(*) FROM post_interactions r WHERE r.post_id=posts.id AND r.kind='repost' AND r.active=1) AS reposts_count, (SELECT COUNT(*) FROM post_replies rp WHERE rp.post_id=posts.id) AS replies_count, EXISTS(SELECT 1 FROM post_interactions l WHERE l.post_id=posts.id AND l.kind='like' AND l.active=1 AND l.user_id=?) AS is_liked, EXISTS(SELECT 1 FROM post_interactions r WHERE r.post_id=posts.id AND r.kind='repost' AND r.active=1 AND r.user_id=?) AS is_reposted, EXISTS(SELECT 1 FROM post_interactions b WHERE b.post_id=posts.id AND b.kind='bookmark' AND b.active=1 AND b.user_id=?) AS is_bookmarked FROM posts JOIN users ON users.id = posts.user_id LEFT JOIN user_settings us ON us.user_id=users.id WHERE (COALESCE(us.is_private,0)=0 OR users.id=? OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=? AND f.following_id=users.id)) AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.user_id=? AND b.blocked_user_id=users.id) OR (b.user_id=users.id AND b.blocked_user_id=?)) ORDER BY posts.created_at DESC, posts.rowid DESC LIMIT 100"
    ).bind(user.id,user.id,user.id,user.id,user.id,user.id,user.id).all();
    return json({ posts: rows.results || [], authenticated: true });
  }

  if (path === "/api/posts" && method === "POST") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "برای انتشار نوشته ابتدا وارد شوید." }, 401);
    const input = await request.json().catch(() => null);
    const body = String(input?.body || "").trim();
    if (!body || body.length > 500) return json({ error: "متن باید بین ۱ تا ۵۰۰ کاراکتر باشد." }, 400);
    const id = randomId();
    await env.DB.prepare("INSERT INTO posts (id, user_id, body) VALUES (?, ?, ?)").bind(id, user.id, body).run();
    const post = await env.DB.prepare(
      "SELECT posts.id, posts.body, posts.created_at, posts.user_id AS author_id, users.username, users.display_name, users.avatar_url FROM posts JOIN users ON users.id = posts.user_id WHERE posts.id = ?"
    ).bind(id).first();
    return json({ post }, 201);
  }

  return json({ error: "یافت نشد." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/download/NOTE.apk" && request.method === "GET") {
      const apkUrl = "https://github.com/playneofly/NOTE/releases/download/android-latest/NOTE.apk";
      const apk = await fetch(apkUrl, { redirect: "follow" });
      if (!apk.ok) {
        return new Response("نسخه اندروید NOTE هنوز آماده دانلود نیست. کمی بعد دوباره امتحان کنید.", {
          status: apk.status,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
        });
      }
      const headers = new Headers(apk.headers);
      headers.set("content-type", "application/vnd.android.package-archive");
      headers.set("content-disposition", 'attachment; filename="NOTE.apk"');
      headers.set("cache-control", "public, max-age=300");
      return new Response(apk.body, { status: 200, headers });
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env);
      } catch (error) {
        console.error("NOTE API error:", error);
        return json({ error: "خطای داخلی سرور." }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
