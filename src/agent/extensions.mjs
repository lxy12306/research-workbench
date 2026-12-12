import { requireText } from '../shared/validation.mjs';

export function createExtensions(env) {
  const values = env.YANLU_MCP_SERVERS ? JSON.parse(env.YANLU_MCP_SERVERS) : [];
  if (!Array.isArray(values) || values.length > 16) throw new Error('MCP 扩展须配置为 JSON 数组。');
  const services = new Map();
  for (const value of values) {
    if (!value || !/^[a-z][a-z0-9-]{1,19}$/.test(value.id ?? '') || services.has(value.id)) {
      throw new Error('MCP 扩展 ID 无效或重复。');
    }
    const url = new URL(requireText(value.url, 'MCP 服务地址', 300));
    const allowedHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !allowedHttp)) throw new Error('MCP 服务须使用 HTTPS 或本机 HTTP。');
    const allow = value.allow;
    if (!Array.isArray(allow) || !allow.length || allow.length > 15 ||
        allow.some(tool => typeof tool !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(tool))) {
      throw new Error('MCP 扩展须列出管理员授权的工具名。');
    }
    const token = typeof value.tokenEnv === 'string' && /^YANLU_MCP_[A-Z0-9_]+_TOKEN$/.test(value.tokenEnv) ? env[value.tokenEnv] : '';
    services.set(value.id, { id: value.id, name: requireText(value.name || value.id, '扩展名', 90), url,
      allow: [...new Set(allow)], token });
  }

  function select(ids = []) {
    if (!Array.isArray(ids) || ids.length > 4 || ids.some(id => !services.has(id))) throw new Error('请选择已登记的 MCP 扩展。');
    return [...new Set(ids)].map(id => services.get(id));
  }

  return {
    list: () => [...services.values()].map(({ id, name, allow }) => ({ id, name, tools: allow })),
    select,
    async connect(selected, signal, log) {
      const specs = [];
      const handlers = {};
      const clients = [];
      if (!selected.length) return { specs, handlers, close: async () => {} };
      const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      ]);

      const close = async () => {
        await Promise.allSettled(clients.map(client => client.close()));
      };
      try {
        for (const service of selected) {
          signal.throwIfAborted();
          const client = new Client({ name: 'yanlu-research-workbench', version: '1.0.0' });
          const transport = new StreamableHTTPClientTransport(service.url, {
            requestInit: { headers: service.token ? { Authorization: 'Bearer ' + service.token } : {} },
            fetch: (input, init) => fetch(input, {
              ...init, redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(18_000), ...(init?.signal ? [init.signal] : [])]),
            }),
          });
          clients.push(client);
          try {
            await client.connect(transport, { timeout: 15_000, signal });
            const response = await client.listTools({}, { timeout: 15_000, signal });
            for (const tool of response.tools) {
              if (!service.allow.includes(tool.name) || JSON.stringify(tool.inputSchema).length > 12_000) continue;
              const name = 'mcp_' + service.id + '_' + tool.name;
              specs.push({
                type: 'function', function: { name, parameters: tool.inputSchema,
                  description: (service.name + ' · ' + (tool.description || tool.name)).slice(0, 900) },
              });
              handlers[name] = async args => {
                const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: 30_000, signal });
                return {
                  error: result.isError === true,
                  text: (result.content ?? []).filter(value => value.type === 'text').map(value => value.text).join('\n').slice(0, 18_000),
                  ...(result.structuredContent && { structured: JSON.stringify(result.structuredContent).slice(0, 12_000) }),
                };
              };
            }
            log(`已连接 MCP 扩展 · ${service.name}`);
          } catch {
            signal.throwIfAborted();
            log(`MCP 扩展未连接 · ${service.name}`);
            await client.close().catch(() => {});
          }
        }
      } catch (error) {
        await close();
        throw error;
      }
      return { specs, handlers, close };
    },
  };
}
