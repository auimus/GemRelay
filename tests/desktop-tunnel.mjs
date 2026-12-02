import { EventEmitter } from 'node:events';

// Use the real local MCP server but no ngrok binary or external network.
export function fixtureTransport() {
  let address, stops = 0;
  const copied = [];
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
  };
}
