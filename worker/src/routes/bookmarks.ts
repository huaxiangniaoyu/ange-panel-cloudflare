import { Hono } from 'hono';
import type { Env } from '../lib';
import { errMsg, nowStr, ok, qAll, qRun, truncateRunes } from '../lib';
import { currentUser, loginRequired, type AuthedUser } from '../auth';

type Vars = { user?: AuthedUser; visitMode?: number };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();
type Ctx = Parameters<typeof loginRequired>[0];
const me = (c: Ctx) => currentUser(c);

// ---------- 与前端 src/utils/browserBookmarks/index.ts 同逻辑的服务端解析 ----------
// 原版解析在前端（DOMParser），Cloudflare 版在 Worker 端再做一份，保证导入结果与原版一致，
// 并支持直接用 curl 传 HTML 文件导入（不经过浏览器）。

const MAX_INLINE_ICON_DATA_URI_BYTES = 48 * 1024;
const SAFE_BITMAP_DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon|avif);base64,[a-z0-9+/=]+$/i;

const ROOT_CONTAINER_NAMES = new Set([
  'bookmarks bar', 'bookmarks toolbar', 'bookmarks menu', 'bookmarksmenu',
  'other bookmarks', 'mobile bookmarks', 'favorites', 'favorites bar',
  'other favorites', 'mobile favorites', 'bookmarks',
  '书签栏', '书签工具栏', '书签菜单', '其他书签', '移动设备书签', '书签',
  '收藏夹', '收藏夹栏', '其他收藏夹', '移动设备收藏夹',
  '个人收藏', '个人收藏栏', '常用个人收藏', '喜好项目',
  '書籤列', '書籤工具列', '書籤選單', '其他書籤', '行動裝置書籤', '書籤',
  '我的最愛', '我的最愛列', '其他我的最愛', '行動裝置我的最愛',
  '個人收藏', '個人收藏列', '喜好項目',
]);

export interface ParsedBookmarkGroup {
  title: string;
  icon: string;
  description: string;
  sort: number;
  groupType: string;
  isPrivate: boolean;
  items: Record<string, unknown>[];
}

export interface BookmarkParseResult {
  groups: ParsedBookmarkGroup[];
  totalItems: number;
  skippedNonWebLinks: number;
  skippedDuplicateDomains: number;
  sourceBrowser: 'safari' | 'chromium' | 'generic';
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function sanitizeUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  const encoded = trimmed.replace(/ /g, '%20');
  try {
    const p = new URL(encoded);
    if ((p.protocol !== 'http:' && p.protocol !== 'https:') || !p.host) return null;
    return encoded.slice(0, 1000);
  } catch {
    return null;
  }
}

function fallbackTitle(url: string): string {
  try {
    const p = new URL(url);
    return p.hostname.replace(/^www\./i, '') || url.slice(0, 60);
  } catch {
    return url.slice(0, 60);
  }
}

function fallbackTextIcon(title: string, url: string): Record<string, unknown> {
  const cleaned = title.replace(/^[\s\p{P}\p{S}]+/u, '').trim();
  let text = '';
  if (cleaned) {
    const first = Array.from(cleaned)[0] || '';
    if (/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/.test(first)) text = Array.from(cleaned).slice(0, 2).join('');
    else text = cleaned.replace(/\s+/g, '').slice(0, 2);
  }
  if (!text) {
    const host = fallbackTitle(url);
    text = host.replace(/[^a-zA-Z0-9\u3400-\u9FFF]/g, '').slice(0, 2) || 'BM';
  }
  return { itemType: 1, text };
}

function buildIcon(rawIcon: string | null | undefined, title: string, url: string): Record<string, unknown> {
  if (rawIcon && typeof rawIcon === 'string') {
    const compact = rawIcon.replace(/\s+/g, '');
    if (compact.length <= MAX_INLINE_ICON_DATA_URI_BYTES && SAFE_BITMAP_DATA_URI_RE.test(compact)) {
      return { itemType: 2, src: compact };
    }
  }
  return fallbackTextIcon(title, url);
}

function domainKey(safeUrl: string): string {
  try {
    const p = new URL(safeUrl);
    const host = p.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return '';
    const port = p.port;
    const isDefault = !port || (p.protocol === 'http:' && port === '80') || (p.protocol === 'https:' && port === '443');
    if (isDefault) return host;
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  } catch {
    return '';
  }
}

function normalizeFolderSegment(raw: string, readingListTitle: string): string {
  const t = raw.trim();
  if (!t) return '';
  if (t.toLowerCase() === 'com.apple.readinglist') return readingListTitle;
  return t;
}

function resolveGroupTitle(folderPath: string[], defaultTitle: string, readingListTitle: string): string {
  const cleaned = folderPath.map((s) => normalizeFolderSegment(s, readingListTitle)).filter(Boolean);
  if (cleaned.length === 0) return defaultTitle;
  let effective = cleaned;
  while (effective.length > 1 && ROOT_CONTAINER_NAMES.has(effective[0].toLowerCase())) effective = effective.slice(1);
  const first = (effective[0] || '').trim();
  if (!first) return defaultTitle;
  return Array.from(first).slice(0, 50).join('');
}

function createCollector(options: { defaultGroupTitle: string; readingListTitle: string; groupType: string }) {
  const groupOrder: string[] = [];
  const groupMap = new Map<string, Record<string, unknown>[]>();
  const seenDomains = new Set<string>();
  let totalItems = 0;
  let skippedNonWebLinks = 0;
  let skippedDuplicateDomains = 0;

  function addBookmark(folderPath: string[], rawUrl: string | null | undefined, rawTitle: string | null | undefined, rawIcon?: string | null) {
    const safeUrl = sanitizeUrl(rawUrl);
    if (!safeUrl) {
      if ((rawUrl || '').trim()) skippedNonWebLinks++;
      return;
    }
    const dk = domainKey(safeUrl);
    if (dk) {
      if (seenDomains.has(dk)) {
        skippedDuplicateDomains++;
        return;
      }
      seenDomains.add(dk);
    }
    const groupTitle = resolveGroupTitle(folderPath, options.defaultGroupTitle, options.readingListTitle);
    const title = Array.from(((rawTitle || '').trim() || fallbackTitle(safeUrl))).slice(0, 120).join('');
    let list = groupMap.get(groupTitle);
    if (!list) {
      list = [];
      groupMap.set(groupTitle, list);
      groupOrder.push(groupTitle);
    }
    list.push({
      title,
      sort: list.length + 1,
      icon: buildIcon(rawIcon, title, safeUrl),
      url: safeUrl,
      urlTitle: '',
      lanUrl: '',
      description: '',
      note: '',
      openMethod: 2,
      pinned: false,
    });
    totalItems++;
  }

  function finalize(sourceBrowser: 'safari' | 'chromium' | 'generic'): BookmarkParseResult {
    const groups: ParsedBookmarkGroup[] = groupOrder
      .map((title, idx) => ({
        title,
        icon: 'lucide:folder',
        description: '',
        sort: idx + 1,
        groupType: options.groupType,
        isPrivate: false,
        items: groupMap.get(title) || [],
      }))
      .filter((g) => g.items.length > 0);
    if (groups.length === 0 || totalItems === 0) throw new Error('No valid bookmarks found');
    return { groups, totalItems, skippedNonWebLinks, skippedDuplicateDomains, sourceBrowser };
  }

  return { addBookmark, finalize };
}

/** 解析 Netscape HTML 收藏夹（正则分词 + 文件夹栈，与前端 DOMParser 遍历等价） */
export function parseBookmarksHtml(rawHtml: string, options: { defaultGroupTitle: string; readingListTitle: string; groupType: string }): BookmarkParseResult {
  const html = stripBom(rawHtml || '');
  if (!html.trim()) throw new Error('Empty bookmark file');
  const collector = createCollector(options);
  const lowerHead = html.slice(0, 4096).toLowerCase();
  let sourceBrowser: 'safari' | 'chromium' | 'generic' = 'generic';
  if (lowerHead.includes('com.apple.readinglist') || /<h3[^>]*\bfolded\b/i.test(html)) sourceBrowser = 'safari';
  else if (/personal_toolbar_folder/i.test(html) || /\bicon="data:image\//i.test(html)) sourceBrowser = 'chromium';

  // 按文档顺序扫描：<H3>…</H3>（待定文件夹）、<A …>…</A>（书签）、<DL>（进入）、</DL>（退出）
  const tokenRe = /<h3\b[^>]*>([\s\S]*?)<\/h3>|<a\b([^>]*)>([\s\S]*?)<\/a>|<dl\b[^>]*>|<\/dl\s*>/gi;
  const folderStack: string[] = [];
  let pendingFolder: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    const tok = m[0];
    const lower = tok.slice(0, 4).toLowerCase();
    if (lower.startsWith('<h3')) {
      const name = (m[1] || '').replace(/<[^>]+>/g, '').trim();
      if (name) pendingFolder = name;
    } else if (lower.startsWith('<a')) {
      pendingFolder = null;
      const attrs = m[2] || '';
      const href = attrs.match(/href\s*=\s*"([^"]*)"/i)?.[1] ?? attrs.match(/href\s*=\s*'([^']*)'/i)?.[1] ?? null;
      const icon = attrs.match(/icon\s*=\s*"([^"]*)"/i)?.[1] ?? attrs.match(/icon\s*=\s*'([^']*)'/i)?.[1] ?? null;
      const title = (m[3] || '').replace(/<[^>]+>/g, '').trim();
      collector.addBookmark(folderStack, href, title, icon);
    } else if (lower.startsWith('<dl')) {
      if (pendingFolder) {
        folderStack.push(pendingFolder);
        pendingFolder = null;
      }
    } else if (tok.toLowerCase().startsWith('</dl')) {
      folderStack.pop();
      pendingFolder = null;
    }
  }
  return collector.finalize(sourceBrowser);
}

/** 解析 Chrome / Edge 原生 Bookmarks JSON */
export function isChromiumBookmarksJson(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const roots = (data as Record<string, unknown>).roots;
  if (!roots || typeof roots !== 'object' || Array.isArray(roots)) return false;
  const r = roots as Record<string, unknown>;
  return Boolean(r.bookmark_bar || r.other || r.synced);
}

export function parseChromiumBookmarksJson(data: unknown, options: { defaultGroupTitle: string; readingListTitle: string; groupType: string }): BookmarkParseResult {
  if (!isChromiumBookmarksJson(data)) throw new Error('Invalid Chromium bookmarks JSON');
  const collector = createCollector(options);
  const roots = (data as { roots: Record<string, unknown> }).roots;
  function walk(node: unknown, folderPath: string[]) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (type === 'url' && typeof obj.url === 'string') {
      collector.addBookmark(folderPath, obj.url, name, null);
      return;
    }
    if (Array.isArray(obj.children)) {
      const next = name ? [...folderPath, name] : folderPath;
      for (const child of obj.children) walk(child, next);
    }
  }
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    if (roots[key]) walk(roots[key], []);
  }
  return collector.finalize('chromium');
}

// ---------- 批量入库（D1 batch 分批写，防大文件超限） ----------
async function importParsedGroups(
  db: Env['DB'],
  userId: number,
  mode: 'append' | 'overwrite',
  groups: ParsedBookmarkGroup[],
): Promise<{ groups: number; items: number; skippedItems: number }> {
  const t = nowStr();
  if (mode === 'overwrite') {
    await qRun(db, 'UPDATE item_icon SET deleted_at=? WHERE user_id=?', t, userId);
    await qRun(db, 'UPDATE item_icon_group SET deleted_at=? WHERE user_id=?', t, userId);
  }
  // 预取已有 URL（一次查询），导入内按 URL 去重
  const existing = await qAll<{ url: string }>(db, 'SELECT url FROM item_icon WHERE user_id=? AND deleted_at IS NULL', userId);
  const seenUrls = new Set(existing.map((r) => r.url));
  let groupCount = 0;
  let itemCount = 0;
  let skipped = 0;
  for (const g of groups) {
    const r = await qRun(
      db,
      'INSERT INTO item_icon_group (created_at, updated_at, icon, title, description, sort, group_type, is_private, user_id) VALUES (?,?,?,?,?,?,?,?,?)',
      t, t, g.icon || 'lucide:folder', truncateRunes(g.title || '未命名', 50), '', Number(g.sort) || 0,
      g.groupType === 'webpage' ? 'webpage' : 'website', g.isPrivate ? 1 : 0, userId,
    );
    const newGroupId = Number(r.meta.last_row_id);
    groupCount++;
    const stmts: ReturnType<Env['DB']['prepare']>[] = [];
    for (const it of g.items) {
      const url = String(it.url || '');
      if (!url || seenUrls.has(url)) {
        skipped++;
        continue;
      }
      seenUrls.add(url);
      const iconJson = JSON.stringify(it.icon ?? {});
      stmts.push(
        db.prepare(
          'INSERT INTO item_icon (created_at, updated_at, icon_json, title, url, url_title, lan_url, extra_links_json, description, note, open_method, sort, pinned, item_icon_group_id, user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).bind(
          t, t, iconJson, truncateRunes(String(it.title || url), 200), url, '', '', '[]', '', '',
          Number(it.openMethod) || 0, Number(it.sort) || 0, it.pinned ? 1 : 0, newGroupId, userId,
        ),
      );
    }
    // D1 batch 每批最多 50 条
    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
      itemCount += stmts.slice(i, i + 50).length;
    }
  }
  return { groups: groupCount, items: itemCount, skippedItems: skipped };
}

// ---------- 路由：POST /api/panel/itemIcon/importBookmarks ----------
// multipart file 字段，或 JSON {html, mode, groupType, defaultGroupTitle}
// mode=append（默认）| overwrite；groupType=website（默认）| webpage
app.post('/api/panel/itemIcon/importBookmarks', loginRequired as never, async (c) => {
  const u = me(c as unknown as Ctx);
  const contentType = c.req.header('content-type') || '';
  let html = '';
  let mode: 'append' | 'overwrite' = 'append';
  let groupType = 'website';
  let defaultGroupTitle = '收藏夹';
  let readingListTitle = '阅读列表';

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData().catch(() => null);
    if (!form) return errMsg('请上传收藏夹文件');
    const f = form.get('file') as File | null;
    if (!f) return errMsg('请上传收藏夹文件');
    if (f.size > 10 * 1024 * 1024) return errMsg('收藏夹文件超过 10 MB');
    html = await f.text();
    const m = String(form.get('mode') || 'append');
    if (m === 'overwrite') mode = 'overwrite';
    const gt = String(form.get('groupType') || 'website');
    if (gt === 'webpage') groupType = 'webpage';
    if (form.get('defaultGroupTitle')) defaultGroupTitle = String(form.get('defaultGroupTitle'));
    if (form.get('readingListTitle')) readingListTitle = String(form.get('readingListTitle'));
  } else {
    const body = await c.req.json().catch(() => ({}));
    html = String(body.html || body.content || '');
    if (body.mode === 'overwrite') mode = 'overwrite';
    if (body.groupType === 'webpage') groupType = 'webpage';
    if (body.defaultGroupTitle) defaultGroupTitle = String(body.defaultGroupTitle);
    if (body.readingListTitle) readingListTitle = String(body.readingListTitle);
  }
  if (!html.trim()) return errMsg('收藏夹内容为空');

  const options = { defaultGroupTitle, readingListTitle, groupType };
  let parsed: BookmarkParseResult;
  try {
    const trimmed = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html;
    if (/^\s*<!doctype\s+netscape-bookmark-file/i.test(trimmed) || /<dl\b/i.test(trimmed)) {
      parsed = parseBookmarksHtml(trimmed, options);
    } else {
      // 尝试 Chromium Bookmarks JSON
      let obj: unknown = null;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = null;
      }
      if (obj && isChromiumBookmarksJson(obj)) {
        parsed = parseChromiumBookmarksJson(obj, options);
      } else {
        // 兜底：按 HTML 再试一次（Safari 无外层 DL 的文件也可能没有 doctype）
        parsed = parseBookmarksHtml(trimmed, options);
      }
    }
  } catch (e) {
    return errMsg('收藏夹解析失败：' + (e as Error).message);
  }
  const stats = await importParsedGroups(c.env.DB, u.id, mode, parsed.groups);
  return ok({
    ...stats,
    skippedNonWebLinks: parsed.skippedNonWebLinks,
    skippedDuplicateDomains: parsed.skippedDuplicateDomains,
    sourceBrowser: parsed.sourceBrowser,
    totalItems: parsed.totalItems,
  });
});

export { app as bookmarksApp };
