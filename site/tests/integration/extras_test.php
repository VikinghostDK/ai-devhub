<?php
declare(strict_types=1);

suite('mcp, skills, chunked uploads, renewal');

function x_user(): Browser
{
    static $b = null;
    if ($b && $b->get('/api/session')['status'] === 200) return $b;
    h_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

test('MCP: add, list, search the registry, import, check, switch off, delete', function () {
    $b = x_user();
    $csrf = $b->csrf();
    eq(200, $b->write('PUT', '/api/work/mcp/files', ['name' => 'files', 'command' => 'npx', 'args' => ['-y', 'some-mcp']], $csrf)['status']);
    ok(in_array('files', array_column(json_decode($b->get('/api/work/mcp')['body'], true)['servers'], 'name'), true), 'listed');
    $reg = $b->get('/api/work/mcp/registry?q=blend');
    if (h_real()) {
        // The public registry over the internet: whatever it holds today, in the contract's shape.
        ok(in_array($reg['status'], [200, 502, 503], true), 'registry answered ' . $reg['status']);
        foreach ($reg['status'] === 200 ? json_decode($reg['body'], true)['servers'] : [] as $e) ok(isset($e['name'], $e['server']) && is_array($e['needs']), 'entry shape');
    } else {
        eq('blender', json_decode($reg['body'], true)['servers'][0]['server']['name']);
    }
    $imp = $b->write('POST', '/api/work/mcp/import', ['text' => '{"mcpServers":{"gh":{"url":"https://mcp.example/gh"}}}'], $csrf);
    eq(['gh'], array_column(json_decode($imp['body'], true)['servers'], 'name'));
    $chk = json_decode($b->write('POST', '/api/work/mcp/files/check', [], $csrf)['body'], true);
    if (h_real()) ok($chk['state'] === 'failed' && is_string($chk['detail']) && $chk['detail'] !== '', 'a package that does not exist fails, with a reason');
    else eq('ready', $chk['state']);
    eq(false, json_decode($b->write('PUT', '/api/work/mcp/files', ['enabled' => false], $csrf)['body'], true)['enabled']);
    eq(204, $b->request('DELETE', '/api/work/mcp/files', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(403, $b->request('POST', '/api/work/mcp/import', ['body' => '{}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
});

test('MCP sign-in: our own return address, the state bound to this session, used once', function () {
    if (!mock_only('MCP OAuth (needs a real OAuth MCP server)')) return;
    $b = x_user();
    $csrf = $b->csrf();
    $b->write('POST', '/api/work/mcp/import', ['text' => '{"mcpServers":{"gh":{"url":"https://mcp.example/gh"}}}'], $csrf);
    $r = $b->write('POST', '/api/work/mcp/gh/login', ['returnUrl' => 'https://evil.example/steal'], $csrf);
    eq(200, $r['status']);
    $url = json_decode($r['body'], true)['url'];
    $log = h_runner_log('work');
    $sent = end($log);
    eq(h()['url'] . '/mcp/callback', $sent['body']['returnUrl'], 'the browser cannot choose the return address');
    $back = (new Browser())->get($url)['location'];             // the provider sends the browser back
    $stranger = new Browser();
    $stranger->signIn();
    eq(400, $stranger->get($back)['status'], 'another session cannot finish it');
    // The stranger's attempt used it up: the owner starts again.
    $url = json_decode($b->write('POST', '/api/work/mcp/gh/login', [], $csrf)['body'], true)['url'];
    $back = (new Browser())->get($url)['location'];
    eq(401, (new Browser())->get($back)['status'], 'no session at all');
    $url = json_decode($b->write('POST', '/api/work/mcp/gh/login', [], $csrf)['body'], true)['url'];
    $back = (new Browser())->get($url)['location'];
    $done = $b->get($back);
    eq(200, $done['status'], $done['body']);
    contains('signed in for Work', $done['body']);
    eq(400, $b->get($back)['status'], 'used once');
    $fin = array_values(array_filter(h_runner_log('work'), fn($e) => $e['url'] === '/mcp/login/finish'));
    eq('https://auth.example', end($fin)['body']['iss'] ?? null, 'iss passed on');
    eq('ready', array_column(json_decode($b->get('/api/work/mcp')['body'], true)['servers'], 'state', 'name')['gh']);
    eq(400, $b->get('/mcp/callback?state=' . str_repeat('a', 32) . '&code=x')['status'], 'an invented state');
    eq(404, $b->write('POST', '/api/work/mcp/login/finish', ['state' => 'x', 'code' => 'y'], $csrf)['status'], 'finish is never reachable directly');
});

test('skills: write, read, enable, import from a link and from a zip, delete', function () {
    $b = x_user();
    $csrf = $b->csrf();
    $s = json_decode($b->write('PUT', '/api/studio/skills/notes', ['text' => "---\nname: notes\ndescription: Take notes\n---\nBody"], $csrf)['body'], true);
    eq('notes', $s['name']);
    contains('Body', json_decode($b->get('/api/studio/skills/notes')['body'], true)['text']);
    $f = $b->get('/api/studio/skills/notes/file?path=SKILL.md');
    eq(200, $f['status'], $f['body']);
    contains('Body', (string) json_decode($f['body'], true)['text']);
    eq(400, $b->get('/api/studio/skills/notes/file?path=..%2F..%2Fdata')['status'], 'no way out of the skill');
    eq(true, json_decode($b->write('PUT', '/api/studio/skills/notes', ['enabled' => true], $csrf)['body'], true)['enabled']);
    if (mock_only('importing a skill from a GitHub link (no network fixtures)')) {
        eq(200, $b->write('POST', '/api/studio/skills/import', ['url' => 'https://github.com/example/skills'], $csrf)['status']);
    }
    $zip = h()['dir'] . '/skill.zip';
    @unlink($zip);
    h_run(['bash', '-c', 'cd ' . escapeshellarg(h()['dir']) . ' && mkdir -p sk/zipped && printf -- "---\nname: zipped\n---\n" > sk/zipped/SKILL.md && cd sk && zip -qr ../skill.zip zipped']);
    $r = $b->request('POST', '/api/studio/skills/import', ['file' => $zip, 'headers' => ['Content-Type: application/zip', "X-CSRF-Token: $csrf"]]);
    eq(200, $r['status'], $r['body']);
    eq(403, $b->request('POST', '/api/studio/skills/import', ['file' => $zip, 'headers' => ['Content-Type: application/zip']])['status'], 'no CSRF');
    $r = $b->request('POST', '/api/studio/skills/import?replace=zipped&evil=1', ['file' => $zip, 'headers' => ['Content-Type: application/zip', "X-CSRF-Token: $csrf"]]);
    ok(in_array($r['status'], [200, 409], true), 'replace accepted: ' . $r['status']);
    if (mock_only('the URL the runner received')) {
        $imp = array_values(array_filter(h_runner_log('studio'), fn($e) => str_starts_with($e['url'], '/skills/import?')));
        eq('/skills/import?replace=zipped', end($imp)['url'], 'replace passed on, nothing else');
    }
    eq(400, $b->request('POST', '/api/studio/skills/import?replace=../x', ['file' => $zip, 'headers' => ['Content-Type: application/zip', "X-CSRF-Token: $csrf"]])['status']);
    eq(204, $b->request('DELETE', '/api/studio/skills/notes', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(404, $b->get('/api/studio/skills/..%2Fx')['status']);
});

test('chunked upload: pieces through nginx with the checks first, wrong offset gives the right one, finish, give up', function () {
    $b = x_user();
    $csrf = $b->csrf();
    $b->write('POST', '/api/personal/projects', ['name' => 'Chunks'], $csrf);
    $data = random_bytes(3 * 1048576 + 17);
    $file = h()['dir'] . '/chunks.bin';
    file_put_contents($file, $data);
    $start = $b->write('POST', '/api/personal/fs/upload/start', ['path' => 'projects/Chunks', 'name' => 'big.bin', 'size' => strlen($data)], $csrf);
    eq(200, $start['status'], $start['body']);
    $id = json_decode($start['body'], true)['id'];
    $put = fn(int $off, string $bytes, array $h = []) => $b->request('PUT', "/api/personal/fs/upload/$id?offset=$off", ['body' => $bytes, 'headers' => array_merge(
        ['Content-Type: application/octet-stream', "X-CSRF-Token: $csrf", 'Origin: ' . h()['url']], $h)]);
    eq(403, $b->request('PUT', "/api/personal/fs/upload/$id?offset=0", ['body' => 'x'])['status'], 'no CSRF');
    eq(403, $b->request('PUT', "/api/personal/fs/upload/$id?offset=0&path=..", ['body' => 'x', 'headers' => ["X-CSRF-Token: $csrf"]])['status'], 'extra query');
    eq(403, $b->request('PUT', "/api/personal/fs/upload/$id?offset=-1", ['body' => 'x', 'headers' => ["X-CSRF-Token: $csrf"]])['status'], 'bad offset');
    eq(401, (new Browser())->request('PUT', "/api/personal/fs/upload/$id?offset=0", ['body' => 'x'])['status'], 'no session');
    $piece = 1048576;
    for ($off = 0; $off < strlen($data); $off += $piece) eq(200, $put($off, substr($data, $off, $piece))['status'], "piece at $off");
    $again = $put(0, substr($data, 0, 10));
    eq(409, $again['status'], 'a repeated piece');
    $j = json_decode($again['body'], true);
    eq(strlen($data), $j['offset'] ?? $j['error']['offset'] ?? null, 'the answer says where to continue');
    $fin = $b->write('POST', "/api/personal/fs/upload/$id/finish", [], $csrf);
    eq(200, $fin['status'], $fin['body']);
    $back = $b->get('/api/personal/fs/file?path=' . rawurlencode(json_decode($fin['body'], true)['path']) . '&download=1');
    eq(hash('sha256', $data), hash('sha256', $back['body']));
    $id2 = json_decode($b->write('POST', '/api/personal/fs/upload/start', ['path' => 'projects/Chunks', 'name' => 'x.bin', 'size' => 5], $csrf)['body'], true)['id'];
    eq(204, $b->request('DELETE', "/api/personal/fs/upload/$id2", ['headers' => ["X-CSRF-Token: $csrf"]])['status'], 'give up (DELETE goes through PHP)');
    eq(403, $b->request('DELETE', "/api/personal/fs/upload/$id2", [])['status'], 'DELETE needs CSRF too');
});

test('renewal: prompt=none goes to the provider; when it must ask, an ordinary sign-in follows; the old session is replaced', function () {
    h_control([]);
    $b = new Browser();
    $b->signIn();
    $s = json_decode($b->get('/api/session')['body'], true);
    ok(is_int($s['expiresAt']) && $s['expiresAt'] > time() * 1000 && $s['expiresAt'] <= (time() + 3600) * 1000, 'expiresAt in milliseconds, within the hour');
    $before = (int) h_sql('SELECT COUNT(*) FROM sessions');
    $start = $b->get('/login?prompt=none&return=' . rawurlencode('/chat?c=work'));
    eq(302, $start['status'], 'renewing while signed in starts a round trip');
    contains('prompt=none', $start['location']);
    $cb = $b->get($b->get($start['location'])['location']);
    eq('/chat?c=work', $cb['location']);
    eq($before, (int) h_sql('SELECT COUNT(*) FROM sessions'), 'replaced, not added');
    eq(200, $b->get('/api/session')['status']);
    h_control(['no_silent' => true]);
    $start = $b->get('/login?prompt=none&return=' . rawurlencode('/files'));
    $cb = $b->get($b->get($start['location'])['location']);
    eq('/login?return=' . rawurlencode('/files'), $cb['location'], 'login_required leads to an ordinary sign-in');
    h_control([]);
    eq(200, $b->get('/signed-in')['status']);
});

test('program versions from the nightly update: signed in only, only the known fields', function () {
    eq(401, (new Browser())->get('/api/programs')['status']);
    $p = json_decode(x_user()->get('/api/programs')['body'], true)['programs'];
    eq(['claude', 'chatgpt', 'gemini'], array_column($p, 'provider'));
    eq('2.1.351', $p[0]['current']);
    eq(strtotime('2026-12-17T14:07:18Z') * 1000, $p[0]['checkedAt']);
    eq(null, $p[1]['current'], 'codex not in the file yet');
    eq('failed', $p[2]['result']);
    eq(['provider', 'program', 'current', 'previous', 'candidate', 'result', 'message', 'checkedAt'], array_keys($p[2]));
});

test('static files: nosniff, long caching only with a version, JavaScript types', function () {
    $b = new Browser();
    $plain = $b->get('/app/js/app.js');
    eq(200, $plain['status']);
    eq('text/javascript', explode(';', $plain['headers']['content-type'][0])[0]);
    eq('nosniff', $plain['headers']['x-content-type-options'][0]);
    eq('no-cache', $plain['headers']['cache-control'][0]);
    contains('immutable', $b->get('/app/js/app.js?v=abc123')['headers']['cache-control'][0]);
    contains('immutable', $b->get('/js/client.js?v=abc123')['headers']['cache-control'][0]);
    eq('text/css', explode(';', $b->get('/app/css/app.css')['headers']['content-type'][0])[0]);
    eq(404, $b->get('/app/nothing.js')['status']);
    // Every script and style the landing page names carries a version.
    $page = $b->get('/')['body'];
    preg_match_all('#(?:src|href)="(/(?:app|js)/[^"]+)"#', $page, $m);
    ok(count($m[1]) >= 1, 'the landing page loads design files');
    foreach ($m[1] as $u) contains('?v=', $u, 'versioned');
});
