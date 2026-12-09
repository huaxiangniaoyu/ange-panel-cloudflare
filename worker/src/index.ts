import { Hono } from 'hono';
import type { Env } from './lib';
import { bucket, mimeForExt } from './lib';
import { authApp, userApp } from './auth';
import { panelApp } from './routes/panel';
import { systemApp } from './routes/system';
import { iconsApp } from './routes/icons';
import { openApp } from './routes/open';
import { bookmarksApp } from './routes/bookmarks';

const app = new Hono<{ Bindings: Env }>();

// CORS：同域部署不需要；为直接调 workers.dev 调试放行任意源（GET/POST 带 token 头）
app.use('/api/*', async (c, next) => {
  await next();
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Headers', 'token, Authorization, lang, content-type');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
});
app.options('/api/*', (c) => new Response(null, { status: 204, headers: {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'token, Authorization, lang, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
} }));

app.route('/', authApp);
app.route('/', userApp);
app.route('/', panelApp);
app.route('/', systemApp);
app.route('/', iconsApp);
app.route('/', openApp);
app.route('/', bookmarksApp);

// /uploads/*：从 R2 流出（原版静态挂载的等价实现；随机 key 即唯一保密手段）
app.get('/uploads/*', async (c) => {
  const key = c.req.path.slice(1); // 去掉开头的 /
  if (!key.startsWith('uploads/') || key.includes('..')) return new Response('not found', { status: 404 });
  const obj = await bucket(c.env).get(key);
  if (!obj) return new Response('not found', { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('cache-control', 'public, max-age=86400');
  const ext = key.slice(key.lastIndexOf('.')).toLowerCase();
  if (!headers.has('content-type')) headers.set('content-type', mimeForExt(ext));
  if (ext === '.svg') headers.set('content-security-policy', "default-src 'none'; sandbox");
  return new Response(obj.body, { headers });
});

app.notFound((c) => new Response(JSON.stringify({ code: 404, msg: 'not found', data: null }), {
  status: 404,
  headers: { 'content-type': 'application/json' },
}));

app.onError((e, c) => {
  console.error(e);
  return new Response(JSON.stringify({ code: -1, msg: '服务器错误：' + (e as Error).message, data: null }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
});

export default app;
