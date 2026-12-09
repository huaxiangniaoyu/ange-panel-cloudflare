# AnGe-Panel — Cloudflare Edition

A port of [AnGe-Panel](https://github.com/liandu2024/AnGe-Panel) (a fork of Sun-Panel, a self-hosted website navigation & bookmarks panel) to Cloudflare's serverless stack:

| Piece | Cloudflare service |
|---|---|
| Backend API (TypeScript, Hono) | **Workers** (`worker/`) |
| Database (8 tables) | **D1** (`worker/migrations/`) |
| Uploads (icons, wallpapers) | **R2** (optional, see below) |
| Sessions / rate limiting | **KV** |
| Frontend (prebuilt SPA) | **Pages** (`pages-dist/`) |

The Go backend of the original project is rewritten in TypeScript; the frontend is the original project's committed `dist/` bundle, served unchanged from Pages. The API contract is preserved, so the frontend works with no modification.

## Default login

- Username: `admin`
- Password: `admin`

**Change the password right after the first login** (panel → account settings). The default password is only a bootstrap credential; it is seeded by `worker/migrations/0002_seed.sql` (bcrypt hash of `admin`) and can be reset later by updating the `password` column of the `user` table in D1 and clearing its `token` column.

## Deploy

Prerequisites: a Cloudflare account, Node.js 18+, and [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npm install -g wrangler` or `npx wrangler`).

```bash
# 1. Log in to Cloudflare
wrangler login

# 2. Create the D1 database and copy its id into worker/wrangler.toml
wrangler d1 create ange-panel-db

# 3. Create the KV namespace for sessions and copy its id into worker/wrangler.toml
wrangler kv namespace create SESSIONS

# 4. (Optional, required for uploads) Create an R2 bucket, then uncomment
#    the [[r2_buckets]] block in worker/wrangler.toml and set bucket_name
wrangler r2 bucket create <your-r2-bucket-name>

# 5. Apply migrations (creates tables + the admin/admin seed account)
cd worker
wrangler d1 migrations apply ange-panel-db

# 6. Deploy the Worker (API)
wrangler deploy

# 7. Deploy the frontend to Pages (from the repository root)
cd ..
wrangler pages deploy pages-dist --project-name ange-panel
```

### Custom domain (same domain for frontend + API)

1. In the Cloudflare dashboard, add your custom domain to the Pages project (e.g. `panel.your-domain.com`).
2. Add a Worker route for the same domain so API requests are handled by the Worker:
   - `panel.your-domain.com/api/*` → the `ange-api` Worker
   - `panel.your-domain.com/uploads/*` → the `ange-api` Worker
3. Make sure DNS for the domain is proxied (orange cloud).

With the custom domain in place, the frontend calls `/api` relatively, so no CORS configuration is needed. Without it, the frontend still works against the `*.workers.dev` API URL only if you point the frontend at it (see `docs/PORTING-NOTES.md` §4.2).

## Differences from the original AnGe-Panel

| Feature | Original | This port |
|---|---|---|
| In-site hot upgrade (`update/apply`) | Supported (Linux/OpenWrt) | **Not supported** — returns a clear error; upgrade by redeploying with Wrangler |
| SMTP / password-reset email | Present (dead code in practice) | **Not implemented** — reset the password directly in D1 |
| Uploads (icons, wallpapers, favicons) | Local disk `uploads/` | **R2** — the bucket must be created first; without it, upload endpoints return a clear error instead of crashing |
| Legacy triple-MD5 password hashes | Compatible | **Not supported** — bcrypt only (the seed account is bcrypt) |
| Login captcha image | Generated server-side | Not supported in v1 — keep `loginCaptcha` off in settings |
| Backup export / import | ZIP up to 256 MB | In-memory ZIP, **total cap ~20 MB** (Workers 128 MB memory limit) |
| SSRF protection for fetched URLs | DNS-level checks | String-level host checks only (Workers has no DNS API) — see `docs/PORTING-NOTES.md` §6 |
| Sessions | In-process memory | KV (eventually consistent; in the extreme case the first request right after login may return `1001` — retry) |

Everything else is implemented: login/auth, groups, navigation items & webpage bookmarks, icon search/download/preview (site / igoutu / Iconify), favicon fetching, system & module settings, public space, notices, backup export/import, and **browser bookmarks HTML import** (`POST /api/panel/itemIcon/importBookmarks`, plus the original frontend-side import flow).

## Project layout

```
worker/                  # Hono + TypeScript API (Workers)
  src/
    index.ts             # App entry, /uploads/* passthrough from R2
    auth.ts              # Login, sessions (bToken/cToken), admin checks
    lib.ts               # D1 helpers, R2 helpers, SSRF guards
    routes/              # panel, system, icons, open, bookmarks
  migrations/
    0001_init.sql        # 8 tables
    0002_seed.sql        # admin / admin seed (bcrypt of "admin")
  wrangler.toml          # Fill in your D1 / KV / R2 ids
pages-dist/              # Prebuilt frontend SPA (original dist/ bundle)
docs/
  PORTING-NOTES.md       # Porting analysis, API inventory, known limits
```

### Notes on `pages-dist/`

- This is the original project's committed frontend bundle, published as-is. Do **not** rebuild it from the upstream `src/` — the upstream `src/` is an older frontend and rebuilding would produce the wrong UI.
- A few binary assets are intentionally omitted from this repository (favicon `.ico`, `logo.png`, default wallpaper `.webp`, browser-extension `.zip`); the panel works without them. Rebuild the frontend from the upstream repository if you need those files, or drop your own files with the same names into `pages-dist/`.

## Free-plan limits (Cloudflare)

Workers 100k requests/day, D1 100k read rows / 50k write rows per day, R2 10 GB storage, KV 100k reads / 1k writes per day, Pages unlimited bandwidth. A personal navigation panel is far below these limits.

## License

MIT, same as the original project. See [LICENSE](https://github.com/liandu2024/AnGe-Panel/blob/main/LICENSE).
