import { Hono } from 'hono';
import type { Env } from '../lib';
import { getSetting, getSettingJson, isMultiAccountSwitch, isPublicVisitEnabled, ok } from '../lib';

type Vars = { user?: unknown; visitMode?: number };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.get('/api/openness/loginConfig', async (c) => {
  const appCfg = await getSettingJson<Record<string, unknown>>(c.env.DB, 'system_application', {});
  const slogans = await getSettingJson<Record<string, unknown>>(c.env.DB, 'panel_slogan_config', {});
  const [pubEnabled, multi] = await Promise.all([isPublicVisitEnabled(c.env.DB), isMultiAccountSwitch(c.env.DB)]);
  return ok({
    loginCaptcha: !!appCfg.loginCaptcha,
    register: !!appCfg.openRegister,
    publicVisitEnabled: pubEnabled,
    multiAccountSwitch: multi,
    loginAppearance: {
      backgroundImageSrc: '',
      backgroundBlur: 0,
      backgroundMaskOpacity: 0,
      cardBackgroundOpacity: 100,
      borderRadius: 16,
    },
    panelSlogan: String(slogans.panelSlogan || ''),
    extensionSlogan: String(slogans.extensionSlogan || ''),
  });
});

app.get('/api/openness/getDisclaimer', async (c) => {
  const v = await getSetting(c.env.DB, 'disclaimer');
  return ok(v ?? '');
});

app.get('/api/openness/getAboutDescription', async (c) => {
  const v = await getSetting(c.env.DB, 'web_about_description');
  return ok(v ?? '');
});

export { app as openApp };
