import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createExtensions } from '../src/agent/extensions.mjs';

test('MCP extension uses real local Streamable HTTP, exposes only configured tools and returns text',
  { timeout: 30_000 }, async () => {
    const invoked = [];
    const peer = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      let bytes = '';
      for await (const part of req) bytes += part;
      const message = JSON.parse(bytes);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result;
      if (message.method === 'initialize') result = {
        protocolVersion: message.params.protocolVersion, serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} },
      };
      else if (message.method === 'tools/list') result = { tools: ['lookup', 'unused'].map(name => ({
        name, description: 'Fixture ' + name, inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      })) };
      else if (message.method === 'tools/call') {
        invoked.push(message.params);
        result = { content: [{ type: 'text', text: 'Verified reference' }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
    await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
    const extensions = createExtensions({
      YANLU_MCP_TEST_TOKEN: 'fixture-token',
      YANLU_MCP_SERVERS: JSON.stringify([{
        id: 'catalog', name: 'Source catalog', url: 'http://127.0.0.1:' + peer.address().port + '/mcp',
        allow: ['lookup'], tokenEnv: 'YANLU_MCP_TEST_TOKEN',
      }]),
    });
    let context;
    try {
      const notices = [];
      context = await extensions.connect(extensions.select(['catalog']), new AbortController().signal, line => notices.push(line));
      assert.match(notices.join(' '), /已连接/);
      assert.deepEqual(context.specs.map(spec => spec.function.name), ['mcp_catalog_lookup']);
      assert.deepEqual(await context.handlers.mcp_catalog_lookup({ query: 'paper' }), { text: 'Verified reference', error: false });
      assert.deepEqual(invoked, [{ name: 'lookup', arguments: { query: 'paper' } }]);
    } finally {
      await context?.close();
      await new Promise(resolve => peer.close(resolve));
    }
  });
