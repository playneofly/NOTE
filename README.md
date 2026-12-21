# NOTE

A minimal Persian-first text social network.

## Stack
- Cloudflare Workers + Workers Static Assets
- Cloudflare D1
- GitHub

## Features
- Register with username, password and display name
- Sign in and sign out
- Publish text posts (up to 500 characters)
- Public newest-first feed

## Cloudflare setup
1. Create a D1 database named `note-db`.
2. Apply the migration in `migrations/0001_initial.sql`.
3. Replace `REPLACE_WITH_NOTE_DB_ID` in `wrangler.toml` with the actual D1 database ID.
4. Deploy the Worker with Wrangler.

## Local development
```sh
npm install
npx wrangler d1 migrations apply note-db --local
npx wrangler dev
```

The Worker expects the D1 binding to be named `DB`.
