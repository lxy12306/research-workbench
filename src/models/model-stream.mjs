const CONTENT_MAX = 65_000;
const ARGUMENTS_MAX = 160_000;

export async function* modelEvents(stream, maxFrame = ARGUMENTS_MAX * 2) {
  if (!stream) throw new Error('模型没有返回事件流。');
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  let size = 0;
  let ended = false;

  function frame() {
    if (!data.length) return;
    const serialized = data.join('\n');
    data = [];
    size = 0;
    if (serialized === '[DONE]') {
      ended = true;
      return;
    }
    try {
      return JSON.parse(serialized);
    } catch {
      throw new Error('模型返回了无效的流式数据。');
    }
  }

  function* lines(flush = false) {
    while (!ended) {
      const end = buffer.indexOf('\n');
      if (end < 0 && (!flush || !buffer)) break;
      const line = (end < 0 ? buffer : buffer.slice(0, end)).replace(/\r$/, '');
      buffer = end < 0 ? '' : buffer.slice(end + 1);
      if (!line) {
        const event = frame();
        if (event !== undefined) yield event;
      } else if (line.startsWith('data:')) {
        size += line.length + 1;
        if (size > maxFrame || data.length >= 1024) throw new Error('模型事件流包含超长消息。');
        data.push(line.slice(5).trimStart());
      }
    }
  }

  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    yield* lines();
    if (ended) break;
    if (buffer.length > maxFrame) throw new Error('模型事件流包含超长消息。');
  }
  if (!ended) {
    buffer += decoder.decode();
    yield* lines(true);
    const event = frame();
    if (event !== undefined) yield event;
  }
}

export async function readModelStream(stream, onText, onUsage) {
  const calls = new Map();
  let content = '';
  for await (const event of modelEvents(stream)) {
    if (!event || typeof event !== 'object') throw new Error('模型返回了无效的流式数据。');
    if (event.error) throw new Error('模型服务终止了流式请求。');
    if (event.usage && typeof event.usage === 'object') onUsage?.(event.usage);
    const delta = event.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string') {
      content = (content + delta.content).slice(0, CONTENT_MAX);
      onText?.(content);
    }
    for (const fragment of delta.tool_calls ?? []) {
      const index = fragment.index ?? 0;
      if (!Number.isInteger(index) || index < 0 || index >= 8) throw new Error('流式工具调用数量超限。');
      const entry = calls.get(index) ?? { type: 'function', id: '', function: { name: '', arguments: '' } };
      if (typeof fragment.id === 'string') entry.id = fragment.id;
      if (typeof fragment.function?.name === 'string') entry.function.name += fragment.function.name;
      if (typeof fragment.function?.arguments === 'string') entry.function.arguments += fragment.function.arguments;
      if (entry.function.arguments.length > ARGUMENTS_MAX) throw new Error('流式工具参数超过大小限制。');
      calls.set(index, entry);
    }
  }
  return {
    role: 'assistant', content: content || null,
    tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
  };
}
