# AnGe-Panel → Cloudflare: Porting Notes (Condensed)

Condensed from the full porting analysis. The original project is
[AnGe-Panel](https://github.com/liandu2024/AnGe-Panel) (Go + Vue, Gin + Gorm +
SQLite, single binary on port 3005). This port is **not a recompile**: the Go
backend is rewritten in TypeScript (Hono) for Workers; the frontend is the
original project's committed `dist/` bundle, served unchanged from Pages.

## 1. Topology

| Resource | Name | Notes |
|---|---|---|
| Pages project | `ange-panel` | Frontend SPA, custom domain recommended |
| Worker (API) | `ange-api` | Hono + TypeScript |
| Worker routes | `<domain>/api/*`, `<domain>/uploads/*` | Same domain as Pages, so `/api` is relative — no CORS, no frontend change |
| D1 database | `ange-panel-db` | 8 tables |
| R2 bucket | (your choice) | All uploads; keys keep the original relative paths |
| KV namespace | `ange-panel-sessions` | Session tokens, captchas, rate-limit counters |

Pages serves only the static frontend; all `/api/*` and `/uploads/*` requests
are handled by the Worker routes on the same domain. If Worker routes do not
take effect, the fallback is Pages Functions (`functions/api/[[path]].ts`)
proxying to the Worker.

## 2. API inventory (58 original routes + 1 new = 59)

Original: 58 routes (POST 50, GET 8). This port adds
`POST /api/panel/itemIcon/importBookmarks` (server-side bookmarks import).
57 of 59 are implemented; the only one that is not is
`POST /api/system/update/apply` (in-site hot upgrade), which returns a clear
"not supported, redeploy instead" error.

| Module | Routes | Notes |
|---|---|---|
| Auth / login | 2 | `POST /api/login`, `/api/logout` |
| User (own account) | 5 | getInfo, updatePassword, updateInfo, getReferralCode, getAuthInfo |
| User management (admin) | 10 | create/update/getList/deletes, public-visit user, multi-account switch, slogan |
| Groups | 4 | edit, deletes, saveSort, getList |
| Items / bookmarks | 10 | edit, deletes, saveSort, saveSortBatch, addMultiple, importAppend, importOverwrite, getSiteFavicon, getListByGroupId, getListWithGroups |
| Icons (site / igoutu / Iconify) | 9 | candidates/search, download, preview |
| Wallpapers / uploads | 4 | uploadImg, uploadFiles, getList, deletes |
| System / module settings | 4 | moduleConfig save/getByName, userConfig set/get |
| Backup / import-export | 2 | backup export ZIP, backup import ZIP |
| Public space / openness | 3 | loginConfig, disclaimer, about description |
| Notices | 1 | getListByDisplayType |
| Version / upgrade / extension | 4 | about, update/check, update/apply (not done), extension/latest |

Auth model (must be reproduced exactly, or the frontend interceptor breaks):
- Not JWT, not cookies. Custom opaque session token in the `token` request
  header (the frontend also sends `Authorization: Bearer <token>`; both are
  accepted).
- Two layers: **bToken** (persistent, `user.token` column, 32 lowercase
  alnum chars, generated on first login, never sent to the frontend) and
  **cToken** (session, 64 hex chars, stored in KV as `cToken → bToken`).
- Sessions never expire by age; they end on logout, password change, or
  account deactivation.
- Error codes: no token `1000`; invalid token `1001`; bad credentials `1003`;
  disabled account `1004`; `1005` is a warning only; `-1` passes through.
- Admin = `role == 1`; regular user = `role == 2`.
- Login brute-force protection: 15-minute window, ≥10 failures per IP+username
  or ≥20 per username locks for 15 minutes; success resets.
- Passwords: **bcrypt, cost 10** only. Legacy triple-MD5 hashes are not
  supported (Workers has no MD5 in WebCrypto).

## 3. Database (SQLite → D1, 8 tables)

| Table | Purpose |
|---|---|
| `user` | Users incl. admin — id, username (unique), password (bcrypt), name, head_image, status (1 enabled / 2 disabled / 3 inactive), role (1 admin / 2 user), mail, referral_code, token (bToken) |
| `system_setting` | System settings KV — config_name (unique), config_value. 7 keys: `system_application`, `system_email` (SMTP, not ported), `disclaimer`, `web_about_description`, `panel_public_user_id`, `panel_multi_account_switch`, `panel_slogan_config` |
| `item_icon_group` | Groups — icon, title, description, sort, group_type (`website` / `webpage`), is_private, user_id |
| `item_icon` | Items/bookmarks (core) — icon_json, title, url, url_title, lan_url, extra_links_json, description, note, open_method, sort, pinned, item_icon_group_id, user_id |
| `user_config` | Per-user frontend config — user_id (unique), panel_json, search_engine_json |
| `file` | Upload registry — src (R2 key), user_id, file_name, method, ext, file_type (`icon` / `wallpaper` / empty) |
| `module_config` | Generic per-user module KV — user_id, name, value_json |
| `notice` | Notices — title, content, display_type (1 login page / 2 home), one_read, url, is_login, user_id |

All tables except `user_config` and `system_setting` have
`id / created_at / updated_at / deleted_at` (soft delete). Timestamps are
`TEXT` in `YYYY-MM-DD HH:MM:SS` format. Default admin is seeded by
`migrations/0002_seed.sql` (`admin` / `admin`); default empty groups
("网站" / "网页") are created automatically by the Worker on first login.

## 4. File storage (disk → R2)

| Original disk behavior | Cloudflare equivalent |
|---|---|
| SQLite file | D1; `file.src` stores the R2 key |
| All `uploads/` binaries | R2, keys keep original relative paths; reads stream out via Worker `GET /uploads/*` |
| `conf/conf.ini` | Worker vars / Secrets (runtime rewrite path was dead code — removed) |
| Run logs | Workers Logs (stdout) |
| Backup ZIP temp files | In-memory via jszip, capped at ~20 MB total |
| Self-update | Deleted; redeploy with Wrangler |
| In-process caches (tokens, captchas, rate limits, preview cache) | KV (sessions/captchas/rate limits) + R2 (preview images); cross-request serialization via D1 unique constraints |

Upload constraints (kept from the original): only
`.png/.jpg/.jpeg/.gif/.webp/.svg/.ico`, magic-number sniffing on top of the
extension, SVG fully read and sanitized (no scripts), SVG cap 1 MB, single
file ≤10 MB, batch ≤20 files / ≤32 MB per request, per-user `file_type=icon`
cap 2000. Uploads are served by plain static links (`GET /uploads/...`) with
no auth — the random hex in the key is the only secrecy, same as the original.

## 5. Frontend (Pages)

- Use the committed `dist/` bundle as-is. **Do not rebuild from upstream
  `src/`** — it is an older frontend and rebuilding produces the wrong UI.
- The SPA uses hash routing (`createWebHashHistory`), so no server rewrite
  rules are needed; it is very Pages-friendly.
- All references are root-absolute (`/`), so it must be deployed at the domain
  root (a sub-path would need a different `base`).
- Production API base URL is relative (`.env` `VITE_GLOB_API_URL=/api`), so the
  backend must be on the same domain; there is no hard-coded backend address.
- Every request carries `token: <cToken>` and `lang: <language>` headers (the
  axios interceptor also mirrors the token as `Authorization: Bearer`).
- Login state is stored in `localStorage` (plaintext JSON, no expiry).
- The frontend makes no direct third-party calls: Iconify/igoutu search and
  download all go through the backend proxy.

## 6. The three hardest parts

1. **Backup export/import within Workers' 128 MB memory.** The original writes
   whole ZIPs to `$TMPDIR` (up to 256 MB). This port assembles/parses ZIPs in
   memory with jszip and caps the total at ~20 MB. Full parity would need R2
   pre-signed direct upload + Queue/Durable Object async processing.
2. **Sessions/rate limits/caches moved from in-process memory to cross-isolate
   storage.** Tokens, captchas, rate limits and preview caches were process
   `sync.Map`/go-cache; Workers isolates share no memory and are recycled.
   They now live in KV (eventually consistent — the first request right after
   login can rarely read a stale value and return `1001`; retry) and R2.
   Cross-request serialization uses D1 unique constraints instead of mutexes.
3. **SSRF protection for server-side fetching** (`getSiteFavicon`, icon
   candidates/downloads). The original resolves DNS and rejects private IPs;
   Workers has no DNS API, so this port can only do string-level host checks
   (http(s) only, block localhost / `.local` / `.internal` / literal private
   ranges / metadata addresses) plus fetch timeouts and response-size caps.
   The protection is one notch weaker than the original; restrict fetching to
   admins or disable it if that matters to you.

## 7. What is not done

- In-site hot upgrade (`update/apply`): returns a clear error; redeploy.
- MySQL/Redis drivers: not ported (D1 + KV cover everything).
- SMTP / password-reset email: the original is dead code; not ported. Change
  passwords while logged in, or reset by editing the D1 `user` row directly.
- Triple-MD5 legacy password compatibility: not supported (seed is bcrypt).

## 8. Free-plan limits & known restrictions

Workers 100k requests/day, 10 ms CPU (free tier), 128 MB memory; D1 100k read
rows / 50k write rows per day, 5 GB; R2 10 GB storage, 1M Class A ops/month;
KV 100k reads / 1k writes per day; Pages 500 builds/month, unlimited
bandwidth. A personal navigation panel is far below these limits. The only
likely pressure point is frequent icon search/download calls (the upstream
igoutu/Iconify services rate-limit too).
