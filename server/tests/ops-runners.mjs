// Stand-in runners for opsd-test.sh, one per argument "<socket>=<how>", in one process:
//   good, busy, old (no /about, as before 1.8), mute (never answers), drip (a byte now and then),
//   huge (never stops), liar (values of the wrong kind), broken (500)
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const VERSION = '1.8.0';
const json = (res, body, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
for (const arg of process.argv.slice(2)) {
  const [sock, how] = arg.split('=');
  try { fs.unlinkSync(sock); } catch { /* none */ }
  let server;
  if (how === 'mute') server = net.createServer((c) => c.on('error', () => {}));
  else if (how === 'drip' || how === 'huge') server = net.createServer((c) => {
    c.on('error', () => {});
    c.write('HTTP/1.1 200 OK\r\n\r\n{"conversations":[');
    const t = setInterval(() => c.write(how === 'drip' ? ' ' : ' '.repeat(65536)), how === 'drip' ? 200 : 1);
    c.on('close', () => clearInterval(t));
  });
  else server = http.createServer((req, res) => {
    if (how === 'broken') return json(res, {}, 500);
    if (req.url === '/activity') return json(res, { conversations: how === 'busy' ? [{ id: 'c1' }] : [] });
    if (req.url !== '/about' || how === 'old') return json(res, { error: { code: 'not_found', message: 'No such route.' } }, 404);
    if (how === 'liar') return json(res, { version: '<b>9.9.9</b>', schema: { x: 1 }, started: 'now', secret: 'leak-me' });
    json(res, { version: VERSION, schema: 14, started: Date.now(), secret: 'leak-me' });
  });
  server.listen(sock, () => fs.chmodSync(sock, 0o666));
}
