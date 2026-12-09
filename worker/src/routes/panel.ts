import { Hono } from 'hono';
import bcrypt from 'bcryptjs';
import JSZip from 'jszip';
import type { Env } from '../lib';
import {
  bucket, err, errMsg, getSetting, isSafeFetchUrl, nowStr, ok, okList, qAll, qOne, qRun,
  isSafeSvg, randHexBytes, sanitizeNavUrl, setSetting, toFile, toGroup, toItem, toUser,
  truncateRunes, uploadDatePath, detectImageMime, mimeForExt,
} from '../lib';
import { adminRequired, currentUser, loginRequired, publicMode, VISIT_MODE_PUBLIC, type AuthedUser } from '../auth';

type Ctx = Parameters<typeof loginRequired>[0];
type Vars = { user?: AuthedUser; visitMode?: number };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ---------- 分组辅助 ----------
function normalizeGroupType(t: string): string {
  return t === 'webpage' ? 'webpage' : 'website';
}
async function queryGroups(db: Env['DB'], userId: number, rawType: string, onlyPublic: boolean) {
  let sql = 'SELECT * FROM item_icon_group WHERE user_id=? AND deleted_at IS NULL';
  const params: unknown[] = [userId];
  if (rawType.trim() !== '') {
    sql += ' AND group_type=?';
    params.push(normalizeGroupType(rawType));
  }
  if (onlyPublic) sql += ' AND (is_private=0 OR is_private IS NULL)';
  sql += ' ORDER BY sort ASC, created_at ASC';
  const rows = await qAll<Record<string, unknown>>(db, sql, ...params);
  return rows.map(toGroup);
}
async function fetchOrInitUserGroups(db: Env['DB'], userId: number, rawType: string, readOnly: boolean) {
  const emptyType = await qOne<{ n: number }>(db, "SELECT COUNT(*) n FROM item_icon_group WHERE user_id=? AND (group_type='' OR group_type IS NULL) AND deleted_at IS NULL", userId);
  if ((emptyType?.n ?? 0) === 0) {
    const groups = await queryGroups(db, userId, rawType, readOnly);
    if (groups.length > 0 || readOnly) return groups;
  } else if (readOnly) {
    return queryGroups(db, userId, rawType, true);
  }
  // 非只读且缺默认分组：补建“网站/网页”两个默认分组（原版行为）
  if ((emptyType?.n ?? 0) > 0) {
    await qRun(db, "UPDATE item_icon_group SET group_type='website' WHERE user_id=? AND (group_type='' OR group_type IS NULL)", userId);
  }
  let groups = await queryGroups(db, userId, rawType, false);
  if (groups.length === 0) {
    const t = nowStr();
    await qRun(db, "INSERT INTO item_icon_group (created_at, updated_at, icon, title, description, sort, group_type, is_private, user_id) VALUES (?,?,?,?,?,?,?,?,?)", t, t, 'material-symbols:language', '网站', '', 1, 'website', 0, userId);
    await qRun(db, "INSERT INTO item_icon_group (created_at, updated_at, icon, title, description, sort, group_type, is_private, user_id) VALUES (?,?,?,?,?,?,?,?,?)", t, t, 'material-symbols:web-asset', '网页', '', 1, 'webpage', 0, userId);
    groups = await queryGroups(db, userId, rawType, false);
  }
  return groups;
}
async function groupOwned(db: Env['DB'], groupId: number, userId: number) {
  const r = await qOne<Record<string, unknown>>(db, 'SELECT * FROM item_icon_group WHERE id=? AND user_id=? AND deleted_at IS NULL', groupId, userId);
  return r ?? null;
}

// ---------- 用户管理（管理员） ----------
app.post('/api/panel/users/create', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return errMsg('用户名和密码必填');
  if (password.length < 4 || password.length > 64) return errMsg('密码长度须在 4-64 位之间');
  const exist = await qOne(c.env.DB, 'SELECT id FROM user WHERE username=? AND deleted_at IS NULL', username);
  if (exist) return errMsg('用户名已存在');
  const t = nowStr();
  const hash = bcrypt.hashSync(password, 10);
  const r = await qRun(
    c.env.DB,
    'INSERT INTO user (created_at, updated_at, username, password, name, head_image, status, role, mail, referral_code, token) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    t, t, username, hash, String(body.name || '').slice(0, 20), String(body.headImage || '').slice(0, 200),
    Number(body.status) || 1, Number(body.role) || 2, String(body.mail || '').slice(0, 50), '', '',
  );
  return ok({ id: Number(r.meta.last_row_id) });
});

app.post('/api/panel/users/update', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const id = Number(body.id);
  if (!id) return errMsg('缺少用户 id');
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE id=? AND deleted_at IS NULL', id);
  if (!row) return errMsg('用户不存在');
  const sets: string[] = [];
  const params: unknown[] = [];
  if (body.name !== undefined) { sets.push('name=?'); params.push(String(body.name).slice(0, 20)); }
  if (body.headImage !== undefined) { sets.push('head_image=?'); params.push(String(body.headImage).slice(0, 200)); }
  if (body.status !== undefined) { sets.push('status=?'); params.push(Number(body.status)); }
  if (body.role !== undefined) { sets.push('role=?'); params.push(Number(body.role)); }
  if (body.mail !== undefined) { sets.push('mail=?'); params.push(String(body.mail).slice(0, 50)); }
  if (body.password) {
    const pw = String(body.password);
    if (pw.length < 4 || pw.length > 64) return errMsg('密码长度须在 4-64 位之间');
    sets.push('password=?', "token=''");
    params.push(bcrypt.hashSync(pw, 10));
  }
  if (sets.length > 0) {
    sets.push('updated_at=?');
    params.push(nowStr());
    params.push(id);
    await qRun(c.env.DB, `UPDATE user SET ${sets.join(', ')} WHERE id=?`, ...params);
  }
  return ok();
});

app.post('/api/panel/users/getList', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  let page = Number(body.page) || 1;
  let limit = Number(body.limit) || 10;
  if (page < 1) page = 1;
  if (limit <= 0) limit = 10;
  if (limit > 200) limit = 200;
  const kw = String(body.keyword || '').trim();
  let where = 'deleted_at IS NULL';
  const params: unknown[] = [];
  if (kw) {
    where += ' AND (name LIKE ? OR username LIKE ?)';
    params.push(`%${kw}%`, `%${kw}%`);
  }
  const cnt = await qOne<{ n: number }>(c.env.DB, `SELECT COUNT(*) n FROM user WHERE ${where}`, ...params);
  const rows = await qAll<Record<string, unknown>>(c.env.DB, `SELECT * FROM user WHERE ${where} ORDER BY id ASC LIMIT ? OFFSET ?`, ...params, limit, (page - 1) * limit);
  const list = rows.map((r) => {
    const u = toUser(r, false);
    u.token = undefined;
    return u;
  });
  return okList(list, cnt?.n ?? 0);
});

app.post('/api/panel/users/deletes', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ids: number[] = (body.ids || []).map(Number).filter((n: number) => n > 0);
  if (ids.length === 0) return ok();
  const me = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const targets = ids.filter((id) => id !== me.id);
  for (const id of targets) {
    await qRun(c.env.DB, 'UPDATE user SET deleted_at=? WHERE id=?', nowStr(), id);
    await qRun(c.env.DB, 'UPDATE item_icon SET deleted_at=? WHERE user_id=?', nowStr(), id);
    await qRun(c.env.DB, 'UPDATE item_icon_group SET deleted_at=? WHERE user_id=?', nowStr(), id);
  }
  return ok();
});

app.post('/api/panel/users/getPublicVisitUser', adminRequired as never, async (c) => {
  const v = await getSetting(c.env.DB, 'panel_public_user_id');
  if (!v || v === 'null') return ok(null);
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE id=? AND deleted_at IS NULL', parseInt(v, 10));
  return ok(row ? toUser(row, false) : null);
});

app.post('/api/panel/users/setPublicVisitUser', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const id = body.userId ?? body.id ?? null;
  if (id === null || id === '' || id === 0) {
    await setSetting(c.env.DB, 'panel_public_user_id', 'null');
    return ok();
  }
  const row = await qOne(c.env.DB, 'SELECT id FROM user WHERE id=? AND deleted_at IS NULL', Number(id));
  if (!row) return errMsg('用户不存在');
  await setSetting(c.env.DB, 'panel_public_user_id', String(Number(id)));
  return ok();
});

app.post('/api/panel/users/getMultiAccountSwitch', adminRequired as never, async (c) => {
  const v = await getSetting(c.env.DB, 'panel_multi_account_switch');
  return ok(v === 'true' || v === '1');
});

app.post('/api/panel/users/setMultiAccountSwitch', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const v = body.value ?? body.enabled ?? body.switch ?? false;
  await setSetting(c.env.DB, 'panel_multi_account_switch', v ? 'true' : 'false');
  return ok();
});

app.post('/api/panel/users/getSlogan', adminRequired as never, async (c) => {
  const v = await getSetting(c.env.DB, 'panel_slogan_config');
  let obj: Record<string, unknown> = { panelSlogan: '', extensionSlogan: '' };
  if (v) {
    try { obj = { ...obj, ...JSON.parse(v) }; } catch { /* ignore */ }
  }
  return ok(obj);
});

app.post('/api/panel/users/setSlogan', adminRequired as never, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const cur = await getSetting(c.env.DB, 'panel_slogan_config');
  let obj: Record<string, unknown> = {};
  if (cur) {
    try { obj = JSON.parse(cur); } catch { /* ignore */ }
  }
  if (body.panelSlogan !== undefined) obj.panelSlogan = String(body.panelSlogan);
  if (body.extensionSlogan !== undefined) obj.extensionSlogan = String(body.extensionSlogan);
  await setSetting(c.env.DB, 'panel_slogan_config', JSON.stringify(obj));
  return ok();
});

// ---------- 分组 ----------
app.post('/api/panel/itemIconGroup/edit', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const title = truncateRunes(String(body.title || '').trim(), 50);
  if (!title) return errMsg('分组标题必填');
  const icon = truncateRunes(String(body.icon || '').trim(), 200);
  const description = truncateRunes(String(body.description || '').trim(), 1000);
  const groupType = normalizeGroupType(String(body.groupType || 'website'));
  const isPrivate = body.isPrivate ? 1 : 0;
  const sort = Number(body.sort) || 0;
  const t = nowStr();
  if (body.id) {
    const ex = await groupOwned(c.env.DB, Number(body.id), u.id);
    if (!ex) return errMsg('分组不存在');
    await qRun(
      c.env.DB,
      'UPDATE item_icon_group SET icon=?, title=?, description=?, sort=?, group_type=?, is_private=?, updated_at=? WHERE id=?',
      icon, title, description, body.sort !== undefined ? sort : ex.sort, body.groupType !== undefined ? groupType : ex.group_type,
      body.isPrivate !== undefined ? isPrivate : ex.is_private, t, Number(body.id),
    );
    const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM item_icon_group WHERE id=?', Number(body.id));
    return ok(toGroup(row!));
  }
  const r = await qRun(
    c.env.DB,
    'INSERT INTO item_icon_group (created_at, updated_at, icon, title, description, sort, group_type, is_private, user_id) VALUES (?,?,?,?,?,?,?,?,?)',
    t, t, icon, title, description, sort, groupType, isPrivate, u.id,
  );
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM item_icon_group WHERE id=?', Number(r.meta.last_row_id));
  return ok(toGroup(row!));
});

app.post('/api/panel/itemIconGroup/deletes', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const ids: number[] = (body.ids || []).map(Number).filter((n: number) => n > 0);
  if (ids.length === 0) return ok();
  const t = nowStr();
  for (const id of ids) {
    await qRun(c.env.DB, 'UPDATE item_icon_group SET deleted_at=? WHERE id=? AND user_id=?', t, id, u.id);
    await qRun(c.env.DB, 'UPDATE item_icon SET deleted_at=? WHERE item_icon_group_id=? AND user_id=?', t, id, u.id);
  }
  return ok();
});

app.post('/api/panel/itemIconGroup/saveSort', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const items: { id: number; sort: number }[] = body.sortItems || body.items || [];
  for (const it of items) {
    await qRun(c.env.DB, 'UPDATE item_icon_group SET sort=?, updated_at=? WHERE id=? AND user_id=?', Number(it.sort) || 0, nowStr(), Number(it.id), u.id);
  }
  return ok();
});

app.post('/api/panel/itemIconGroup/getList', publicMode as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const readOnly = (c as unknown as { get: (k: string) => unknown }).get('visitMode') === VISIT_MODE_PUBLIC;
  const body = await c.req.json().catch(() => ({}));
  const groups = await fetchOrInitUserGroups(c.env.DB, u.id, String(body.groupType || ''), readOnly);
  return okList(groups, 0);
});

// ---------- 站点 / 收藏 ----------
function cleanIcon(icon: unknown): Record<string, unknown> {
  const o = (icon && typeof icon === 'object' ? icon : {}) as Record<string, unknown>;
  const src = String(o.src ?? '');
  if (/javascript:|<\s*script|data:text\/html/i.test(src)) throw new Error('Invalid icon src URL');
  return {
    itemType: Number(o.itemType) || 0,
    src,
    text: String(o.text ?? ''),
    backgroundColor: String(o.backgroundColor ?? ''),
    scale: Number(o.scale) || 0,
  };
}
function cleanExtraLinks(links: unknown): { json: string } {
  const arr = Array.isArray(links) ? links : [];
  const out = [];
  for (const l of arr.slice(0, 20)) {
    const o = l as Record<string, unknown>;
    const title = truncateRunes(String(o.title ?? ''), 100);
    const url = String(o.url ?? '').trim();
    if (!url) continue;
    const { url: clean, ok: okUrl } = sanitizeNavUrl(url);
    if (!okUrl) throw new Error('URL scheme must be http or https');
    out.push({ title, url: clean });
  }
  return { json: JSON.stringify(out) };
}
async function assertGroupOwned(db: Env['DB'], groupId: number, userId: number) {
  const g = await groupOwned(db, groupId, userId);
  if (!g) throw new Error('group no access');
  return g;
}

app.post('/api/panel/itemIcon/edit', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const groupId = Number(body.itemIconGroupId);
  if (!groupId) return errMsg('请选择分组');
  let group: Record<string, unknown>;
  try {
    group = await assertGroupOwned(c.env.DB, groupId, u.id);
  } catch {
    return err(1005, '无权限访问');
  }
  const title = truncateRunes(String(body.title || '').trim(), 200);
  const urlTitle = truncateRunes(String(body.urlTitle || '').trim(), 100);
  const description = truncateRunes(String(body.description || '').trim(), 1000);
  const note = truncateRunes(String(body.note || ''), 4000);
  let icon: Record<string, unknown>;
  let extra: { json: string };
  try {
    icon = cleanIcon(body.icon);
    extra = cleanExtraLinks(body.extraLinks);
  } catch (e) {
    return errMsg((e as Error).message);
  }
  const { url, ok: okUrl } = sanitizeNavUrl(String(body.url || ''));
  const { url: lanUrl, ok: okLan } = sanitizeNavUrl(String(body.lanUrl || ''));
  if (!okUrl || !okLan) return errMsg('URL scheme must be http or https');
  const iconJson = JSON.stringify(icon);
  if (iconJson.length > 8192) return errMsg('Icon configuration is too large');
  // 同类分组内重复链接检查
  const targetType = String(group.group_type) === 'webpage' ? 'webpage' : 'website';
  const sameGroups = await qAll<{ id: number }>(
    c.env.DB,
    targetType === 'webpage'
      ? 'SELECT id FROM item_icon_group WHERE user_id=? AND group_type=? AND deleted_at IS NULL'
      : "SELECT id FROM item_icon_group WHERE user_id=? AND (group_type='' OR group_type IS NULL OR group_type != ?) AND deleted_at IS NULL",
    u.id, 'webpage',
  );
  if (url && sameGroups.length > 0) {
    const ids = sameGroups.map((g) => g.id);
    const ph = ids.map(() => '?').join(',');
    const dup = await qOne(
      c.env.DB,
      `SELECT id, title FROM item_icon WHERE url=? AND user_id=? AND item_icon_group_id IN (${ph}) AND deleted_at IS NULL ${body.id ? 'AND id != ?' : ''}`,
      url, u.id, ...ids, ...(body.id ? [Number(body.id)] : []),
    );
    if (dup) return errMsg(`链接已存在：${String((dup as Record<string, unknown>).title || '')}`);
  }
  const t = nowStr();
  const openMethod = Number(body.openMethod) || 0;
  const sort = Number(body.sort) || 0;
  const pinned = body.pinned ? 1 : 0;
  if (body.id) {
    const owned = await qOne(c.env.DB, 'SELECT id FROM item_icon WHERE id=? AND user_id=? AND deleted_at IS NULL', Number(body.id), u.id);
    if (!owned) return errMsg('条目不存在');
    await qRun(
      c.env.DB,
      'UPDATE item_icon SET icon_json=?, title=?, url=?, url_title=?, lan_url=?, extra_links_json=?, description=?, note=?, open_method=?, sort=?, pinned=?, item_icon_group_id=?, updated_at=? WHERE id=?',
      iconJson, title, url, urlTitle, lanUrl, extra.json, description, note, openMethod, sort, pinned, groupId, t, Number(body.id),
    );
    const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM item_icon WHERE id=?', Number(body.id));
    return ok(toItem(row!));
  }
  const r = await qRun(
    c.env.DB,
    'INSERT INTO item_icon (created_at, updated_at, icon_json, title, url, url_title, lan_url, extra_links_json, description, note, open_method, sort, pinned, item_icon_group_id, user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    t, t, iconJson, title, url, urlTitle, lanUrl, extra.json, description, note, openMethod, sort, pinned, groupId, u.id,
  );
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM item_icon WHERE id=?', Number(r.meta.last_row_id));
  return ok(toItem(row!));
});

app.post('/api/panel/itemIcon/deletes', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const ids: number[] = (body.ids || []).map(Number).filter((n: number) => n > 0);
  if (ids.length === 0) return ok();
  const t = nowStr();
  for (const id of ids) {
    await qRun(c.env.DB, 'UPDATE item_icon SET deleted_at=? WHERE id=? AND user_id=?', t, id, u.id);
  }
  return ok();
});

app.post('/api/panel/itemIcon/saveSort', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const groupId = Number(body.itemIconGroupId);
  if (!groupId) return errMsg('Group is mandatory');
  const items: { id: number; sort: number }[] = body.sortItems || [];
  if (items.length > 500) return errMsg('Too many sort items');
  const g = await groupOwned(c.env.DB, groupId, u.id);
  if (!g) return err(1005, '无权限访问');
  for (const it of items) {
    await qRun(c.env.DB, 'UPDATE item_icon SET sort=?, item_icon_group_id=?, updated_at=? WHERE id=? AND user_id=?', Number(it.sort) || 0, groupId, nowStr(), Number(it.id), u.id);
  }
  return ok();
});

app.post('/api/panel/itemIcon/saveSortBatch', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const groups: { itemIconGroupId: number; sortItems: { id: number; sort: number }[] }[] = body.groups || [];
  if (groups.length === 0) return ok();
  if (groups.length > 20) return errMsg('Too many groups in one batch');
  let total = 0;
  for (const g of groups) {
    if (!g.itemIconGroupId) return errMsg('Group is mandatory');
    total += (g.sortItems || []).length;
  }
  if (total > 500) return errMsg('Too many sort items');
  const stmts: { sql: string; params: unknown[] }[] = [];
  for (const g of groups) {
    const owned = await groupOwned(c.env.DB, Number(g.itemIconGroupId), u.id);
    if (!owned) return err(1005, '无权限访问');
    for (const it of g.sortItems || []) {
      stmts.push({
        sql: 'UPDATE item_icon SET sort=?, item_icon_group_id=?, updated_at=? WHERE id=? AND user_id=?',
        params: [Number(it.sort) || 0, Number(g.itemIconGroupId), nowStr(), Number(it.id), u.id],
      });
    }
  }
  if (stmts.length > 0) {
    await c.env.DB.batch(stmts.map((s) => c.env.DB.prepare(s.sql).bind(...s.params)));
  }
  return ok();
});

app.post('/api/panel/itemIcon/addMultiple', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const items: Record<string, unknown>[] = Array.isArray(body.items) ? body.items : Array.isArray(body) ? body : [];
  const groupId = Number(body.itemIconGroupId ?? items[0]?.itemIconGroupId ?? 0);
  if (!groupId) return errMsg('请选择分组');
  const g = await groupOwned(c.env.DB, groupId, u.id);
  if (!g) return err(1005, '无权限访问');
  let added = 0;
  const t = nowStr();
  for (const it of items.slice(0, 100)) {
    const { url, ok: okUrl } = sanitizeNavUrl(String(it.url || ''));
    if (!okUrl || !url) continue;
    const title = truncateRunes(String(it.title || url).trim(), 200);
    const iconJson = JSON.stringify(cleanIcon(it.icon));
    await qRun(
      c.env.DB,
      'INSERT INTO item_icon (created_at, updated_at, icon_json, title, url, url_title, lan_url, extra_links_json, description, note, open_method, sort, pinned, item_icon_group_id, user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      t, t, iconJson, title, url, '', '', '[]', '', '', 0, 0, 0, groupId, u.id,
    );
    added++;
  }
  return ok({ added });
});

async function saveImportGroups(db: Env['DB'], userId: number, mode: 'append' | 'overwrite', groups: Record<string, unknown>[], dedupMode: string) {
  let groupCount = 0;
  let itemCount = 0;
  let skipped = 0;
  if (mode === 'overwrite') {
    const t = nowStr();
    await qRun(db, 'UPDATE item_icon SET deleted_at=? WHERE user_id=?', t, userId);
    await qRun(db, 'UPDATE item_icon_group SET deleted_at=? WHERE user_id=?', t, userId);
  }
  // 预取已有 URL（一次查询），导入内按 URL 去重；条目用 D1 batch 分批写（每批 50 条）
  const existing = await qAll<{ url: string }>(db, 'SELECT url FROM item_icon WHERE user_id=? AND deleted_at IS NULL', userId);
  const seenUrls = new Set(existing.map((r) => r.url));
  for (const g of groups.slice(0, 200)) {
    const title = truncateRunes(String(g.title || '未命名').trim(), 50);
    const groupType = normalizeGroupType(String(g.groupType || 'website'));
    const t = nowStr();
    const r = await qRun(
      db,
      'INSERT INTO item_icon_group (created_at, updated_at, icon, title, description, sort, group_type, is_private, user_id) VALUES (?,?,?,?,?,?,?,?,?)',
      t, t, String(g.icon || ''), title, truncateRunes(String(g.description || ''), 1000),
      Number(g.sort) || 0, groupType, g.isPrivate ? 1 : 0, userId,
    );
    const newGroupId = Number(r.meta.last_row_id);
    groupCount++;
    const items: Record<string, unknown>[] = Array.isArray(g.items) ? g.items : [];
    const stmts: ReturnType<Env['DB']['prepare']>[] = [];
    for (const it of items.slice(0, 2000)) {
      const { url, ok: okUrl } = sanitizeNavUrl(String(it.url || ''));
      if (!okUrl || !url) { skipped++; continue; }
      if (dedupMode !== 'none' && seenUrls.has(url)) { skipped++; continue; }
      seenUrls.add(url);
      let iconJson = '{}';
      try { iconJson = JSON.stringify(cleanIcon(it.icon)); } catch { iconJson = '{}'; }
      let extraJson = '[]';
      try { extraJson = cleanExtraLinks(it.extraLinks).json; } catch { extraJson = '[]'; }
      stmts.push(
        db.prepare(
          'INSERT INTO item_icon (created_at, updated_at, icon_json, title, url, url_title, lan_url, extra_links_json, description, note, open_method, sort, pinned, item_icon_group_id, user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).bind(
          t, t, iconJson, truncateRunes(String(it.title || url), 200), url,
          truncateRunes(String(it.urlTitle || ''), 100), String(it.lanUrl || ''), extraJson,
          truncateRunes(String(it.description || ''), 1000), truncateRunes(String(it.note || ''), 4000),
          Number(it.openMethod) || 0, Number(it.sort) || 0, it.pinned ? 1 : 0, newGroupId, userId,
        ),
      );
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
      itemCount += stmts.slice(i, i + 50).length;
    }
  }
  return { groups: groupCount, items: itemCount, skippedItems: skipped };
}

app.post('/api/panel/itemIcon/importAppend', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const groups: Record<string, unknown>[] = body.groups || [];
  const stats = await saveImportGroups(c.env.DB, u.id, 'append', groups, String(body.dedupMode || 'url'));
  return ok(stats);
});

app.post('/api/panel/itemIcon/importOverwrite', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const groups: Record<string, unknown>[] = body.groups || [];
  const stats = await saveImportGroups(c.env.DB, u.id, 'overwrite', groups, String(body.dedupMode || 'url'));
  return ok(stats);
});

app.post('/api/panel/itemIcon/getListByGroupId', publicMode as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const readOnly = (c as unknown as { get: (k: string) => unknown }).get('visitMode') === VISIT_MODE_PUBLIC;
  const body = await c.req.json().catch(() => ({}));
  const groupId = Number(body.itemIconGroupId);
  if (!groupId) return okList([], 0);
  if (readOnly) {
    const pub = await qOne(c.env.DB, 'SELECT id FROM item_icon_group WHERE id=? AND user_id=? AND (is_private=0 OR is_private IS NULL) AND deleted_at IS NULL', groupId, u.id);
    if (!pub) return okList([], 0);
  }
  const rows = await qAll<Record<string, unknown>>(
    c.env.DB,
    'SELECT * FROM item_icon WHERE item_icon_group_id=? AND user_id=? AND deleted_at IS NULL ORDER BY pinned DESC, sort ASC, created_at DESC',
    groupId, u.id,
  );
  return okList(rows.map(toItem), 0);
});

app.post('/api/panel/itemIcon/getListWithGroups', publicMode as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const readOnly = (c as unknown as { get: (k: string) => unknown }).get('visitMode') === VISIT_MODE_PUBLIC;
  const body = await c.req.json().catch(() => ({}));
  const groupType = String(body.groupType || '');
  const groups = await fetchOrInitUserGroups(c.env.DB, u.id, groupType, readOnly);
  const groupIds = groups.map((g) => Number(g.id));
  const itemsByGroup = new Map<number, Record<string, unknown>[]>();
  if (groupIds.length > 0) {
    const ph = groupIds.map(() => '?').join(',');
    const rows = await qAll<Record<string, unknown>>(
      c.env.DB,
      `SELECT * FROM item_icon WHERE user_id=? AND item_icon_group_id IN (${ph}) AND deleted_at IS NULL ORDER BY pinned DESC, sort ASC, created_at DESC`,
      u.id, ...groupIds,
    );
    for (const r of rows) {
      const gid = Number(r.item_icon_group_id);
      const arr = itemsByGroup.get(gid) ?? [];
      arr.push(toItem(r));
      itemsByGroup.set(gid, arr);
    }
  }
  const result = groups.map((g) => ({ ...g, items: itemsByGroup.get(Number(g.id)) ?? [] }));
  return okList(result, result.length);
});

// ---------- 站点 favicon 抓取 ----------
app.post('/api/panel/itemIcon/getSiteFavicon', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const rawUrl = String(body.url || '').trim();
  if (!rawUrl) return errMsg('请提供网址');
  if (!isSafeFetchUrl(rawUrl)) return errMsg('acquisition failed: invalid url');
  let html = '';
  try {
    const res = await fetch(rawUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return errMsg('acquisition failed');
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) return errMsg('acquisition failed: page too large');
    html = new TextDecoder().decode(buf);
  } catch {
    return errMsg('acquisition failed');
  }
  const titleMatch = html.match(/<title[^>]*>([\s\S]{0,200})<\/title>/i);
  const title = (titleMatch?.[1] || '').replace(/<[^>]+>/g, '').trim().slice(0, 100);
  // 找 favicon 链接
  let iconHref = '';
  const linkRe = /<link[^>]*rel=["'](?:shortcut\s+icon|icon|apple-touch-icon)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  const candidates: string[] = [];
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[0].match(/href=["']([^"']+)["']/i)?.[1];
    if (href) candidates.push(href);
  }
  if (candidates.length === 0) candidates.push('/favicon.ico');
  let savedSrc = '';
  for (const href of candidates.slice(0, 3)) {
    try {
      const iconUrl = new URL(href, rawUrl).toString();
      if (!isSafeFetchUrl(iconUrl)) continue;
      const res = await fetch(iconUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)' }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > 1024 * 1024) continue;
      const ext = detectImageMime(buf, '') === 'image/svg+xml' ? '.svg' : (() => {
        const mt = detectImageMime(buf, '');
        if (mt === 'image/png') return '.png';
        if (mt === 'image/jpeg') return '.jpg';
        if (mt === 'image/gif') return '.gif';
        if (mt === 'image/webp') return '.webp';
        if (mt === 'image/x-icon') return '.ico';
        return '';
      })();
      if (!ext) continue;
      if (ext === '.svg' && !isSafeSvg(buf)) continue;
      const key = `uploads/${uploadDatePath()}/${randHexBytes(8)}${ext}`;
      await bucket(c.env).put(key, buf, { httpMetadata: { contentType: mimeForExt(ext) } });
      const t = nowStr();
      await qRun(
        c.env.DB,
        'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)',
        t, t, key, u.id, 'favicon' + ext, 0, ext, 'icon',
      );
      savedSrc = key;
      break;
    } catch {
      continue;
    }
  }
  return ok({ title, icon: savedSrc, faviconUrl: savedSrc, src: savedSrc });
});

// ---------- 用户面板配置 ----------
app.post('/api/panel/userConfig/get', publicMode as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user_config WHERE user_id=?', u.id);
  if (!row) return err(-1, '未找到数据记录');
  let panel: unknown = null;
  let searchEngine: unknown = null;
  try { panel = row.panel_json ? JSON.parse(String(row.panel_json)) : null; } catch { panel = null; }
  try { searchEngine = row.search_engine_json ? JSON.parse(String(row.search_engine_json)) : null; } catch { searchEngine = null; }
  return ok({ userId: u.id, panel, searchEngine });
});

app.post('/api/panel/userConfig/set', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const body = await c.req.json().catch(() => ({}));
  const cur = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user_config WHERE user_id=?', u.id);
  const panelJson = body.panel !== undefined ? JSON.stringify(body.panel) : (cur ? String(cur.panel_json || '') : '');
  const searchJson = body.searchEngine !== undefined ? JSON.stringify(body.searchEngine) : (cur ? String(cur.search_engine_json || '') : '');
  if (cur) {
    await qRun(c.env.DB, 'UPDATE user_config SET panel_json=?, search_engine_json=? WHERE user_id=?', panelJson, searchJson, u.id);
  } else {
    await qRun(c.env.DB, 'INSERT INTO user_config (user_id, panel_json, search_engine_json) VALUES (?,?,?)', u.id, panelJson, searchJson);
  }
  return ok();
});

// ---------- 备份导出 / 导入 ----------
const BACKUP_MAX_TOTAL = 20 * 1024 * 1024; // 核心档上限 20 MB
app.post('/api/panel/backup/export', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const groups = await queryGroups(c.env.DB, u.id, '', false);
  const groupIds = groups.map((g) => Number(g.id));
  let items: Record<string, unknown>[] = [];
  if (groupIds.length > 0) {
    const ph = groupIds.map(() => '?').join(',');
    const rows = await qAll<Record<string, unknown>>(
      c.env.DB,
      `SELECT * FROM item_icon WHERE user_id=? AND item_icon_group_id IN (${ph}) AND deleted_at IS NULL ORDER BY sort ASC`,
      u.id, ...groupIds,
    );
    items = rows.map(toItem);
  }
  const cfg = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user_config WHERE user_id=?', u.id);
  const files = await qAll<Record<string, unknown>>(c.env.DB, 'SELECT * FROM file WHERE user_id=? AND deleted_at IS NULL ORDER BY created_at DESC', u.id);
  // 统计体积
  let total = 0;
  const blobs: { key: string; data: ArrayBuffer }[] = [];
  for (const f of files) {
    const key = String(f.src || '');
    if (!key.startsWith('uploads/')) continue;
    const obj = await bucket(c.env).get(key);
    if (!obj) continue;
    const buf = await obj.arrayBuffer();
    total += buf.byteLength;
    if (total > BACKUP_MAX_TOTAL) {
      return errMsg(`备份内容超过 ${BACKUP_MAX_TOTAL / 1024 / 1024} MB 上限（Cloudflare 版），请删除部分壁纸后重试`);
    }
    blobs.push({ key, data: buf });
  }
  const manifest = {
    format: 'ange-panel-backup',
    appName: 'Sun-Panel-Config',
    exportedAt: new Date().toISOString(),
    appVersion: '2.4.5-cf',
    groups: groups.map((g) => ({ ...g, items: items.filter((it) => Number(it.itemIconGroupId) === Number(g.id)) })),
    userConfig: cfg
      ? { panel: cfg.panel_json ? JSON.parse(String(cfg.panel_json)) : null, searchEngine: cfg.search_engine_json ? JSON.parse(String(cfg.search_engine_json)) : null }
      : null,
    files: files.map((f) => ({ zipPath: `uploads/${String(f.src).replace(/^uploads\//, '')}`, publicUrl: `/${String(f.src)}`, fileName: f.file_name, ext: f.ext, fileType: f.file_type })),
  };
  const zip = new JSZip();
  zip.file('backup.json', JSON.stringify(manifest, null, 2));
  for (const b of blobs) {
    zip.file(b.key, b.data);
  }
  const out = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return new Response(out as unknown as BodyInit, {
    status: 200,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="AnGePanel-Backup-${stamp}.zip"`,
      'content-length': String(out.byteLength),
      'cache-control': 'no-store',
    },
  });
});

app.post('/api/panel/backup/import', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Parameters<typeof loginRequired>[0]);
  const form = await c.req.formData().catch(() => null);
  if (!form) return errMsg('请上传备份文件');
  const file = form.get('file') as File | null;
  if (!file) return errMsg('请上传备份文件');
  if (file.size > 256 * 1024 * 1024) return errMsg('备份文件超过 256 MB');
  const mode = (String(form.get('mode') || 'append') === 'overwrite' ? 'overwrite' : 'append') as 'append' | 'overwrite';
  const importIcons = String(form.get('importIcons') ?? 'true') !== 'false';
  const importStyle = String(form.get('importStyle') ?? 'true') !== 'false';
  const buf = new Uint8Array(await file.arrayBuffer());
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buf);
  } catch {
    return errMsg('备份文件不是有效的 ZIP');
  }
  const manifestFile = zip.file('backup.json');
  if (!manifestFile) return errMsg('备份文件缺少 backup.json');
  const manifestText = await manifestFile.async('string');
  if (manifestText.length > 10 * 1024 * 1024) return errMsg('backup.json 过大');
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return errMsg('backup.json 解析失败');
  }
  const groups = (manifest.groups as Record<string, unknown>[]) || [];
  // 先还原图片到 R2
  const urlMap = new Map<string, string>();
  if (importIcons) {
    for (const [path, entry] of Object.entries(zip.files)) {
      if (entry.dir || !path.startsWith('uploads/')) continue;
      const data = await entry.async('uint8array');
      if (data.byteLength > 20 * 1024 * 1024) continue;
      const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'].includes(ext)) continue;
      const hashHex = await sha256Hex(data);
      const newKey = `uploads/backup/u${u.id}/${hashHex.slice(0, 6)}/${path.split('/').pop()}`;
      const exist = await qOne(c.env.DB, 'SELECT id FROM file WHERE src=? AND user_id=?', newKey, u.id);
      if (!exist) {
        await bucket(c.env).put(newKey, data, { httpMetadata: { contentType: mimeForExt(ext) } });
        const t = nowStr();
        await qRun(c.env.DB, 'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)', t, t, newKey, u.id, path.split('/').pop() || '', 0, ext, '');
      }
      urlMap.set('/' + path, '/' + newKey);
      urlMap.set(path, newKey);
    }
  }
  // 替换分组/条目里的旧图片引用
  const remap = (s: string) => {
    let out = s;
    for (const [oldK, newK] of urlMap) out = out.split(oldK).join(newK);
    return out;
  };
  const normGroups = groups.map((g) => {
    const items = ((g.items as Record<string, unknown>[]) || []).map((it) => {
      const icon = (it.icon as Record<string, unknown>) || {};
      if (typeof icon.src === 'string') icon.src = remap(icon.src);
      return { ...it, icon };
    });
    return { ...g, items };
  });
  const stats = await saveImportGroups(c.env.DB, u.id, mode, normGroups, 'url');
  if (importStyle && manifest.userConfig) {
    const uc = manifest.userConfig as Record<string, unknown>;
    const panelJson = uc.panel ? JSON.stringify(uc.panel) : '';
    const searchJson = uc.searchEngine ? JSON.stringify(uc.searchEngine) : '';
    const cur = await qOne(c.env.DB, 'SELECT user_id FROM user_config WHERE user_id=?', u.id);
    if (cur) {
      await qRun(c.env.DB, 'UPDATE user_config SET panel_json=?, search_engine_json=? WHERE user_id=?', panelJson, searchJson, u.id);
    } else {
      await qRun(c.env.DB, 'INSERT INTO user_config (user_id, panel_json, search_engine_json) VALUES (?,?,?)', u.id, panelJson, searchJson);
    }
  }
  return ok({ groups: stats.groups, items: stats.items, skippedItems: stats.skippedItems });
});

async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', data as unknown as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export { app as panelApp };
