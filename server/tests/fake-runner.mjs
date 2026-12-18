// A stand-in runner for server/tests/tabs-test.sh: answers GET /activity on its socket, busy while the
// flag file exists. With "mute" it never listens (a runner that does not come up).
//   node fake-runner.mjs <socket> <busy-flag-file> [mute]
import fs from 'node:fs';
import http from 'node:http';

const [sock, flag, mode] = process.argv.slice(2);
if (mode === 'mute') setInterval(() => {}, 60_000);
else {
  try { fs.unlinkSync(sock); } catch { /* none */ }
  http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/activity') {
      const busy = fs.existsSync(flag);
      res.end(JSON.stringify({ conversations: busy ? [{ id: 'c1', title: 'x', state: 'working', providers: ['claude'], since: 1 }] : [] }));
    } else { res.statusCode = 404; res.end('{}'); }
  }).listen(sock, () => fs.chmodSync(sock, 0o660));
}
