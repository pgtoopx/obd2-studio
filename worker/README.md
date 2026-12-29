# OBD2 Studio — Cloudflare OAuth & Isolated `UserVault` Worker

Full-Cloudflare authentication and physically isolated per-account storage backend for OBD2 Studio, optimized for the **Cloudflare Workers Free Tier** (no R2 required for MVP).

## Live Provisioned Resources (via Composio Cloudflare)

- **Cloudflare Account ID:** `c0723c9ba61ca7808c68362864e873dd`
- **D1 Control Plane Database:** `obd2-control-db` (`73ea4c4e-734a-4783-8ba9-65a9d1ce6d73`)
  - Schema applied from [`migrations/0001_control_plane.sql`](./migrations/0001_control_plane.sql).
  - Contains **only** identity/session metadata (`users`, `oauth_identities`, `auth_transactions`, `mobile_handoff_codes`, `sessions`, `refresh_tokens`, `download_tickets`, `audit_events`).
- **User Data Plane:** SQLite-backed Durable Object class `UserVault` — one physically separate SQLite database per account addressed exclusively by immutable server-mapped `vault_id` UUIDv4.
- **Session Archives (No R2 MVP):** `DoBlobArchiveStore` stores gzip-compressed session JSONL logs in `<= 2 MiB` BLOB chunks inside each user's own `UserVault` SQLite DB. Flip to R2 later by enabling R2 in the Cloudflare Dashboard, binding `ARCHIVE_BUCKET`, and setting `ARCHIVE_BACKEND = "r2"`.

## Free-Tier Protections

- `run_worker_first` matches **only** `["/api/*", "/auth/*", "/mobile-callback", "/.well-known/assetlinks.json"]` — static assets (`docs/` and `catalog.json`) consume **0 Worker invocations**.
- Zero-write authenticated read path: single indexed `JOIN` verifies `users.status`, `users.session_version`, and `sessions.revoked_at` with **0 SQL writes**.
- Per-user daily anti-drain caps enforced inside `UserVault` (`DAILY_USER_READ_LIMIT`, `DAILY_USER_WRITE_LIMIT`, `DAILY_USER_UPLOAD_LIMIT`, `DEFAULT_USER_QUOTA_BYTES`) so one abusive account returns `429` without exhausting shared daily caps for sibling Workers (`bb-tareas`, `engram-edge-api`).
- Low observability sampling (`head_sampling_rate: 0.05`).

## Required Secrets (Set via `wrangler secret put` — Never Commit)

```bash
cd worker
npx wrangler secret put SESSION_SECRET            # >= 32 random chars
npx wrangler secret put OAUTH_TX_ENC_KEY          # >= 32 random chars
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET

# Optional (recommended for public self-service signup):
npx wrangler secret put TURNSTILE_SECRET_KEY
```

Optional non-secret vars in `wrangler.jsonc`:
- `TURNSTILE_SITE_KEY` (public Turnstile widget key)
- `ANDROID_SHA256_CERT_FINGERPRINTS` (release APK keystore SHA-256 fingerprint — `/.well-known/assetlinks.json` returns `404` until set)

## OAuth App Callback URLs

Register **exact** redirect URIs (no wildcards, no `http://` in prod):
- **Google Cloud Console (OAuth 2.0 Web Client):** `https://obd2.cognifycl.online/auth/callback`
- **GitHub OAuth App:** `https://obd2.cognifycl.online/auth/callback`

## Deploy (Full Worker + Durable Objects + Static Assets)

> Note: Composio's `CLOUDFLARE_DEPLOY_WORKER_SCRIPT` uploads a standalone module script without Durable Object SQLite migrations or D1 bindings. Use Wrangler (locally or in GitHub Actions) for full Worker + DO + Static Assets deployment:

```bash
cd worker
npx wrangler deploy
```

Attach custom domain/route for `obd2.cognifycl.online` in Cloudflare (or consolidate from the existing Pages project `obd2-studio` once OAuth secrets are configured).

## Local Tests

```bash
node --test worker/test/*.test.js
node -c docs/js/*.js docs/sw.js
```

## Security Verification Before Enabling Public Traffic

- [ ] Confirm no Cloudflare Cache Rule overrides `Cache-Control: private, no-store` on `/api/*` or `/auth/*`.
- [ ] Verify Google/GitHub apps use separate client IDs for staging vs production.
- [ ] Verify `ANDROID_SHA256_CERT_FINGERPRINTS` matches the **release** keystore (not debug).
- [ ] Add `Zone:Read` to Composio's Cloudflare token if managing DNS/cache rules via Composio.
- [ ] Keep local hardware bridge (`127.0.0.1:8080`) separate — cloud cookies/Bearer tokens are never sent outside `AUTH_API_ORIGIN`.
- [ ] Complete `innerHTML` audit across legacy `docs/js/*.js` files and tighten `script-src` in `docs/_headers` before public rollout.
