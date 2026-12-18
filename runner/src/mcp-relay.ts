// Inside the AI's box: what the CLI starts for a stdio MCP server. It only relays the MCP messages, both
// ways, over the unix socket the runner made for that server and this turn. The server itself runs outside
// the AI's box, in a box of its own started by the runner (mcp-turn.ts), with its own download cache and its
// own secrets; neither is ever visible here.
// Standalone: mounted alone, imports nothing but node: modules.   node mcp-relay.ts <socket>
import net from 'node:net';

const sock = process.argv[2];
if (!sock) { process.stderr.write('mcp-relay: no socket\n'); process.exit(2); }
const c = net.createConnection(sock);
c.on('connect', () => { process.stdin.pipe(c); c.pipe(process.stdout); });
c.on('error', (e) => { process.stderr.write(`mcp-relay: ${e.message}\n`); process.exit(1); });
c.on('close', () => process.exit(0));
process.stdin.on('end', () => c.end());
