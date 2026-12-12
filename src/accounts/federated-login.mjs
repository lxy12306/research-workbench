import * as oidc from 'openid-client';

const callbackPath = '/api/auth/oidc/callback';
const cookieName = 'yanlu_oidc';
const lifetime = 300;
const cookieKey = /^[A-Za-z0-9_-]{40,64}$/;
const cookieValue = req => (req.headers.cookie ?? '').match(/(?:^|;\s*)yanlu_oidc=([A-Za-z0-9_-]{40,64})(?:;|$)/)?.[1];

function signInCookie(res, address, value, seconds) {
  res.appendHeader('Set-Cookie', `${cookieName}=${value}; Path=${callbackPath}; HttpOnly; SameSite=Lax; Max-Age=${seconds}` +
    (address.protocol === 'https:' ? '; Secure' : ''));
}

export function createFederatedLogin(env) {
  if (env.YANLU_HOSTED !== '1' || !env.YANLU_OIDC_ISSUER) return null;
  const issuer = new URL(env.YANLU_OIDC_ISSUER);
  const development = issuer.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname);
  if ((!development && issuer.protocol !== 'https:') || issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new Error('身份提供方应使用 HTTPS 签发者地址，本机联调可使用回环 HTTP。');
  }
  const id = env.YANLU_OIDC_CLIENT_ID?.trim();
  if (!id || id.length > 500) throw new Error('请配置身份提供方客户端 ID。');
  const secret = env.YANLU_OIDC_CLIENT_SECRET;
  let input;
  try { input = JSON.parse(env.YANLU_OIDC_ACCOUNTS ?? '{}'); }
  catch { throw new Error('身份账号映射需要 JSON。'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('身份账号映射须以外部账号 subject 为键。');
  const accounts = new Map();
  for (const [subject, username] of Object.entries(input)) {
    if (!subject.length || subject.length > 255 || typeof username !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,47}$/i.test(username)) {
      throw new Error('身份账号映射须包含外部账号 subject 和研录账号。');
    }
    accounts.set(subject, username);
  }
  const transactions = new Map();
  let discovery;

  function config() {
    discovery ??= oidc.discovery(issuer, id, secret ? { client_secret: secret } : undefined,
      secret ? oidc.ClientSecretPost(secret) : oidc.None(), {
        timeout: 10, execute: [oidc.enableNonRepudiationChecks, ...(development ? [oidc.allowInsecureRequests] : [])],
        [oidc.customFetch]: (url, options) => {
          const address = new URL(url);
          if (address.username || address.password || (development ? address.origin !== issuer.origin : address.protocol !== 'https:')) {
            throw new Error('身份提供方返回无效的服务地址。');
          }
          return fetch(address, { ...options, redirect: 'error' });
        },
      }).catch(error => { discovery = null; throw error; });
    return discovery;
  }

  return {
    async authorization(res, origin) {
      const provider = await config();
      const now = Date.now();
      for (const [key, value] of transactions) if (value.expires < now) transactions.delete(key);
      if (transactions.size >= 200) throw new Error('登录请求过多，请稍候再试。');
      const state = oidc.randomState();
      const verifier = oidc.randomPKCECodeVerifier();
      const nonce = oidc.randomNonce();
      const browser = oidc.randomState();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      const callback = new URL(callbackPath, origin);
      const address = oidc.buildAuthorizationUrl(provider, { redirect_uri: callback.href, scope: 'openid',
        code_challenge: challenge, code_challenge_method: 'S256', state, nonce });
      if (address.username || address.password || (development ? address.origin !== issuer.origin : address.protocol !== 'https:')) {
        throw new Error('身份提供方返回无效的授权地址。');
      }
      transactions.set(state, { browser, verifier, nonce, callback, expires: now + lifetime * 1000 });
      signInCookie(res, callback, browser, lifetime);
      return address.href;
    },

    async callback(req, res, currentUrl) {
      signInCookie(res, currentUrl, '', 0);
      const state = currentUrl.searchParams.get('state');
      const browser = cookieValue(req);
      if (!cookieKey.test(state ?? '') || currentUrl.searchParams.getAll('state').length !== 1 || !browser) return null;
      const transaction = transactions.get(state);
      if (!transaction || transaction.browser !== browser || transaction.callback.origin !== currentUrl.origin) return null;
      transactions.delete(state);
      if (transaction.expires < Date.now() || currentUrl.search.length > 5000) return null;
      const provider = await config();
      const tokens = await oidc.authorizationCodeGrant(provider, currentUrl, { pkceCodeVerifier: transaction.verifier,
        expectedState: state, expectedNonce: transaction.nonce });
      const claim = tokens.claims();
      return typeof claim?.sub === 'string' ? accounts.get(claim.sub) : null;
    },
  };
}
