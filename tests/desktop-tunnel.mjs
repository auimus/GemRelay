import { EventEmitter } from 'node:events';

// Use the real local MCP server but no ngrok binary or external network.
export function fixtureTransport() {
  let address, stops = 0;
  const copied = [], updateRequests = [], externalUrls = [];
  return {
    options: {
      getBinary: async () => 'fixture-ngrok',
      spawnAgent: (_binary, args) => {
        address = args[1];
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { stops++; child.emit('close', 0); };
        return child;
      },
      probe: () => fetch(address + '/healthz'),
      launchTask: async ({ onData }) => {
        onData('stdout', Buffer.from('desktop task fixture output\n'));
        return { done: Promise.resolve({ exitCode: 0 }), stop() {} };
      },
      createExtensions: async () => ({
        hasFastCtx: false,
        servers: () => [{ id: 'dbx', name: 'dbx', available: true }],
        listTools: async () => [{ name: 'dbx_describe_table',
          description: 'Describe fixture table', inputSchema: { type: 'object' } }],
        invoke: async () => ({ content: [{ type: 'text', text: 'fixture describe result' }] }),
        isListed: (server, tool) => server === 'dbx' && tool === 'dbx_describe_table',
        skills: () => ({ skills: [{ id: 'global/demo', name: 'demo', available: true }] }),
        skill: async () => ({ id: 'global/demo', name: 'demo', content: 'fixture skill instructions', nextOffset: null }),
        close: async () => {},
      }),
    },
    address: () => address,
    stopped: () => stops,
    writeClipboard: text => copied.push(text),
    copied: () => copied,
    async requestUpdate(url) {
      updateRequests.push(url);
      if (updateRequests.length === 1) return Response.json({}, { status: 404 });
      if (url.endsWith('?per_page=1')) return Response.json([]);
      return Response.json({ tag_name: 'v9.0.0', prerelease: false, draft: false, html_url: 'https://example.invalid/untrusted' });
    },
    updateRequests: () => updateRequests,
    openExternal: async url => { externalUrls.push(url); },
    externalUrls: () => externalUrls,
  };
}
