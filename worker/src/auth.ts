import { Hono, type Context } from 'hono';
import bcrypt from 'bcryptjs';
import type { Env } from './lib';
import { err, errMsg, getPublicUserId, getSettingJson, ok, qOne, qRun, randCode, randHexBytes, toUser } from './lib';

export type AuthedUser = Record<string, unknown> & { id: number; role: number; status: number };
type Ctx = Context<{ Bindings: Env; Variables: { user?: AuthedUser; visitMode?: number } }>;

export const VISIT_MODE_LOGIN = 0;
export const VISIT_MODE_PUBLIC = 1;

// ---------- token ----------
export function getReqToken(c: Ctx): string {
  const t = c.req.header('token') || '';
  if (t) return t;
  const auth = c.req.header('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

async function loadUserByBToken(env: Env, bToken: string): Promise<AuthedUser | null> {
  const row = await qOne<Record<string, unknown>>(
    env.DB,
    "SELECT * FROM user WHERE token=? AND deleted_at IS NULL",
    bToken,
  );
  if (!row) return null;
  return toUser(row, true) as unknown as AuthedUser;
}

async function resolveSession(env: Env, cToken: string): Promise<AuthedUser | null> {
  if (!cToken) return null;
  const raw = await env.SESSIONS.get('sess:' + cToken);
  if (!raw) return null;
  let sess: { bToken?: string; userId?: number };
  try {
    sess = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!sess.bToken) return null;
  const user = await loadUserByBToken(env, sess.bToken);
  if (!user) return null;
  if (user.status !== 1) return null;
  return user;
}

// ---------- 中间件 ----------
export async function loginRequired(c: Ctx, next: () => Promise<void>) {
  const user = await resolveSession(c.env, getReqToken(c));
  if (!user) {
    return err(1001, '登录已过期，请重新登录');
  }
  c.set('user', user);
  c.set('visitMode', VISIT_MODE_LOGIN);
  await next();
}

export async function publicMode(c: Ctx, next: () => Promise<void>) {
  const user = await resolveSession(c.env, getReqToken(c));
  if (user) {
    c.set('user', user);
    c.set('visitMode', VISIT_MODE_LOGIN);
    await next();
    return;
  }
  const pubId = await getPublicUserId(c.env.DB);
  if (!pubId) {
    return err(1001, '登录已过期，请重新登录');
  }
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE id=? AND deleted_at IS NULL', pubId);
  if (!row || row.status !== 1) {
    return err(1001, '登录已过期，请重新登录');
  }
  c.set('user', toUser(row, true) as unknown as AuthedUser);
  c.set('visitMode', VISIT_MODE_PUBLIC);
  await next();
}

export async function adminRequired(c: Ctx, next: () => Promise<void>) {
  const user = await resolveSession(c.env, getReqToken(c));
  if (!user) {
    return err(1001, '登录已过期，请重新登录');
  }
  if (user.role !== 1) {
    return err(1005, '无权限访问');
  }
  c.set('user', user);
  c.set('visitMode', VISIT_MODE_LOGIN);
  await next();
}

export function currentUser(c: Ctx): AuthedUser {
  return c.get('user')!;
}

// ---------- 登录限流（KV，15 分钟窗口） ----------
const RATE_WINDOW_S = 15 * 60;
async function rateGet(env: Env, key: string): Promise<{ count: number; until: number }> {
  const raw = await env.SESSIONS.get('rl:' + key);
  if (!raw) return { count: 0, until: 0 };
  try {
    return JSON.parse(raw);
  } catch {
    return { count: 0, until: 0 };
  }
}
async function rateHit(env: Env, key: string, nowS: number): Promise<void> {
  const cur = await rateGet(env, key);
  const count = cur.until > nowS ? cur.count + 1 : 1;
  await env.SESSIONS.put('rl:' + key, JSON.stringify({ count, until: nowS + RATE_WINDOW_S }), { expirationTtl: RATE_WINDOW_S });
}
async function rateClear(env: Env, key: string): Promise<void> {
  await env.SESSIONS.delete('rl:' + key);
}
async function rateLimited(env: Env, ipKey: string, userKey: string, nowS: number): Promise<boolean> {
  const a = await rateGet(env, ipKey);
  const b = await rateGet(env, userKey);
  if (a.until > nowS && a.count >= 10) return true;
  if (b.until > nowS && b.count >= 20) return true;
  return false;
}

// ---------- 路由 ----------
export const authApp = new Hono<{ Bindings: Env; Variables: { user?: AuthedUser; visitMode?: number } }>();

authApp.post('/api/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password || password.length > 64) {
    return err(1003, '用户名或密码错误');
  }
  // 登录验证码：Cloudflare 版首版不支持图形验证码；若开启则直接提示关闭
  const app = await getSettingJson<Record<string, unknown>>(c.env.DB, 'system_application', {});
  if (app.loginCaptcha) {
    return errMsg('图形验证码暂不支持，请管理员在设置中关闭登录验证码后重试');
  }
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown';
  const ipKey = `ip:${ip}:${username}`;
  const userKey = `user:${username}`;
  const nowS = Math.floor(Date.now() / 1000);
  if (await rateLimited(c.env, ipKey, userKey, nowS)) {
    return errMsg('登录失败次数过多，请 15 分钟后再试');
  }
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE username=? AND deleted_at IS NULL', username);
  if (!row) {
    await rateHit(c.env, ipKey, nowS);
    await rateHit(c.env, userKey, nowS);
    return err(1003, '用户名或密码错误');
  }
  let matched = false;
  try {
    matched = bcrypt.compareSync(password, String(row.password));
  } catch {
    matched = false;
  }
  if (!matched) {
    await rateHit(c.env, ipKey, nowS);
    await rateHit(c.env, userKey, nowS);
    return err(1003, '用户名或密码错误');
  }
  if (row.status !== 1) {
    return err(1004, '账号已停用或未激活');
  }
  await rateClear(c.env, ipKey);
  await rateClear(c.env, userKey);

  // bToken：持久令牌，首次登录生成
  let bToken = String(row.token || '');
  if (!bToken) {
    for (let i = 0; i < 5; i++) {
      const cand = randCode(32);
      const clash = await qOne(c.env.DB, 'SELECT id FROM user WHERE token=?', cand);
      if (clash) continue;
      const r = await qRun(c.env.DB, "UPDATE user SET token=? WHERE id=? AND (token='' OR token IS NULL)", cand, row.id);
      if (r.meta.changes > 0) {
        bToken = cand;
        break;
      }
      const refreshed = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT token FROM user WHERE id=?', row.id);
      if (refreshed && refreshed.token) {
        bToken = String(refreshed.token);
        break;
      }
    }
    if (!bToken) return errMsg('登录失败，请稍后重试');
  }

  const cToken = randHexBytes(32);
  await c.env.SESSIONS.put('sess:' + cToken, JSON.stringify({ v: 2, ts: nowS, bToken, userId: row.id }));
  const info = toUser(row, false);
  info.token = cToken;
  return ok(info);
});

authApp.post('/api/logout', async (c) => {
  const t = getReqToken(c as unknown as Ctx);
  if (t) await c.env.SESSIONS.delete('sess:' + t);
  return ok();
});

// ---------- 用户个人接口 ----------
export const userApp = new Hono<{ Bindings: Env; Variables: { user?: AuthedUser; visitMode?: number } }>();

userApp.post('/api/user/getInfo', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Ctx);
  return ok({ userId: u.id, id: u.id, headImage: u.headImage ?? '', name: u.name ?? '', role: u.role });
});

userApp.post('/api/user/updatePassword', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const oldPw = String(body.oldPassword || body.oldPwd || '');
  const newPw = String(body.newPassword || body.newPwd || '');
  if (newPw.length < 4 || newPw.length > 64) return errMsg('新密码长度须在 4-64 位之间');
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE id=?', u.id);
  if (!row) return err(1001, '登录已过期，请重新登录');
  if (!bcrypt.compareSync(oldPw, String(row.password))) return err(1003, '原密码错误');
  const hash = bcrypt.hashSync(newPw, 10);
  await qRun(c.env.DB, "UPDATE user SET password=?, token='', updated_at=? WHERE id=?", hash, new Date().toISOString(), u.id);
  // 改密踢掉全部会话：删除该用户已知的 cToken 无法枚举，改为 bToken 失效即全部会话失效
  return ok();
});

userApp.post('/api/user/updateInfo', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Ctx);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name ?? '').slice(0, 20);
  const headImage = String(body.headImage ?? '').slice(0, 200);
  await qRun(c.env.DB, 'UPDATE user SET name=?, head_image=?, updated_at=? WHERE id=?', name, headImage, new Date().toISOString(), u.id);
  return ok();
});

userApp.post('/api/user/getReferralCode', loginRequired as never, async (c) => {
  const u = currentUser(c as unknown as Ctx);
  const row = await qOne<Record<string, unknown>>(c.env.DB, 'SELECT referral_code FROM user WHERE id=?', u.id);
  let code = String(row?.referral_code || '');
  if (!code) {
    code = randCode(10);
    await qRun(c.env.DB, 'UPDATE user SET referral_code=? WHERE id=?', code, u.id);
  }
  return ok({ referralCode: code });
});

userApp.post('/api/user/getAuthInfo', publicMode as never, async (c) => {
  const u = currentUser(c as unknown as Ctx);
  const visitMode = (c as unknown as Ctx).get('visitMode') ?? VISIT_MODE_LOGIN;
  const [multi, pubEnabled] = await Promise.all([
    (async () => {
      const v = await c.env.DB.prepare('SELECT config_value FROM system_setting WHERE config_name=?').bind('panel_multi_account_switch').first<{ config_value: string }>();
      return v?.config_value === 'true' || v?.config_value === '1';
    })(),
    (async () => {
      const v = await c.env.DB.prepare('SELECT config_value FROM system_setting WHERE config_name=?').bind('panel_public_user_id').first<{ config_value: string }>();
      return !!v?.config_value && v.config_value !== 'null';
    })(),
  ]);
  if (visitMode === VISIT_MODE_PUBLIC) {
    return ok({
      user: { headImage: u.headImage ?? '', name: u.name ?? '' },
      visitMode,
      multiAccountSwitch: multi,
      publicVisitEnabled: pubEnabled,
    });
  }
  return ok({
    user: toUser(await qOne<Record<string, unknown>>(c.env.DB, 'SELECT * FROM user WHERE id=?', u.id) ?? {}, false),
    visitMode,
    multiAccountSwitch: multi,
    publicVisitEnabled: pubEnabled,
  });
});
