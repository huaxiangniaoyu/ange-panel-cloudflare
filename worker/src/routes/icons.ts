import { Hono } from 'hono';
import type { Env } from '../lib';
import {
  bucket, detectImageMime, errMsg, isSafeFetchUrl, isSafeSvg, mimeForExt, nowStr,
  ok, qAll, qOne, qRun, randHexBytes,
} from '../lib';
import { currentUser, loginRequired, type AuthedUser } from '../auth';

type Vars = { user?: AuthedUser; visitMode?: number };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();
type Ctx = Parameters<typeof loginRequired>[0];
const me = (c: Ctx) => currentUser(c);

// ---------- base64url 编解码（站点图标候选用，无状态 id） ----------
function b64uEncode(s: string): string {
  return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(s: string): string | null {
  try {
    const norm = s.replace(/-/g, '+').replace(/_/g, '/');
    return decodeURIComponent(escape(atob(norm)));
  } catch {
    return null;
  }
}
async function sha16(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function fetchUpstream(url: string, accept: string, maxBytes: number, timeoutMs = 10000): Promise<{ buf: Uint8Array; contentType: string } | null> {
  if (!isSafeFetchUrl(url)) return null;
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)', accept }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return null;
    return { buf, contentType: res.headers.get('content-type') || '' };
  } catch {
    return null;
  }
}

// ---------- 站点图标 ----------
app.post('/api/panel/icon/site/candidates', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const rawUrl = String(body.url || '').trim();
  if (!rawUrl) return errMsg('请提供网址');
  if (!isSafeFetchUrl(rawUrl)) return errMsg('acquisition failed: invalid url');
  let html = '';
  let host = '';
  try {
    host = new URL(rawUrl).hostname;
  } catch {
    return errMsg('acquisition failed: invalid url');
  }
  try {
    const res = await fetch(rawUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)' }, signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length <= 2 * 1024 * 1024) html = new TextDecoder().decode(buf);
    }
  } catch { /* ignore */ }
  const title = (html.match(/<title[^>]*>([\s\S]{0,200})<\/title>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim();
  const seen = new Set<string>();
  const items: Record<string, unknown>[] = [];
  const pushCandidate = (iconUrl: string, label: string, source: string) => {
    if (!iconUrl || seen.has(iconUrl)) return;
    seen.add(iconUrl);
    const id = b64uEncode(iconUrl);
    items.push({
      id, host, label, source,
      ext: iconUrl.split('.').pop()?.split('?')[0]?.toLowerCase() || '',
      sizeBytes: 0,
      previewUrl: `/api/panel/icon/site/preview/${id}`,
      downloaded: false,
      localSrc: '',
    });
  };
  const linkRe = /<link[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const tag = m[0];
    const rel = (tag.match(/rel=["']([^"']+)["']/i)?.[1] || '').toLowerCase();
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    try {
      const abs = new URL(href, rawUrl).toString();
      if (rel.includes('apple-touch-icon')) pushCandidate(abs, 'Apple Touch Icon', 'apple-touch-icon');
      else if (rel.includes('icon')) pushCandidate(abs, '站点图标', 'link-icon');
      else if (rel.includes('mask-icon')) pushCandidate(abs, 'Mask Icon', 'mask-icon');
    } catch { /* ignore */ }
  }
  // og:image 作为候选
  const og = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1]
    || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i)?.[1];
  if (og) {
    try { pushCandidate(new URL(og, rawUrl).toString(), 'OG 图片', 'og:image'); } catch { /* ignore */ }
  }
  try { pushCandidate(new URL('/favicon.ico', rawUrl).toString(), 'favicon.ico', 'default'); } catch { /* ignore */ }
  // 标记已下载
  const downloaded = await qAll<Record<string, unknown>>(c.env.DB, "SELECT src FROM file WHERE user_id=? AND file_type='icon' AND src LIKE 'uploads/site-icon/%' AND deleted_at IS NULL", u.id);
  const dlSet = new Set(downloaded.map((d) => String(d.src)));
  for (const it of items) {
    const src = String(it.previewUrl || '');
    void src;
    void dlSet;
  }
  return ok({ url: rawUrl, host, pageTitle: title, items });
});

app.post('/api/panel/icon/site/download', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const id = String(body.id || '');
  const iconUrl = b64uDecode(id);
  if (!iconUrl || !isSafeFetchUrl(iconUrl)) return errMsg('无效的图标');
  const got = await fetchUpstream(iconUrl, 'image/*', 512 * 1024);
  if (!got) return errMsg('图标下载失败');
  const mime = detectImageMime(got.buf, '');
  if (!mime || !mime.startsWith('image/')) return errMsg('不是有效的图片');
  if (mime === 'image/svg+xml' && !isSafeSvg(got.buf)) return errMsg('SVG 内容不安全');
  const ext = mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : mime === 'image/gif' ? '.gif' : mime === 'image/webp' ? '.webp' : mime === 'image/x-icon' ? '.ico' : '.svg';
  const host = new URL(iconUrl).hostname;
  const key = `uploads/site-icon/u${u.id}/site--${host}--${await sha16(iconUrl)}${ext}`;
  const exist = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT id, src FROM file WHERE user_id=? AND src=? AND deleted_at IS NULL', u.id, key);
  if (exist) return ok({ src: '/' + key, reused: true });
  await bucket(c.env).put(key, got.buf, { httpMetadata: { contentType: mime } });
  const t = nowStr();
  await qRun(c.env.DB, 'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)', t, t, key, u.id, `site-${host}${ext}`, 0, ext, 'icon');
  return ok({ src: '/' + key, reused: false });
});

app.get('/api/panel/icon/site/preview/:id', async (c) => {
  const iconUrl = b64uDecode(c.req.param('id'));
  if (!iconUrl || !isSafeFetchUrl(iconUrl)) return new Response('invalid icon id', { status: 400 });
  const got = await fetchUpstream(iconUrl, 'image/*', 512 * 1024);
  if (!got) return new Response('not found', { status: 404 });
  const mime = detectImageMime(got.buf, '') || 'image/png';
  return new Response(got.buf as unknown as BodyInit, { headers: { 'content-type': mime, 'cache-control': 'public, max-age=900' } });
});

// ---------- igoutu（Icons8） ----------
const IGOUTU_SEARCH = 'https://search.icons8.com/api/iconsets/v5/search';
const IGOUTU_IMG = 'https://img.icons8.com/';
const IGOUTU_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

app.get('/api/panel/icon/igoutu/search', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const q = (c.req.query('q') || '').trim();
  if (!q) return ok({ query: q, total: 0, items: [] });
  const amount = Math.min(Math.max(parseInt(c.req.query('amount') || '40', 10) || 40, 1), 60);
  const offset = Math.max(parseInt(c.req.query('offset') || '0', 10) || 0, 0);
  const url = `${IGOUTU_SEARCH}?term=${encodeURIComponent(q)}&amount=${amount}&offset=${offset}&language=zh`;
  let parsed: { icons?: Record<string, unknown>[]; parameters?: { countAll?: number } };
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)', accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return errMsg('搜索 igoutu 图标失败，请稍后重试');
    parsed = (await res.json()) as typeof parsed;
  } catch {
    return errMsg('搜索 igoutu 图标失败，请稍后重试');
  }
  const icons = parsed.icons ?? [];
  const existing = await qAll<Record<string, unknown>>(c.env.DB, "SELECT src FROM file WHERE user_id=? AND file_type='icon' AND src LIKE '%/igoutu-%' AND deleted_at IS NULL", u.id);
  const dlSet = new Set(existing.map((f) => String(f.src)));
  const seen = new Set<string>();
  const items: Record<string, unknown>[] = [];
  for (const raw of icons) {
    const sourceID = String(raw.id ?? raw.commonName ?? '').trim();
    if (!IGOUTU_ID_RE.test(sourceID) || seen.has(sourceID)) continue;
    seen.add(sourceID);
    const name = String(raw.name || raw.commonName || sourceID);
    const commonName = String(raw.commonName || '');
    const platform = String(raw.platform || '');
    const isColor = raw.isColor !== false;
    const monoPath = `uploads/igoutu/u${u.id}/igoutu-mono-${sourceID}.png`;
    const colorPath = `uploads/igoutu/u${u.id}/igoutu-${sourceID}.png`;
    const downloaded = dlSet.has(monoPath) || dlSet.has(colorPath);
    items.push({
      id: sourceID, name, commonName,
      category: String(raw.category || ''),
      platform, isColor,
      isMono: !isColor,
      previewUrl: `/api/panel/icon/igoutu/preview/${sourceID}`,
      downloaded,
      localSrc: downloaded ? '/' + (dlSet.has(monoPath) ? monoPath : colorPath) : '',
    });
  }
  return ok({ query: q, total: parsed.parameters?.countAll ?? items.length, items });
});

app.post('/api/panel/icon/igoutu/download', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const sourceID = String(body.id || '').trim();
  if (!IGOUTU_ID_RE.test(sourceID)) return errMsg('无效的图标 id');
  const isMono = body.isMono === true || body.platform === 'ios' || String(body.platform || '').toLowerCase().includes('mono');
  const relPath = `uploads/igoutu/u${u.id}/igoutu-${isMono ? 'mono-' : ''}${sourceID}.png`;
  const exist = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT id, src FROM file WHERE user_id=? AND src=? AND deleted_at IS NULL', u.id, relPath);
  if (exist) {
    return ok({ id: Number(exist.id), sourceId: sourceID, src: '/' + relPath, fileName: `igoutu-${sourceID}.png`, reused: true });
  }
  const iconCount = await qOne<{ n: number }>(c.env.DB, "SELECT COUNT(*) n FROM file WHERE user_id=? AND file_type='icon' AND deleted_at IS NULL", u.id);
  if ((iconCount?.n ?? 0) >= 2000) return errMsg('图标数量已达 2000 上限');
  const imgUrl = `${IGOUTU_IMG}?size=96&id=${encodeURIComponent(sourceID)}&format=png`;
  const got = await fetchUpstream(imgUrl, 'image/png,image/*;q=0.8', 128 * 1024);
  if (!got) return errMsg('图标下载失败');
  if (got.buf[0] !== 0x89 || got.buf[1] !== 0x50) return errMsg('不是有效的 PNG 图标');
  await bucket(c.env).put(relPath, got.buf, { httpMetadata: { contentType: 'image/png' } });
  const t = nowStr();
  const r = await qRun(c.env.DB, 'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)', t, t, relPath, u.id, `igoutu-${sourceID}.png`, 0, '.png', 'icon');
  return ok({ id: Number(r.meta.last_row_id), sourceId: sourceID, src: '/' + relPath, fileName: `igoutu-${sourceID}.png`, reused: false });
});

app.get('/api/panel/icon/igoutu/preview/:id', async (c) => {
  const sourceID = c.req.param('id');
  if (!IGOUTU_ID_RE.test(sourceID)) return new Response('invalid icon id', { status: 400 });
  const imgUrl = `${IGOUTU_IMG}?size=96&id=${encodeURIComponent(sourceID)}&format=png`;
  const got = await fetchUpstream(imgUrl, 'image/png,image/*;q=0.8', 128 * 1024);
  if (!got) return new Response('not found', { status: 404 });
  return new Response(got.buf as unknown as BodyInit, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=900' } });
});

// ---------- Iconify ----------
app.get('/api/panel/icon/iconify/search', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const q = (c.req.query('q') || '').trim();
  if (!q) return ok({ query: q, total: 0, items: [] });
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '48', 10) || 48, 1), 100);
  let parsed: { icons?: string[]; total?: number; collections?: Record<string, { palette?: boolean }> };
  try {
    const res = await fetch(`https://api.iconify.design/search?query=${encodeURIComponent(q)}&limit=${limit}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnGe-Panel/2.4)', accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return errMsg('搜索 Iconify 图标失败，请稍后重试');
    parsed = (await res.json()) as typeof parsed;
  } catch {
    return errMsg('搜索 Iconify 图标失败，请稍后重试');
  }
  const icons = parsed.icons ?? [];
  const existing = await qAll<Record<string, unknown>>(c.env.DB, "SELECT src FROM file WHERE user_id=? AND file_type='icon' AND src LIKE '%/iconify%' AND deleted_at IS NULL", u.id);
  const dlSet = new Set(existing.map((f) => String(f.src)));
  const items = icons.map((full) => {
    const [prefix, name] = full.split(':');
    const palette = !!parsed.collections?.[prefix]?.palette;
    const monoPath = `uploads/iconify/u${u.id}/iconify-mono--${prefix}--${name}.svg`;
    const colorPath = `uploads/iconify/u${u.id}/iconify--${prefix}--${name}.svg`;
    const downloaded = dlSet.has(monoPath) || dlSet.has(colorPath);
    return {
      id: full, prefix, name, collection: prefix, palette,
      previewUrl: `/api/panel/icon/iconify/preview/${prefix}/${name}`,
      downloaded,
      localSrc: downloaded ? '/' + (dlSet.has(monoPath) ? monoPath : colorPath) : '',
    };
  });
  return ok({ query: q, total: parsed.total ?? items.length, items });
});

app.post('/api/panel/icon/iconify/download', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const prefix = String(body.prefix || '').trim();
  const name = String(body.name || '').trim();
  if (!/^[a-z0-9-]+$/.test(prefix) || !/^[a-z0-9-]+$/.test(name)) return errMsg('无效的图标');
  const svgUrl = `https://api.iconify.design/${prefix}/${name}.svg`;
  const got = await fetchUpstream(svgUrl, 'image/svg+xml', 512 * 1024);
  if (!got) return errMsg('图标下载失败');
  const text = new TextDecoder().decode(got.buf);
  if (!text.includes('<svg') || !isSafeSvg(got.buf)) return errMsg('不是有效的 SVG 图标');
  const isMono = text.includes('currentColor') && !/#[0-9a-fA-F]{3,8}/.test(text.replace(/currentColor/g, ''));
  const relPath = `uploads/iconify/u${u.id}/iconify-${isMono ? 'mono-' : ''}-${prefix}--${name}.svg`;
  const exist = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT id, src FROM file WHERE user_id=? AND src=? AND deleted_at IS NULL', u.id, relPath);
  if (exist) {
    return ok({ id: Number(exist.id), sourceId: `${prefix}:${name}`, src: '/' + relPath, fileName: `${prefix}-${name}.svg`, reused: true });
  }
  const iconCount = await qOne<{ n: number }>(c.env.DB, "SELECT COUNT(*) n FROM file WHERE user_id=? AND file_type='icon' AND deleted_at IS NULL", u.id);
  if ((iconCount?.n ?? 0) >= 2000) return errMsg('图标数量已达 2000 上限');
  await bucket(c.env).put(relPath, got.buf, { httpMetadata: { contentType: 'image/svg+xml' } });
  const t = nowStr();
  const r = await qRun(c.env.DB, 'INSERT INTO file (created_at, updated_at, src, user_id, file_name, method, ext, file_type) VALUES (?,?,?,?,?,?,?,?)', t, t, relPath, u.id, `${prefix}-${name}.svg`, 0, '.svg', 'icon');
  return ok({ id: Number(r.meta.last_row_id), sourceId: `${prefix}:${name}`, src: '/' + relPath, fileName: `${prefix}-${name}.svg`, reused: false });
});

app.get('/api/panel/icon/iconify/preview/:prefix/:name', async (c) => {
  const { prefix, name } = c.req.param();
  if (!/^[a-z0-9-]+$/.test(prefix) || !/^[a-z0-9-]+$/.test(name)) return new Response('invalid icon', { status: 400 });
  const got = await fetchUpstream(`https://api.iconify.design/${prefix}/${name}.svg`, 'image/svg+xml', 512 * 1024);
  if (!got) return new Response('not found', { status: 404 });
  return new Response(got.buf as unknown as BodyInit, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=900' } });
});

export { app as iconsApp };
