import { Hono } from 'hono';
import type { Env } from '../lib';
import {
  ALLOWED_IMG_EXT, bucket, detectImageMime, err, errMsg, extOf, getSetting, isSafeSvg,
  mimeForExt, nowStr, ok, okList, qAll, qOne, qRun, randHexBytes, toFile,
  toModuleConfig, toNotice, toUser, truncateRunes, uploadDatePath,
} from '../lib';
import { adminRequired, currentUser, loginRequired, type AuthedUser } from '../auth';

type Vars = { user?: AuthedUser; visitMode?: number };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();
type Ctx = Parameters<typeof loginRequired>[0];
const me = (c: Ctx) => currentUser(c);

// ---------- 模块配置 ----------
app.post('/api/system/moduleConfig/save', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || '').slice(0, 255);
  if (!name) return errMsg('缺少模块名');
  const valueJson = JSON.stringify(body.value ?? null);
  const t = nowStr();
  const ex = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT id FROM module_config WHERE user_id=? AND name=? AND deleted_at IS NULL', u.id, name);
  if (ex) {
    await qRun(c.env.DB, 'UPDATE module_config SET value_json=?, updated_at=? WHERE id=?', valueJson, t, Number(ex.id));
  } else {
    await qRun(c.env.DB, 'INSERT INTO module_config (created_at, updated_at, user_id, name, value_json) VALUES (?,?,?,?,?)', t, t, u.id, name, valueJson);
  }
  return ok();
});

app.post('/api/system/moduleConfig/getByName', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || '');
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM module_config WHERE user_id=? AND name=? AND deleted_at IS NULL', u.id, name);
  if (!row) return ok(null);
  return ok(toModuleConfig(row));
});

// ---------- 文件 ----------
async function buildUsageMap(db: Env['DB'], userId: number): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const add = (src: string, ref: string) => {
    if (!src) return;
    const arr = map.get(src) ?? [];
    arr.push(ref);
    map.set(src, arr);
  };
  const items = await qAll<Record<string, unknown>>(db, 'SELECT title, icon_json FROM item_icon WHERE user_id=? AND deleted_at IS NULL', userId);
  for (const it of items) {
    try {
      const icon = JSON.parse(String(it.icon_json || '{}'));
      if (typeof icon.src === 'string' && icon.src) add(icon.src, String(it.title || ''));
    } catch { /* ignore */ }
  }
  const cfg = await qOne<Record<string, unknown>>(db, 'SELECT panel_json FROM user_config WHERE user_id=?', userId);
  if (cfg?.panel_json) {
    try {
      const panel = JSON.parse(String(cfg.panel_json));
      if (panel.backgroundImageSrc) add(String(panel.backgroundImageSrc), '桌面背景');
      if (panel.logoImageSrc) add(String(panel.logoImageSrc), 'Logo');
    } catch { /* ignore */ }
  }
  return map;
}

app.post('/api/file/getList', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const ft = String(body.fileType || '').toLowerCase();
  let sql = 'SELECT * FROM file WHERE user_id=? AND deleted_at IS NULL';
  const params: unknown[] = [u.id];
  if (ft === 'icon' || ft === 'wallpaper') {
    sql += ' AND file_type=?';
    params.push(ft);
  }
  sql += ' ORDER BY created_at DESC';
  const rows = await qAll<Record<string, unknown>>(c.env.DB, sql, ...params);
  const usage = await buildUsageMap(c.env.DB, u.id);
  const data = rows.map((f) => {
    const src = String(f.src || '');
    const pub = src.startsWith('/') ? src : '/' + src;
    const refs = usage.get(pub) ?? usage.get(src) ?? [];
    return {
      src: pub,
      fileName: f.file_name ?? '',
      id: f.id,
      createTime: f.created_at,
      updateTime: f.updated_at,
      path: src,
      fileType: f.file_type ?? '',
      inUse: refs.length > 0,
      refCount: refs.length,
      refs,
    };
  });
  return okList(data, data.length);
});

const MAX_SINGLE = 10 * 1024 * 1024;
async function saveUpload(c: Ctx, file: File, fileType: string): Promise<{ key: string; row: Record<string, unknown> }> {
  const u = me(c);
  const ext = extOf(file.name);
  if (!ALLOWED_IMG_EXT.has(ext)) throw new Error('不支持的文件类型');
  if (file.size <= 0 || file.size > MAX_SINGLE) throw new Error('文件大小超出限制（最大 10MB）');
  const buf = new Uint8Array(await file.arrayBuffer());
  const mime = detectImageMime(buf, ext);
  if (!mime) throw new Error('文件内容与类型不符');
  if (ext === '.svg') {
    if (buf.byteLength > 1024 * 1024) throw new Error('SVG 文件超过 1MB');
    if (!isSafeSvg(buf)) throw new Error('SVG 内容不安全');
  }
  const key = `uploads/${uploadDatePath()}/${randHexBytes(16)}${ext}`;
  await bucket(c.env).put(key, buf, { httpMetadata: { contentType: mime } });
  const t = nowStr();
  const r = await qRun(
    c.env.DB,
    'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)',
    t, t, key, u.id, file.name.slice(0, 255), 0, ext, fileType,
  );
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM file WHERE id=?', Number(r.meta.last_row_id));
  return { key, row: toFile(row!) };
}

app.post('/api/file/uploadImg', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const fileType = String(new URL(c.req.url).searchParams.get('fileType') || '');
  const form = await c.req.formData().catch(() => null);
  if (!form) return err(1300, '未收到文件');
  const f = form.get('imgfile') as File | null;
  if (!f) return err(1300, '未收到文件');
  try {
    const { key, row } = await saveUpload(c as unknown as Ctx, f, fileType === 'icon' || fileType === 'wallpaper' ? fileType : '');
    return ok({ ...row, imageUrl: '/' + key, src: '/' + key });
  } catch (e) {
    return errMsg((e as Error).message);
  }
});

app.post('/api/file/uploadFiles', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const fileType = String(new URL(c.req.url).searchParams.get('fileType') || '');
  const form = await c.req.formData().catch(() => null);
  if (!form) return err(1300, '未收到文件');
  const files = (form.getAll('files[]') as unknown as unknown[]).filter((x): x is File => typeof x === 'object' && x !== null && 'arrayBuffer' in (x as object));
  if (files.length === 0) return err(1300, '未收到文件');
  if (files.length > 20) return errMsg('单次最多上传 20 个文件');
  const out: unknown[] = [];
  for (const f of files) {
    try {
      const { key, row } = await saveUpload(c as unknown as Ctx, f, fileType === 'icon' || fileType === 'wallpaper' ? fileType : '');
      out.push({ ...row, imageUrl: '/' + key, src: '/' + key });
    } catch (e) {
      return errMsg((e as Error).message);
    }
  }
  return ok(out);
});

app.post('/api/file/deletes', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const ids: number[] = (body.ids || []).map(Number).filter((n: number) => n > 0);
  if (ids.length === 0) return ok();
  const usage = await buildUsageMap(c.env.DB, u.id);
  const t = nowStr();
  for (const id of ids) {
    const f = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM file WHERE id=? AND user_id=? AND deleted_at IS NULL', id, u.id);
    if (!f) continue;
    const src = String(f.src || '');
    const pub = src.startsWith('/') ? src : '/' + src;
    const refs = usage.get(pub) ?? usage.get(src) ?? [];
    if (refs.length > 0) {
      const shown = refs.slice(0, 3).join('、');
      const suffix = refs.length > 3 ? ` 等 ${refs.length} 处` : '';
      return errMsg(`该文件正在使用中（${shown}${suffix}），请先更换对应引用后再删除`);
    }
    await qRun(c.env.DB, 'UPDATE file SET deleted_at=? WHERE id=?', t, id);
    if (src.startsWith('uploads/')) {
      await bucket(c.env).delete(src).catch(() => undefined);
    }
  }
  return ok();
});

// ---------- 公告 ----------
app.post('/api/notice/getListByDisplayType', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const displayType = Number(body.displayType ?? body.display_type ?? 1);
  // 未登录只看公开公告：is_login=0；登录后可看全部
  let user: AuthedUser | null = null;
  const token = c.req.header('token') || '';
  if (token) {
    const raw = await c.env.SESSIONS.get('sess:' + token);
    if (raw) {
      try {
        const sess = JSON.parse(raw);
        const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE token=? AND deleted_at IS NULL', sess.bToken);
        if (row && row.status === 1) user = toUser(row, false) as unknown as AuthedUser;
      } catch { /* ignore */ }
    }
  }
  const sql = user
    ? 'SELECT * FROM notice WHERE display_type=? AND deleted_at IS NULL ORDER BY created_at DESC'
    : 'SELECT * FROM notice WHERE display_type=? AND is_login=0 AND deleted_at IS NULL ORDER BY created_at DESC';
  const rows = await qAll<Record<string, unknown>>(c.env.DB, sql, displayType);
  return okList(rows.map(toNotice), rows.length);
});

// ---------- 关于 / 更新 / 插件 ----------
app.post('/api/about', async (c) => {
  const slogans = await getSetting(c.env.DB, 'panel_slogan_config');
  let panelSlogan = '';
  let extensionSlogan = '';
  if (slogans) {
    try {
      const o = JSON.parse(slogans);
      panelSlogan = o.panelSlogan || '';
      extensionSlogan = o.extensionSlogan || '';
    } catch { /* ignore */ }
  }
  return ok({
    appName: 'AnGe-Panel',
    versionName: '2.4.5-cf',
    versionCode: 245,
    runtimeEnv: 'cloudflare-workers',
    osRelease: 'Cloudflare Workers',
    goArch: 'wasm',
    archLabel: 'Cloudflare Workers',
    canSelfUpdate: false,
    panelSlogan,
    extensionSlogan,
  });
});

app.post('/api/system/update/check', loginRequired as never, async (c) => {
  try {
    const res = await fetch('https://api.github.com/repos/liandu2024/AnGe-Panel/releases/latest', {
      headers: { 'user-agent': 'AnGe-Panel-CF', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return ok({ hasUpdate: false, latestVersion: '', currentVersion: '2.4.5-cf', notes: '' });
    const rel = (await res.json()) as Record<string, unknown>;
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    return ok({ hasUpdate: latest !== '' && latest !== '2.4.5' && latest !== '2.45', latestVersion: latest, currentVersion: '2.4.5-cf', notes: String(rel.body || '').slice(0, 2000), url: rel.html_url || '' });
  } catch {
    return ok({ hasUpdate: false, latestVersion: '', currentVersion: '2.4.5-cf', notes: '' });
  }
});

app.post('/api/system/update/apply', adminRequired as never, async () => {
  return errMsg('Cloudflare 版不支持站内热升级：请用 wrangler deploy 重新部署');
});

app.post('/api/system/extension/latest', loginRequired as never, async (c) => {
  try {
    const res = await fetch('https://api.github.com/repos/liandu2024/AnGe-Panel/releases?per_page=20', {
      headers: { 'user-agent': 'AnGe-Panel-CF', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return ok({ url: '', version: '' });
    const rels = (await res.json()) as Record<string, unknown>[];
    // 官方插件严格校验独立扩展标签（ext-v*），主程序 tag（v2.60）会被判为无效；
    // 返回字段须与插件 PanelExtensionReleasePayload 对齐。
    const extRels = rels.filter((r) => /^(ext|extension)-v/.test(String(r.tag_name || '')));
    for (const rel of extRels.length ? extRels : rels) {
      const assets = (rel.assets as Record<string, unknown>[]) || [];
      const zip = assets.find((a) => String(a.name || '').includes('ange-panel-extension'));
      if (zip) {
        const tagName = String(rel.tag_name || '');
        const downloadUrl = String(zip.browser_download_url || '');
        return ok({
          tagName,
          version: tagName.replace(/^(ext|extension)-v/, ''),
          assetName: String(zip.name || 'ange-panel-extension.zip'),
          assetSize: Number(zip.size || 0),
          downloadUrl,
          url: downloadUrl,
          releaseUrl: String(rel.html_url || ''),
          publishedAt: String(rel.published_at || ''),
          source: 'github_api',
        });
      }
    }
    return ok({ url: '', version: '' });
  } catch {
    return ok({ url: '', version: '' });
  }
});

export { app as systemApp };
