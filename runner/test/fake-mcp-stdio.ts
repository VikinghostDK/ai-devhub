// A tiny MCP server over stdio for the tests: initialize, then tools/list in two pages.
// Its first tool's description carries FAKE_GREETING, so a test can see that env reached it.
import { createInterface } from 'node:readline';

const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
process.stdout.write('a log line that is not JSON\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let m: any;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  else if (m.method === 'tools/list' && !m.params?.cursor && process.env.FAKE_DELAY_MS) setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'slow', description: 'late' }] } }), Number(process.env.FAKE_DELAY_MS));
  else if (m.method === 'tools/list' && !m.params?.cursor) send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'greet', description: `says ${process.env.FAKE_GREETING ?? 'nothing'}` }], nextCursor: 'p2' } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'model_scene', description: 'makes a scene' }] } });
});
