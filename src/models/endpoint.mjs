import { requireText } from '../shared/validation.mjs';

export function endpoint(value) {
  let url;
  try {
    url = new URL(requireText(value, 'API 地址', 300));
  } catch {
    throw new Error('请输入有效的 API 地址，例如 https://api.openai.com/v1。');
  }
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:'))) {
    throw new Error('API 地址须使用 HTTPS，本机服务可使用 HTTP。');
  }
  return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

export function loopbackModelEndpoint(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请填写有效的' + label + '。'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error(label + '须是以 /v1 结尾的回环 HTTP 地址。');
  }
  return url.origin + '/v1';
}
