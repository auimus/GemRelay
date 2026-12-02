import { EventEmitter } from 'node:events';

// Use the real local MCP server but no ngrok binary or external network.
export function fixtureTransport() {
  let address, stops = 0;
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
    },
    address: () => address,
    stopped: () => stops,
  };
}
