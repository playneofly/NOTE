PRAGMA foreign_keys = ON;

-- Canonical interaction storage. One row per user, post and interaction type.
CREATE TABLE IF NOT EXISTS post_interactions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('like','repost','bookmark')),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, post_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_post_interactions_post_kind_active
  ON post_interactions(post_id, kind, active);
CREATE INDEX IF NOT EXISTS idx_post_interactions_user_active
  ON post_interactions(user_id, active, kind);

-- Preserve existing likes, reposts and bookmarks during migration.
INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at)
SELECT user_id,post_id,'like',1,created_at,datetime('now') FROM post_likes;
INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at)
SELECT user_id,post_id,'repost',1,created_at,datetime('now') FROM post_reposts;
INSERT OR IGNORE INTO post_interactions (user_id,post_id,kind,active,created_at,updated_at)
SELECT user_id,post_id,'bookmark',1,created_at,datetime('now') FROM post_bookmarks;
