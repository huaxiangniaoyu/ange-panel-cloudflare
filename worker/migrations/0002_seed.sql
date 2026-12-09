-- 0002_seed.sql
-- Default admin account: admin / admin
-- Change the password right after the first login (panel settings).
--
-- The password hash is bcrypt(cost 10) of "admin".
-- INSERT OR IGNORE makes this migration safe to re-run: it never overwrites
-- an existing admin account or an already-changed password.
-- The default empty groups ("网站" / "网页") are created automatically by the
-- Worker on first login (see src/routes/panel.ts), so no group seed is needed.

INSERT OR IGNORE INTO user (created_at, updated_at, username, password, name, head_image, status, role, mail, referral_code, token)
VALUES (datetime('now'), datetime('now'), 'admin', '$2b$10$0EvqaRemvHv7C77C9iGSgej9Brwfu4tG/IzUqSEhO./Jm/yedu.SW', '', '', 1, 1, '', '', '');
