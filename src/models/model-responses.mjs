import { modelEvents } from './model-stream.mjs';

const responseLimit = 2_000_000;
const textLimit = 65_000;
const invalidResponse = () => new Error('模型服务返回了无法识别的 Responses 结果。');

export function responsesRequest(config, messages, toolset) {
  const input = messages.flatMap(message => {
    if (message.role === 'tool') {
      return { type: 'function_call_output', call_id: message.tool_call_id, output: message.content };
    }
    if (message.role === 'assistant' && message.responseItems) return message.responseItems;
    const text = typeof message.content === 'string' ? [{
      ...(message.role === 'assistant' && { type: 'message' }), role: message.role, content: message.content,
    }] : [];
    const calls = (message.tool_calls ?? []).map(call => ({
      type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments,
    }));
    return [...text, ...calls];
  });
  return {
    model: config.model, input, store: false, include: ['reasoning.encrypted_content'],
    ...(toolset.length && {
      tools: toolset.map(tool => ({ type: 'function', ...tool.function, strict: false })),
      tool_choice: 'auto',
    }),
    ...(config.stream && { stream: true }),
    ...(config.effort && { reasoning: { effort: config.effort } }),
  };
}

export function assistantToolHistory(message, calls, content = message.content ?? null) {
  return { role: 'assistant', content, tool_calls: calls, ...(message.responseItems && { responseItems: message.responseItems }) };
}

function result(response, onUsage) {
  if (response?.usage && typeof response.usage === 'object') onUsage?.(response.usage);
  if (['incomplete', 'failed', 'cancelled'].includes(response?.status)) {
    throw new Error('模型服务未完成 Responses 请求。');
  }
  if (response?.status !== 'completed' || !Array.isArray(response.output)) throw invalidResponse();
  const outputText = [];
  const calls = [];
  const callIds = new Set();
  const responseItems = [];
  for (const item of response.output) {
    if (!item || typeof item !== 'object') throw invalidResponse();
    if (item.type === 'reasoning') responseItems.push(item);
    if (item.type === 'message' && item.role === 'assistant') {
      if (!Array.isArray(item.content)) throw invalidResponse();
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') outputText.push(part.text);
        if (part?.type === 'refusal' && typeof part.refusal === 'string') outputText.push(part.refusal);
      }
      responseItems.push(item);
    }
    if (item.type === 'function_call') {
      const { call_id: id, name, arguments: args, status } = item;
      if ((status && status !== 'completed') || typeof id !== 'string' || !id || id.length > 250 ||
          typeof name !== 'string' || !name || name.length > 100 || typeof args !== 'string' ||
          args.length > 140_000 || callIds.has(id) || calls.length >= 8) throw invalidResponse();
      callIds.add(id);
      calls.push({ type: 'function', id, function: { name, arguments: args } });
      responseItems.push(item);
    }
  }
  const content = outputText.join('').slice(0, textLimit);
  if (!content && !calls.length) throw invalidResponse();
  return { role: 'assistant', content: content || null, tool_calls: calls, ...(calls.length && { responseItems }) };
}

async function readJson(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > responseLimit) throw new Error('模型 Responses 结果超过大小限制。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw invalidResponse(); }
}

export async function readResponses(response, onText, onUsage) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return result(await readJson(response), onUsage);
  const fragments = new Map();
  let length = 0;
  for await (const event of modelEvents(response.body, responseLimit)) {
    if (!event || typeof event !== 'object') throw invalidResponse();
    if (event.type === 'response.completed' || ['response.incomplete', 'response.failed', 'response.cancelled'].includes(event.type)) {
      if (event.type !== 'response.completed' && event.response?.status === 'completed') throw invalidResponse();
      return result(event.response, onUsage);
    }
    if (event.type === 'error' || event.error) throw new Error('模型服务终止了 Responses 事件流。');
    if (!onText || !['response.output_text.delta', 'response.refusal.delta'].includes(event.type) || typeof event.delta !== 'string') continue;
    const { output_index: output, content_index: content } = event;
    if (!Number.isSafeInteger(output) || output < 0 || output > 512 || !Number.isSafeInteger(content) || content < 0 || content > 512) {
      throw invalidResponse();
    }
    const delta = event.delta.slice(0, textLimit - length);
    if (!delta) continue;
    const key = output * 513 + content;
    fragments.set(key, (fragments.get(key) ?? '') + delta);
    length += delta.length;
    onText([...fragments].sort(([a], [b]) => a - b).map(([, text]) => text).join(''));
  }
  throw new Error('Responses 事件流在模型完成前断开。');
}
