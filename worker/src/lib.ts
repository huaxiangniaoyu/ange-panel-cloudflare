import type { D1Database } from '@cloudflare/workers-types';

export interface Env {
  DB: D1Database;
  BUCKET?: R2Bucket;
  SESSIONS: KVNamespace;
}

// ---------- R2（桶未创建时给出明确错误，而不是 undefined 崩溃） ----------
export function bucket(env: Env): R2Bucket {
  if (!env.BUCKET) throw new Error('R2 存储桶未绑定：请在 wrangler.toml 中配置 [[r2_buckets]] 后重新部署 Worker');
  return env.BUCKET;
}

export type Ctx = { env: Env };

// ---------- 时间（UTC+8，格式与原版一致 YYYY-MM-DD HH:MM:SS） ----------
export function nowStr(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

// ---------- 统一返回（原版格式 {code,msg,data}，HTTP 恒 200） ----------
export function ok(data?: unknown): Response {
  return json({ code: 0, msg: 'OK', data: data ?? null });
}
export function okList(list: unknown[], count: number): Response {
  return json({ code: 0, msg: 'OK', data: { list, count } });
}
export function err(code: number, msg: string): Response {
  return json({ code, msg, data: null });
}
export function errMsg(msg: string): Response {
  return json({ code: -1, msg, data: null });
}
function json(obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// ---------- 随机串 ----------
export function randCode(len: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let s = '';
  for (let i = 0; i < len; i++) s += chars[buf[i] % chars.length];
  return s;
}
export function randHexBytes(n: number): string {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- D1 小工具 ----------
export async function qAll<T = Record<string, unknown>>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const r = await db.prepare(sql).bind(...params).all<T>();
  return r.results ?? [];
}
export async function qOne<T = Record<string, unknown>>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  const r = await db.prepare(sql).bind(...params).first<T>();
  return r ?? null;
}
export async function qRun(db: D1Database, sql: string, ...params: unknown[]) {
  return await db.prepare(sql).bind(...params).run();
}

// ---------- 行 → 前端对象（驼峰） ----------
function parseJson(s: unknown, fallback: unknown): unknown {
  if (typeof s !== 'string' || s.trim() === '') return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}
export function toUser(row: Record<string, unknown>, withToken = false): Record<string, unknown> {
  const u: Record<string, unknown> = {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    username: row.username ?? '',
    password: '',
    name: row.name ?? '',
    headImage: row.head_image ?? '',
    status: row.status ?? 1,
    role: row.role ?? 2,
    mail: row.mail ?? '',
    referralCode: row.referral_code ?? '',
    token: withToken ? (row.token ?? '') : '',
    userId: 0,
  };
  return u;
}
export function toGroup(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    icon: row.icon ?? '',
    title: row.title ?? '',
    description: row.description ?? '',
    sort: row.sort ?? 0,
    groupType: row.group_type ?? 'website',
    isPrivate: !!row.is_private,
    userId: row.user_id,
  };
}
export function toItem(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    icon: parseJson(row.icon_json, {}),
    title: row.title ?? '',
    url: row.url ?? '',
    urlTitle: row.url_title ?? '',
    lanUrl: row.lan_url ?? '',
    extraLinks: parseJson(row.extra_links_json, []),
    description: row.description ?? '',
    note: row.note ?? '',
    openMethod: row.open_method ?? 0,
    sort: row.sort ?? 0,
    pinned: !!row.pinned,
    itemIconGroupId: row.item_icon_group_id,
    userId: row.user_id,
  };
}
export function toFile(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    src: row.src ?? '',
    userId: row.user_id,
    fileName: row.file_name ?? '',
    method: row.method ?? 0,
    ext: row.ext ?? '',
    fileType: row.file_type ?? '',
  };
}
export function toModuleConfig(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    userId: row.user_id,
    name: row.name ?? '',
    value: parseJson(row.value_json, null),
  };
}
export function toNotice(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    createTime: row.created_at,
    updateTime: row.updated_at,
    title: row.title ?? '',
    content: row.content ?? '',
    displayType: row.display_type ?? 1,
    oneRead: row.one_read ?? 0,
    url: row.url ?? '',
    isLogin: row.is_login ?? 0,
    userId: row.user_id,
  };
}

// ---------- system_setting KV ----------
export async function getSetting(db: D1Database, name: string): Promise<string | null> {
  const r = await qOne<{ config_value: string }>(db, 'SELECT config_value FROM system_setting WHERE config_name=?', name);
  return r ? r.config_value : null;
}
export async function setSetting(db: D1Database, name: string, value: string): Promise<void> {
  await qRun(
    db,
    `INSERT INTO system_setting (config_name, config_value) VALUES (?, ?)
     ON CONFLICT(config_name) DO UPDATE SET config_value=excluded.config_value`,
    name,
    value,
  );
}
export async function getSettingJson<T>(db: D1Database, name: string, fallback: T): Promise<T> {
  const v = await getSetting(db, name);
  if (!v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
export async function getPublicUserId(db: D1Database): Promise<number | null> {
  const v = await getSetting(db, 'panel_public_user_id');
  if (!v || v === 'null') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}
export async function isPublicVisitEnabled(db: D1Database): Promise<boolean> {
  return (await getPublicUserId(db)) !== null;
}
export async function isMultiAccountSwitch(db: D1Database): Promise<boolean> {
  const v = await getSetting(db, 'panel_multi_account_switch');
  return v === 'true' || v === '1';
}

// ---------- URL 清洗（原版：仅 http/https） ----------
export function sanitizeNavUrl(u: string): { url: string; ok: boolean } {
  const s = (u || '').trim();
  if (s === '') return { url: '', ok: true };
  try {
    const p = new URL(s);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return { url: s, ok: false };
    return { url: s, ok: true };
  } catch {
    return { url: s, ok: false };
  }
}

// ---------- SSRF 防护（字符串级：Workers 无 DNS 解析 API） ----------
export function isSafeFetchUrl(u: string): boolean {
  let p: URL;
  try {
    p = new URL(u);
  } catch {
    return false;
  }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return false;
  const host = p.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  // 字面量内网 IP
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|0\.|169\.254\.|::1|fc00:|fd00:|fe80:)/.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    // 公网 IP 字面量放行（Cloudflare 自身出口不会走到内网），内网段已在上行拦截
  }
  return true;
}

// ---------- 文件类型 / 魔数 ----------
export const ALLOWED_IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico']);
export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}
export function detectImageMime(buf: Uint8Array, ext: string): string | null {
  const head = (n: number) => [...buf.slice(0, n)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (head(6) === '474946383761' || head(6) === '474946383961') return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon';
  if (ext === '.svg') {
    const text = new TextDecoder().decode(buf.slice(0, 4096)).toLowerCase();
    if (text.includes('<svg')) return 'image/svg+xml';
    return null;
  }
  return null;
}
export function isSafeSvg(buf: Uint8Array): boolean {
  const text = new TextDecoder().decode(buf).toLowerCase();
  return !(/<script|javascript:|on\w+\s*=|<foreignobject|<!entity/i.test(text));
}
export function mimeForExt(ext: string): string {
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.ico': return 'image/x-icon';
    default: return 'application/octet-stream';
  }
}
export function uploadDatePath(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}
export function truncateRunes(s: string, n: number): string {
  return [...(s || '')].slice(0, n).join('');
}
