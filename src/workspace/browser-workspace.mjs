import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { requireText } from '../shared/validation.mjs';

const defaultOrigins = [
  'https://pubmed.ncbi.nlm.nih.gov', 'https://pmc.ncbi.nlm.nih.gov',
  'https://europepmc.org', 'https://arxiv.org', 'https://clinicaltrials.gov', 'https://www.crossref.org',
];
const viewport = { width: 1120, height: 720 };
const knownBrowsers = process.platform === 'win32'
  ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe']
  : ['/usr/bin/chromium', '/usr/bin/google-chrome'];
const browserEnvironment = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'LANG', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA']);

export const installedChromium = env => env.YANLU_BROWSER_BIN || knownBrowsers.find(path => existsSync(path));

export const chromiumEnvironment = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => browserEnvironment.has(key.toUpperCase())));

const escape = value => String(value).replace(/[&<>"']/g, character => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
));

function historyUrl(value) {
  const address = new URL(value);
  address.hash = '';
  address.pathname = address.pathname.replace(/;(?:jsessionid|phpsessid|sessionid|sid)=[^/;]*/ig, '');
  for (const name of [...address.searchParams.keys()]) {
    const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (/^(?:xamz|xgoog|xms)/.test(normalized) || /(?:token|signature|password|credential|secret|apikey|sessionid|authorization|privatekey)$/.test(normalized) ||
        /^(?:session|sid|phpsessid|code|sig|key|auth|jwt|sso|state)$/.test(normalized)) address.searchParams.delete(name);
  }
  return address.href;
}

function parseOrigins(raw) {
  const values = raw ? raw.split(',').map(value => value.trim()).filter(Boolean) : defaultOrigins;
  return new Set(values.map(value => {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
      throw new Error('浏览器站点须配置为 HTTPS Origin，本机测试可以使用 HTTP。');
    }
    return url.origin;
  }));
}

function loginPairs(raw, origins) {
  if (!raw) return [];
  const entries = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error('研究浏览器的第三方登录配置须为数组。');
  return entries.map(entry => {
    if (!entry || typeof entry.site !== 'string' || !entry.site || typeof entry.identity !== 'string' || !entry.identity ||
        typeof entry.callback !== 'string') throw new Error('第三方登录配置缺少站点或回调路径。');
    const sites = [...parseOrigins(entry.site)];
    const identities = [...parseOrigins(entry.identity)];
    const [site] = sites;
    const [identity] = identities;
    const callback = new URL(entry.callback, site);
    if (sites.length !== 1 || identities.length !== 1 || !origins.has(site) || origins.has(identity) || site === identity ||
        !entry.callback.startsWith('/') || entry.callback.startsWith('//') || callback.origin !== site || callback.search || callback.hash) {
      throw new Error('第三方登录须指定研究站点、单独登记的身份站点和同站回调路径。');
    }
    return { site, identity, callback: callback.pathname };
  });
}

function documentUrl(raw) {
  const address = new URL(raw);
  address.hash = '';
  return address.href;
}

function redirectPage(destination, automatic) {
  const link = escape(destination);
  const refresh = automatic ? '<meta data-workbench-redirect http-equiv="refresh" content="0;url=' + link + '">' : '';
  return { status: 200, contentType: 'text/html; charset=utf-8',
    headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    body: '<!doctype html><meta charset="utf-8">' + refresh + '<title>页面跳转</title>' +
      '<p>目标页面已移动。</p><a href="' + link + '">打开目标页面</a>',
  };
}

export function createBrowserWorkspace(env, { loadHistory = () => [], saveHistory = () => {} } = {}) {
  const executablePath = installedChromium(env);
  const enabled = env.YANLU_BROWSER !== '0' && Boolean(executablePath);
  const origins = parseOrigins(env.YANLU_BROWSER_ORIGINS);
  const formOrigins = env.YANLU_BROWSER_FORM_ORIGINS ? parseOrigins(env.YANLU_BROWSER_FORM_ORIGINS) : new Set();
  if ([...formOrigins].some(origin => !origins.has(origin))) throw new Error('表单提交站点也须登记为研究浏览器站点。');
  const pairs = loginPairs(env.YANLU_BROWSER_SIGN_IN, origins);
  const sessions = new Map();
  const histories = new Map();
  let browser;

  const allowed = value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && origins.has(url.origin);
    } catch {
      return false;
    }
  };

  function history(project) {
    if (!histories.has(project)) {
      const original = loadHistory(project);
      const usable = original.filter(item => allowed(item.url)).slice(-40).map(item => ({ ...item, url: historyUrl(item.url) }));
      histories.set(project, usable);
      if (original.length !== usable.length || original.some((item, index) => item.url !== usable[index]?.url)) {
        try { saveHistory(project, usable); } catch { console.error('更新浏览轨迹失败。'); }
      }
    }
    return histories.get(project);
  }

  function remember(project, raw) {
    const url = historyUrl(raw);
    const entries = history(project);
    if (url.length > 1200 || entries.at(-1)?.url === url) return;
    entries.push({ url, time: new Date().toISOString() });
    if (entries.length > 40) entries.shift();
    try { saveHistory(project, entries); } catch { console.error('保存浏览轨迹失败。'); }
  }

  const signInPair = (source, destination) => pairs.find(pair => pair.site === source && pair.identity === destination);
  const loginCallback = (address, pair) => address.origin === pair.site && address.pathname === pair.callback;
  const formAllowed = (active, origin) => active.mode === 'human' && (
    formOrigins.has(origin) || active.signIn?.identity === origin);

  async function makeSession(project) {
    browser ??= chromium.launch({
      executablePath, headless: true, chromiumSandbox: true,
      env: chromiumEnvironment(),
      args: ['--disable-quic', '--disable-background-networking', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      timeout: 15_000,
    }).then(instance => {
      instance.once('disconnected', () => { browser = null; sessions.clear(); });
      return instance;
    }).catch(error => { browser = null; throw error; });
    const context = await (await browser).newContext({ viewport, acceptDownloads: false, serviceWorkers: 'block' });
    const state = { context, page: null, mode: 'human', submit: null, signIn: null, redirect: null };
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
      const request = route.request();
      let response;
      try {
        const address = new URL(request.url());
        const simple = ['GET', 'HEAD'].includes(request.method());
        const main = request.isNavigationRequest() && request.frame() === state.page?.mainFrame();
        const pageOrigin = new URL(state.page?.url() || 'about:blank').origin;
        const bridge = main && state.redirect?.destination === address.href ? state.redirect : null;
        const human = state.mode === 'human';
        const selected = main && simple && human && !state.signIn && signInPair(pageOrigin, address.origin);
        if (selected) state.signIn = { ...selected, returning: false };
        const login = state.signIn;
        const identityPage = human && login?.identity === address.origin;
        const outsideLogin = login && main && address.origin !== login.identity && address.origin !== login.site;
        const unexpectedReturn = login && main && address.origin === login.site &&
          pageOrigin === login.identity && !loginCallback(address, login);
        const permit = state.submit;
        const submitted = !simple && request.method() === 'POST' && human && permit?.address === request.url() &&
          permit.until > Date.now() && !permit.used && main &&
          (request.postDataBuffer()?.length ?? 0) <= 100_000;
        if (address.username || address.password || (!allowed(address.href) && !identityPage) ||
            outsideLogin || unexpectedReturn || (!simple && !submitted)) {
          await route.abort('blockedbyclient');
          return;
        }
        if (main && login && loginCallback(address, login)) login.returning = true;
        if (submitted) permit.used = true;
        response = await route.fetch({ maxRedirects: 0, timeout: 13_000 });
        if ((main || identityPage) && (login !== state.signIn || human !== (state.mode === 'human'))) {
          await route.abort('blockedbyclient');
          return;
        }
        const location = response.headers().location;
        if (response.status() >= 300 && response.status() < 400 && location) {
          const destination = new URL(location, address);
          const to = destination.origin;
          const safeMethod = simple || (submitted && [302, 303].includes(response.status()));
          const start = main && safeMethod && human && !login && signInPair(address.origin, to);
          if (start) state.signIn = { ...start, returning: false };
          const flow = state.signIn;
          const loginRedirect = flow && (address.origin === flow.identity
            ? to === flow.identity || loginCallback(destination, flow)
            : to === flow.site || (!flow.returning && to === flow.identity));
          const sameSiteRedirect = !flow && (submitted || bridge) && to === address.origin && allowed(destination.href);
          const automatic = main && human && safeMethod && (loginRedirect || sameSiteRedirect);
          if (destination.username || destination.password || (flow && !automatic) || (bridge?.hops ?? 0) >= 11) {
            await route.abort('blockedbyclient');
          } else if (automatic) {
            state.redirect = { source: documentUrl(address), destination: documentUrl(destination), hops: (bridge?.hops ?? 0) + 1 };
            // A fulfilled HTTP redirect can skip Playwright routing on later hops. A new document navigation is routed again.
            await route.fulfill(redirectPage(destination.href, true));
          } else if (allowed(destination.href) && request.isNavigationRequest()) {
            await route.fulfill(redirectPage(destination.href, false));
          } else await route.abort('blockedbyclient');
        } else {
          const bytes = Number(response.headers()['content-length']);
          if (bytes > 10_000_000) await route.abort('blockedbyclient');
          else await route.fulfill({ response });
        }
      } catch {
        await route.abort('failed').catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    });
    const page = await context.newPage();
    state.page = page;
    page.setDefaultTimeout(12_000);
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => {}); });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const address = new URL(frame.url());
      const current = documentUrl(address);
      if (state.redirect?.source === current) return;
      if (state.redirect?.destination === current) state.redirect = null;
      if (state.signIn) {
        if (!state.signIn.returning || address.origin !== state.signIn.site || loginCallback(address, state.signIn)) return;
        state.signIn = null;
      }
      if (allowed(address.href)) remember(project, address.href);
    });
    return state;
  }

  async function session(project, create = false) {
    if (!enabled) throw new Error('此宿主未配置研究浏览器。');
    if (!sessions.has(project) && create) {
      if (sessions.size >= 4) throw new Error('已有四个研究浏览器会话，请先关闭一个。');
      sessions.set(project, makeSession(project).catch(error => {
        sessions.delete(project);
        throw error;
      }));
    }
    return await sessions.get(project) ?? null;
  }

  async function info(project, active) {
    const entries = history(project);
    if (!active) return { open: false, mode: 'human', history: entries, lastUrl: entries.at(-1)?.url ?? null };
    const raw = active.page.url();
    const origin = new URL(raw).origin;
    return {
      open: true, mode: active.mode, signIn: Boolean(active.signIn),
      url: active.signIn ? (origin === active.signIn.identity ? origin : '') : allowed(raw) ? historyUrl(raw) : raw === 'about:blank' ? raw : '',
      title: active.signIn ? '第三方登录' : await active.page.title(),
      forms: formAllowed(active, origin),
      width: viewport.width, height: viewport.height, history: entries, lastUrl: entries.at(-1)?.url ?? null,
    };
  }

  async function navigate(active, value) {
    const url = requireText(value, '网页地址', 1200);
    if (!allowed(url)) throw new Error('此网页不在宿主允许的站点中。');
    active.signIn = null;
    active.redirect = null;
    const response = await active.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 18_000 });
    if (response && response.status() >= 400) throw new Error(`网页返回 HTTP ${response.status()}。`);
    await waitForRedirect(active);
  }

  async function waitForRedirect(active) {
    if (active.redirect) await active.page.waitForFunction(() => !document.querySelector('meta[data-workbench-redirect]'),
      undefined, { timeout: 15000 });
    await active.page.waitForLoadState('domcontentloaded');
  }

  async function submitForm(active) {
    const origin = new URL(active.page.url()).origin;
    if (!formAllowed(active, origin)) throw new Error('此站点尚未启用人工表单提交。');
    if (active.submit) throw new Error('浏览器正在提交另一个表单。');
    const result = await active.page.evaluate(() => {
      const form = document.activeElement?.form;
      return form instanceof HTMLFormElement ? { action: form.action, method: form.method, target: form.target, enctype: form.enctype } : null;
    });
    const address = result ? new URL(result.action) : null;
    if (!result || result.method !== 'post' || (result.target && result.target !== '_self') ||
        !['application/x-www-form-urlencoded', 'text/plain'].includes(result.enctype) ||
        address.origin !== origin || address.username || address.password) {
      throw new Error('请选中同站点 POST 表单中的字段。');
    }
    address.hash = '';
    if (active.submit || active.mode !== 'human') throw new Error('请在人工接管时逐个提交表单。');
    const permit = { address: address.href, until: Date.now() + 3500, used: false };
    active.submit = permit;
    const submitted = active.page.waitForEvent('framenavigated', { predicate: frame => frame === active.page.mainFrame(), timeout: 4500 });
    void submitted.catch(() => {});
    try {
      await active.page.evaluate(expected => {
        const form = document.activeElement?.form;
        if (form instanceof HTMLFormElement && form.action === expected && form.method === 'post') HTMLFormElement.prototype.requestSubmit.call(form);
      }, result.action);
      await submitted;
      await waitForRedirect(active);
      const finalOrigin = new URL(active.page.url()).origin;
      if (!permit.used || (!allowed(active.page.url()) && active.signIn?.identity !== finalOrigin)) throw new Error('网页未接收表单。');
    } catch {
      throw new Error('表单尚未提交成功，请核对当前字段。');
    } finally { if (active.submit === permit) active.submit = null; }
  }

  const recent = (project) => sessions.get(project);
  return {
    config: () => ({ enabled, origins: [...origins] }),
    async info(project) { return info(project, await recent(project)); },
    async control(project, input) {
      const action = input.action;
      if (action === 'close') {
        const active = await recent(project);
        sessions.delete(project);
        await active?.context.close();
        return info(project, null);
      }
      if (action === 'clear-history') {
        histories.delete(project);
        saveHistory(project, []);
        return info(project, await recent(project));
      }
      const last = action === 'resume' ? history(project).at(-1)?.url : null;
      if (action === 'resume' && !last) throw new Error('当前项目没有可继续的浏览记录。');
      const active = await session(project, ['navigate', 'open', 'resume'].includes(action));
      if (!active) throw new Error('请先打开项目浏览器。');
      if (action === 'mode') {
        if (input.mode === 'agent' && active.signIn) throw new Error('请完成第三方登录或打开其它研究页面再交给助手。');
        active.mode = input.mode === 'agent' ? 'agent' : 'human';
        active.submit = null;
      }
      else if (action !== 'open') {
        if (active.mode !== 'human') throw new Error('请先接管浏览器。');
        if (action === 'navigate' || action === 'resume') await navigate(active, last ?? input.url);
        else if (action === 'back') {
          if (active.signIn) await navigate(active, history(project).at(-1)?.url || active.signIn.site + '/');
          else await active.page.goBack({ waitUntil: 'domcontentloaded', timeout: 14000 });
        }
        else if (action === 'click') {
          const { x, y } = input;
          if (!Number.isFinite(x) || x < 0 || x > viewport.width || !Number.isFinite(y) || y < 0 || y > viewport.height) {
            throw new Error('点击位置无效。');
          }
          await active.page.mouse.click(x, y);
        } else if (action === 'scroll') await active.page.mouse.wheel(0, input.direction === 'up' ? -510 : 510);
        else if (action === 'text') {
          if (typeof input.text !== 'string' || !input.text.length || input.text.length > 1000) throw new Error('输入文本须为 1 至 1000 个字符。');
          await active.page.keyboard.insertText(input.text);
        }
        else if (action === 'enter') await active.page.keyboard.press('Enter');
        else if (action === 'submit') await submitForm(active);
        else throw new Error('未识别的浏览器操作。');
      }
      return info(project, active);
    },
    async screenshot(project) {
      const active = await session(project);
      if (!active) throw new Error('请先打开项目浏览器。');
      return active.page.screenshot({ type: 'png', timeout: 12000 });
    },
    async research(project, url) {
      const active = await session(project);
      if (!active || active.mode !== 'agent') throw new Error('浏览器正在人工控制，用户可交还给助手。');
      if (url) await navigate(active, url);
      const state = await info(project, active);
      if (state.signIn || active.mode !== 'agent') throw new Error('浏览器正在人工控制，用户可交还给助手。');
      const snapshot = await active.page.locator('body').innerText({ timeout: 10000 });
      return { url: state.url, title: state.title, text: snapshot.slice(0, 22_000) };
    },
    async close() {
      await Promise.allSettled([...sessions.values()].map(async instance => (await instance).context.close()));
      sessions.clear();
      if (browser) await (await browser.catch(() => null))?.close();
    },
  };
}
