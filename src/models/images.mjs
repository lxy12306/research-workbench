import { FILE_LIMIT, requireText } from '../shared/validation.mjs';
import { loopbackModelEndpoint } from './endpoint.mjs';

export function localImageConfiguration(env) {
  const { YANLU_LOCAL_IMAGE_BASE_URL: address, YANLU_LOCAL_IMAGE_MODEL: model } = env;
  if (!address && !model) return null;
  return { base: loopbackModelEndpoint(address, '本机图像模型地址'), model: requireText(model, '本机图像模型 ID', 150) };
}

export function imageRequest(input) {
  const prompt = requireText(input.prompt, '图像描述', 8000);
  const model = requireText(input.model, '图像模型 ID', 150);
  const size = input.size || '1024x1024';
  if (!['1024x1024', '1024x1536', '1536x1024'].includes(size)) throw new Error('请选择支持的图像尺寸。');
  return { model, prompt, size, n: 1 };
}

export async function generateImage(config, input, signal, fetcher = fetch) {
  const response = await fetcher(config.base + '/images/generations', {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(210_000)]),
    headers: { 'Content-Type': 'application/json', ...(config.key && { Authorization: `Bearer ${config.key}` }) },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`图像模型返回 HTTP ${response.status}。请核对图像模型 ID 和权限。`);
  }
  const output = await response.json();
  const raw = output.data?.[0]?.b64_json;
  if (typeof raw !== 'string' || raw.length > Math.ceil(FILE_LIMIT * 4 / 3) + 4) throw new Error('图像服务须返回有效的 Base64 图像。');
  const data = Buffer.from(raw, 'base64');
  if (data.length > FILE_LIMIT) throw new Error('生成图像超过文件大小限制。');
  let extension;
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') extension = 'png';
  else if (data.subarray(0, 3).toString('hex') === 'ffd8ff') extension = 'jpg';
  else if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') extension = 'webp';
  else throw new Error('图像服务返回了不支持的格式。');
  return { data, extension, usage: output.usage ?? null };
}
