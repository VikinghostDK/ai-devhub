<?php
declare(strict_types=1);

suite('files and projects');

function fs_user(): Browser
{
    static $b = null;
    if ($b && $b->get('/api/session')['status'] === 200) return $b;
    h_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

/** Streams a body to /fs/upload the way files.js does. */
function fs_upload(Browser $b, string $cat, string $folder, string $name, array $opt, array $extraHeaders = []): array
{
    return $b->request('POST', "/api/$cat/fs/upload?path=" . rawurlencode($folder), $opt + ['headers' => array_merge([
        'Content-Type: application/octet-stream', 'X-Filename: ' . rawurlencode($name), 'X-CSRF-Token: ' . $b->csrf(),
        'Origin: ' . h()['url'], 'Sec-Fetch-Site: same-origin'], $extraHeaders)]);
}

function fs_log_since(string $cat, int $from): array
{
    return array_slice(h_runner_log($cat), $from);
}

test('projects: create and list, and a conversation in a project with bypass off by default', function () {
    $b = fs_user();
    ok(in_array($b->write('POST', '/api/personal/projects', ['name' => 'Garden'])['status'], [200, 201], true), 'project created');
    ok(in_array('Garden', array_column(json_decode($b->get('/api/personal/projects')['body'], true)['projects'], 'name'), true), 'listed');
    $c = json_decode($b->write('POST', '/api/personal/conversations', ['project' => 'Garden'])['body'], true);
    eq('Garden', $c['project']);
    eq(false, $c['bypass']);
    $p = json_decode($b->write('PATCH', "/api/personal/conversations/{$c['id']}", ['bypass' => true, 'confirm' => ['bypass' => true, 'servers' => []]])['body'], true);
    eq(true, $p['bypass']);
});

test('list, text read and write with the version check, search, folder, rename, copy, move, trash, restore', function () {
    $b = fs_user();
    $b->write('POST', '/api/work/projects', ['name' => 'P']);
    eq(200, fs_upload($b, 'work', 'projects/P', 'notes.txt', ['body' => "hello\n"])['status']);
    $list = json_decode($b->get('/api/work/fs?path=projects%2FP')['body'], true);
    eq(['notes.txt'], array_column($list['entries'], 'name'));
    $t = json_decode($b->get('/api/work/fs/text?path=projects%2FP%2Fnotes.txt')['body'], true);
    eq("hello\n", $t['text']);
    $csrf = $b->csrf();
    $saved = $b->write('PUT', '/api/work/fs/text?path=projects%2FP%2Fnotes.txt', ['text' => 'v2', 'version' => $t['version']], $csrf);
    eq(200, $saved['status']);
    eq(409, $b->write('PUT', '/api/work/fs/text?path=projects%2FP%2Fnotes.txt', ['text' => 'v3', 'version' => $t['version']], $csrf)['status'], 'stale version');
    eq(['notes.txt'], array_column(json_decode($b->get('/api/work/fs/search?q=note&path=projects')['body'], true)['entries'], 'name'));
    eq(200, $b->write('POST', '/api/work/fs/folder', ['path' => 'projects/P/sub'], $csrf)['status']);
    eq(200, $b->write('POST', '/api/work/fs/move', ['path' => 'projects/P/notes.txt', 'name' => 'n.txt'], $csrf)['status']);
    eq(200, $b->write('POST', '/api/work/fs/copy', ['paths' => ['projects/P/n.txt'], 'to' => 'projects/P/sub'], $csrf)['status']);
    eq(200, $b->write('POST', '/api/work/fs/trash', ['paths' => ['projects/P/n.txt']], $csrf)['status']);
    $trash = json_decode($b->get('/api/work/fs/trash')['body'], true)['entries'];
    eq('n.txt', $trash[0]['name']);
    ok(in_array($trash[0]['from'], ['projects/P/n.txt', 'projects/P'], true), 'from: ' . $trash[0]['from']);
    eq(200, $b->write('POST', '/api/work/fs/restore', ['ids' => [$trash[0]['id']]], $csrf)['status']);
    eq(['n.txt', 'sub'], (function ($e) { sort($e); return $e; })(array_column(json_decode($b->get('/api/work/fs?path=projects%2FP')['body'], true)['entries'], 'name')));
    eq(204, $b->request('DELETE', '/api/work/fs/trash', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
});

test('path attacks are refused before the runner: .., %2e%2e, absolute, NUL, line break', function () {
    $b = fs_user();
    $from = count(h_runner_log('personal'));
    foreach (['..', '%2e%2e', 'projects%2F..%2F..%2Fetc', '%2Fetc%2Fpasswd', 'projects%00', 'projects%2F%2e%2e', 'projects%0Ax', 'projects%5C..%5Cx'] as $p) {
        foreach (['fs', 'fs/text', 'fs/search'] as $r) {
            $res = $b->get("/api/personal/$r?path=$p&q=a");
            eq(400, $res['status'], "$r ?path=$p");
        }
        eq(400, $b->get("/api/personal/fs/file?path=$p")['status'], "file ?path=$p");
    }
    eq(400, $b->write('PUT', '/api/personal/fs/text?path=..', ['text' => 'x', 'version' => '1'])['status']);
    eq([], array_filter(fs_log_since('personal', $from), fn($e) => str_starts_with($e['url'], '/fs')), 'runner untouched');
});

test('a double-encoded slash reaches the runner as a literal name, never as a slash', function () {
    $b = fs_user();
    if (!h_real()) {
    $from = count(h_runner_log('personal'));
    $b->get('/api/personal/fs?path=projects%2Fa%252F..%252F..%252Fetc');
    $log = fs_log_since('personal', $from);
    $e = end($log);
    eq('/fs?path=projects%2Fa%252F..%252F..%252Fetc', $e['url']);
    } else {
        // The real runner sees the literal name "a%2F..%2F..%2Fetc", which does not exist.
        eq(404, $b->get('/api/personal/fs?path=projects%2Fa%252F..%252F..%252Fetc')['status']);
    }
});

test('path attacks in uploads are refused before the body is read', function () {
    $b = fs_user();
    $from = count(h_runner_log('studio'));
    $b->write('POST', '/api/studio/projects', ['name' => 'Up']);
    $cases = [
        ['..', 'a.txt'], ['projects/../..', 'a.txt'], ['', 'a.txt'], ['projects/Up', '../x.txt'], ['projects/Up', '/etc/x'],
        ['projects/Up', "a\0b"], ['projects/Up', "line\nbreak.txt"],
    ];
    foreach ($cases as [$folder, $name]) eq(403, fs_upload($b, 'studio', $folder, $name, ['body' => 'x'])['status'], json_encode([$folder, $name]));
    eq(403, $b->request('POST', '/api/studio/fs/upload?path=projects%2FUp', ['body' => 'x', 'headers' => ['X-Filename: a%252F..%252Fx', 'X-CSRF-Token: ' . $b->csrf()]])['status'], 'double encoding');
    eq(403, $b->request('POST', '/api/studio/fs/upload?path=projects%2FUp&path=..', ['body' => 'x', 'headers' => ['X-Filename: a', 'X-CSRF-Token: ' . $b->csrf()]])['status'], 'two paths');
    eq(403, $b->request('POST', '/api/studio/fs/upload?path=%2e%2e', ['body' => 'x', 'headers' => ['X-Filename: a', 'X-CSRF-Token: ' . $b->csrf()]])['status'], '%2e%2e');
    eq([], array_filter(fs_log_since('studio', $from), fn($e) => str_starts_with($e['url'], '/fs/upload')), 'runner untouched');
});

test('uploads need a session and the CSRF token, and are refused before the body is accepted', function () {
    $b = fs_user();
    $from = count(h_runner_log('personal'));
    $file = h()['dir'] . '/body.bin';
    file_put_contents($file, str_repeat('z', 20 * 1048576));
    $t = microtime(true);
    $r = $b->request('POST', '/api/personal/fs/upload?path=projects', ['file' => $file, 'headers' => ['X-Filename: a.bin', 'Expect: 100-continue']]);
    eq(403, $r['status'], 'no CSRF');
    ok(microtime(true) - $t < 2, 'refused without waiting for 20 MB');
    eq(401, (new Browser())->request('POST', '/api/personal/fs/upload?path=projects', ['file' => $file, 'headers' => ['X-Filename: a.bin', 'Expect: 100-continue']])['status'], 'no session');
    eq(403, $b->request('POST', '/api/personal/fs/upload?path=projects', ['body' => 'x', 'headers' => ['X-Filename: a.bin', 'X-CSRF-Token: ' . $b->csrf(), 'Origin: https://evil.example']])['status'], 'other origin');
    eq(403, $b->request('PUT', '/api/personal/fs/upload?path=projects', ['body' => 'x', 'headers' => ['X-Filename: a.bin', 'X-CSRF-Token: ' . $b->csrf()]])['status'], 'not POST');
    eq([], array_filter(fs_log_since('personal', $from), fn($e) => str_starts_with($e['url'], '/fs/upload')), 'runner untouched');
    unlink($file);
});

test('a 120 MB upload streams straight to the runner (PHP never sees it), folders included, never overwriting', function () {
    $b = fs_user();
    $b->write('POST', '/api/personal/projects', ['name' => 'Big']);
    $file = h()['dir'] . '/big120.bin';
    $fh = fopen($file, 'wb');
    $block = random_bytes(1048576);
    for ($i = 0; $i < 120; $i++) fwrite($fh, $block);
    fclose($fh);
    $from = count(h_runner_log('personal'));
    $r = fs_upload($b, 'personal', 'projects/Big', 'dir/sub/big.bin', ['file' => $file, 'timeout' => 300]);
    eq(200, $r['status'], $r['body']);
    eq('projects/Big/dir/sub/big.bin', json_decode($r['body'], true)['path']);
    if (h_real()) {
        $back = $b->get('/api/personal/fs/file?path=' . rawurlencode('projects/Big/dir/sub/big.bin') . '&download=1', ['timeout' => 300]);
        eq(hash_file('sha256', $file), hash('sha256', $back['body']), 'read back intact');
    } else {
        $up = array_values(array_filter(fs_log_since('personal', $from), fn($e) => str_starts_with($e['url'], '/fs/upload')))[0];
        eq(hash_file('sha256', $file), $up['sha256']);
        eq(120 * 1048576, $up['bodyBytes']);
    }
    ok(!str_contains(h_php_log(), "memory"), "no memory errors in PHP");
    $again = fs_upload($b, 'personal', 'projects/Big', 'dir/sub/big.bin', ['body' => 'x']);
    eq('big (2).bin', json_decode($again['body'], true)['name'], 'never overwrites');
    unlink($file);
});

test('downloads: Range requests and zips stream through nginx after the PHP check', function () {
    $b = fs_user();
    $b->write('POST', '/api/work/projects', ['name' => 'R']);
    fs_upload($b, 'work', 'projects/R', 'abc.txt', ['body' => '0123456789abcdef']);
    $r = $b->get('/api/work/fs/file?path=projects%2FR%2Fabc.txt', ['headers' => ['Range: bytes=4-7']]);
    eq(206, $r['status']);
    eq('4567', $r['body']);
    eq('bytes 4-7/16', $r['headers']['content-range'][0]);
    $full = $b->get('/api/work/fs/file?path=projects%2FR%2Fabc.txt&download=1');
    eq('0123456789abcdef', $full['body']);
    ok(str_starts_with($full['headers']['content-disposition'][0], 'attachment'), 'download=1 downloads');
    $zip = $b->get('/api/work/fs/zip?path=projects%2FR');
    eq(200, $zip['status']);
    eq("PK\x03\x04", substr($zip['body'], 0, 4));
    eq(401, (new Browser())->get('/api/work/fs/file?path=projects%2FR%2Fabc.txt')['status'], 'no session, no file');
    eq(401, (new Browser())->get('/api/work/fs/zip?path=projects%2FR')['status']);
});

test('an HTML or SVG file opened for preview never runs: attachment, sandbox CSP, nosniff', function () {
    $b = fs_user();
    $b->write('POST', '/api/work/projects', ['name' => 'X']);
    fs_upload($b, 'work', 'projects/X', 'evil.html', ['body' => '<script>parent.document.title="pwned"</script>']);
    fs_upload($b, 'work', 'projects/X', 'evil.svg', ['body' => '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>']);
    fs_upload($b, 'work', 'projects/X', 'ok.png', ['body' => h_png()]);
    fs_upload($b, 'work', 'projects/X', 'doc.pdf', ['body' => '%PDF-1.4']);
    foreach (['evil.html', 'evil.svg'] as $f) {
        $r = $b->get('/api/work/fs/file?path=' . rawurlencode("projects/X/$f") . '&download=0');
        eq(200, $r['status']);
        ok(str_starts_with($r['headers']['content-disposition'][0], 'attachment'), "$f is an attachment: " . $r['headers']['content-disposition'][0]);
        contains('sandbox', $r['headers']['content-security-policy'][0]);
        eq('nosniff', $r['headers']['x-content-type-options'][0]);
        eq(1, count($r['headers']['content-disposition']), 'one disposition only');
    }
    $png = $b->get('/api/work/fs/file?path=projects%2FX%2Fok.png');
    ok(str_starts_with($png['headers']['content-disposition'][0], 'inline'), 'png inline');
    contains('sandbox', $png['headers']['content-security-policy'][0]);
    $pdf = $b->get('/api/work/fs/file?path=projects%2FX%2Fdoc.pdf');
    ok(str_starts_with($pdf['headers']['content-disposition'][0], 'inline'), 'pdf inline for the preview');
    // The text preview of an HTML file comes back as JSON text, never as a page.
    $t = $b->get('/api/work/fs/text?path=projects%2FX%2Fevil.html');
    eq('application/json; charset=utf-8', $t['headers']['content-type'][0]);
});

test('the internal runner location cannot be requested from outside, for any category', function () {
    $b = fs_user();
    $from = count(h_runner_log('work'));
    foreach (['/_runner/work/fs/file?path=projects%2FR%2Fabc.txt', '/_runner/personal/fs/zip?path=projects', '/_runner/archive/fs/file', '/_runner/work/state'] as $p) {
        eq(404, $b->get($p)['status'], $p);
        eq(404, (new Browser())->get($p)['status'], "$p without a session");
    }
    eq([], fs_log_since('work', $from), 'runner untouched');
});

test('a forged X-Accel-Redirect from the client is ignored', function () {
    $r = fs_user()->get('/api/work/state', ['headers' => ['X-Accel-Redirect: /_runner/personal/fs/file?path=projects']]);
    eq(200, $r['status']);
    eq('work', json_decode($r['body'], true)['category']);
});

suite('servers');

test('servers: add, check, confirm, connect to a conversation; names outside the contract never reach the runner', function () {
    $b = fs_user();
    $csrf = $b->csrf();
    $sv = json_decode($b->write('POST', '/api/personal/servers', ['name' => 'web', 'host' => '10.20.30.20', 'user' => 'deploy'], $csrf)['body'], true);
    eq('new', $sv['state']);
    contains('ssh-ed25519', $sv['publicKey']);
    if (mock_only('host key confirmation (no SSH server at the test address)')) {
        eq('unconfirmed', json_decode($b->write('POST', '/api/personal/servers/web/check', [], $csrf)['body'], true)['state']);
        eq('ready', json_decode($b->write('POST', '/api/personal/servers/web/check', ['fingerprint' => 'SHA256:mockhostkey'], $csrf)['body'], true)['state']);
        $c = json_decode($b->write('POST', '/api/personal/conversations', [], $csrf)['body'], true);
        eq(['web'], json_decode($b->write('PATCH', "/api/personal/conversations/{$c['id']}", ['servers' => ['web']], $csrf)['body'], true)['servers']);
    }
    $from = count(h_runner_log('personal'));
    foreach (['Web', 'a;b', 'a%20-oProxyCommand=x', '..', 'web%2F..'] as $bad) {
        ok(in_array($b->write('POST', "/api/personal/servers/$bad/check", [], $csrf)['status'], [400, 404], true), $bad);
    }
    eq([], fs_log_since('personal', $from), 'runner untouched');
    eq(204, $b->request('DELETE', '/api/personal/servers/web', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
});

suite('team mode');

test('roles and saved teams pass through with session, CSRF and tab checks; odd ids never reach the runner', function () {
    $b = fs_user();
    $csrf = $b->csrf();
    eq(401, (new Browser())->get('/api/personal/roles')['status'], 'signed out');
    eq('lead', json_decode($b->get('/api/personal/roles')['body'], true)['roles'][0]['id']);
    $from = count(h_runner_log('personal'));
    eq(403, $b->request('POST', '/api/personal/roles', ['body' => '{"title":"Tester"}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    eq(403, $b->request('POST', '/api/personal/teams', ['body' => '{"name":"x"}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    eq([], fs_log_since('personal', $from), 'nothing reached the runner without CSRF');
    $r = $b->write('POST', '/api/personal/roles', ['title' => 'Tester', 'brief' => 'Tries things.', 'writes' => false], $csrf);
    eq(201, $r['status']);
    $role = json_decode($r['body'], true)['role'];
    eq('Tries things better.', json_decode($b->write('PATCH', "/api/personal/roles/{$role['id']}", ['brief' => 'Tries things better.'], $csrf)['body'], true)['role']['brief']);
    $members = [['role' => 'lead', 'provider' => 'claude', 'model' => 'm', 'effort' => null], ['role' => $role['id'], 'provider' => 'gemini', 'model' => 'g', 'effort' => 'high']];
    $t = $b->write('POST', '/api/personal/teams', ['name' => 'Crew', 'members' => $members], $csrf);
    eq(201, $t['status']);
    $team = json_decode($t['body'], true)['team'];
    eq($members, last_runner_body('personal', 'POST', '/teams')['body']['members'], 'members reach the runner as sent');
    eq('Crew 2', json_decode($b->write('PATCH', "/api/personal/teams/{$team['id']}", ['name' => 'Crew 2'], $csrf)['body'], true)['team']['name']);
    eq(['Crew 2'], array_column(json_decode($b->get('/api/personal/teams')['body'], true)['teams'], 'name'));
    $c = $b->write('POST', '/api/personal/conversations', ['mode' => 'team', 'team' => $team['id']], $csrf);
    eq(201, $c['status'], 'a team conversation starts through the usual route');
    eq($team['id'], last_runner_body('personal', 'POST', '/conversations')['body']['team']);
    eq(405, $b->write('PUT', "/api/personal/teams/{$team['id']}", [], $csrf)['status'], 'only the contract\'s methods');
    eq(405, $b->get("/api/personal/roles/{$role['id']}")['status']);
    $from = count(h_runner_log('personal'));
    foreach (['..', 'a%2F..', 'a.b', 'a;b', str_repeat('a', 65), 'x%00'] as $bad) {
        ok(in_array($b->write('PATCH', "/api/personal/roles/$bad", ['brief' => 'x'], $csrf)['status'], [400, 404], true), "role $bad");
        ok(in_array($b->write('DELETE', "/api/personal/teams/$bad", [], $csrf)['status'], [400, 404], true), "team $bad");
    }
    eq([], fs_log_since('personal', $from), 'odd ids never reached the runner');
    eq(404, $b->get('/api/nosuchtab/roles')['status'], 'a tab not in the registry');
    eq(204, $b->request('DELETE', "/api/personal/teams/{$team['id']}", ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(204, $b->request('DELETE', "/api/personal/roles/{$role['id']}", ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(409, $b->request('DELETE', '/api/personal/roles/lead', ['headers' => ["X-CSRF-Token: $csrf"]])['status'], 'the runner\'s answer comes back as it is');
});

suite('bypass guard and project names');

function last_runner_body(string $cat, string $method, string $prefix): ?array
{
    $hits = array_values(array_filter(h_runner_log($cat), fn($e) => $e['method'] === $method && str_starts_with($e['url'], $prefix)));
    return $hits ? end($hits) : null;
}

test('bypass: the yes travels to the runner untouched; the site no longer judges it (the runner does)', function () {
    $b = fs_user();
    $csrf = $b->csrf();
    $c = json_decode($b->write('POST', '/api/personal/conversations', [], $csrf)['body'], true);
    eq(200, $b->write('PATCH', "/api/personal/conversations/{$c['id']}", ['bypass' => true], $csrf)['status'], 'no servers: the runner asks nothing more');
    eq(200, $b->write('PATCH', "/api/personal/conversations/{$c['id']}", ['bypass' => false], $csrf)['status']);
    $r = $b->write('PATCH', "/api/personal/conversations/{$c['id']}", ['bypass' => true, 'confirm' => ['bypass' => true, 'servers' => []]], $csrf);
    eq(200, $r['status']);
    if (mock_only('the body the runner received')) {
        $sent = last_runner_body('personal', 'PATCH', "/conversations/{$c['id']}");
        eq(['bypass' => true, 'servers' => []], $sent['body']['confirm'] ?? null, 'confirm passed on as it was');
    }
});

test('servers with bypass: the 428 from the runner and its list of accounts reach the browser', function () {
    $b = fs_user();
    $csrf = $b->csrf();
    $b->write('POST', '/api/work/servers', ['name' => 'hop', 'host' => '10.20.30.41', 'user' => 'u'], $csrf);
    $b->write('POST', '/api/work/servers', ['name' => 's1', 'host' => '10.20.30.40', 'user' => 'u', 'jump' => 'hop'], $csrf);
    $id = json_decode($b->write('POST', '/api/work/conversations', [], $csrf)['body'], true)['id'];
    if (h_real()) { $GLOBALS['aiws_skips'][] = 'real runner: servers with bypass (servers are not ready without an SSH server)'; return; }
    eq(200, $b->write('PATCH', "/api/work/conversations/$id", ['servers' => ['s1']], $csrf)['status'], 'no bypass: no yes needed');
    $r = $b->write('PATCH', "/api/work/conversations/$id", ['bypass' => true, 'confirm' => ['bypass' => true, 'servers' => ['s1']]], $csrf);
    eq(428, $r['status'], 'the yes left out the jump account');
    eq(['hop', 's1'], json_decode($r['body'], true)['servers']);
    eq(200, $b->write('PATCH', "/api/work/conversations/$id", ['bypass' => true, 'confirm' => ['bypass' => true, 'servers' => ['s1', 'hop']]], $csrf)['status']);
});

test('project rename and delete: one encoded name, nothing else', function () {
    $b = fs_user();
    if (h_real() && $b->write('PATCH', '/api/studio/projects/none', ['name' => 'x'])['status'] === 404
        && str_contains($b->write('PATCH', '/api/studio/projects/none', ['name' => 'x'])['body'], 'No such route')) {
        $GLOBALS['aiws_skips'][] = 'real runner: PATCH/DELETE /projects/:name are not in runner/src/api.ts yet';
        return;
    }
    $csrf = $b->csrf();
    $b->write('POST', '/api/studio/projects', ['name' => 'Old one'], $csrf);
    eq(200, $b->write('PATCH', '/api/studio/projects/Old%20one', ['name' => 'New one'], $csrf)['status']);
    eq(204, $b->request('DELETE', '/api/studio/projects/New%20one', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    ok(!in_array('New one', array_column(json_decode($b->get('/api/studio/projects')['body'], true)['projects'], 'name'), true), 'gone');
    if (mock_only('the URL the runner received')) eq('/projects/New%20one', last_runner_body('studio', 'DELETE', '/projects/')['url']);
    $n = count(h_runner_log('studio'));
    foreach (['..', '%2e%2e', 'a%2Fb', 'a%252Fb', '%00', 'a%0Ab'] as $bad) {
        ok(in_array($b->write('PATCH', "/api/studio/projects/$bad", ['name' => 'x'], $csrf)['status'], [400, 404], true), $bad);
    }
    eq([], fs_log_since('studio', $n), 'runner untouched');
});

test('project memory passes through with session, CSRF and tab checks; a stale write comes back as 409', function () {
    $b = fs_user();
    $csrf = $b->csrf();
    $url = '/api/personal/projects/Shared%20notes/memory';
    $b->write('POST', '/api/personal/projects', ['name' => 'Shared notes'], $csrf);
    $first = json_decode($b->get($url)['body'], true);
    eq([], $first['entries'], 'a new project is empty');
    $entries = [['id' => '6f1c1a52-3c55-4a5e-9a37-0d1f5d3f8a01', 'kind' => 'decision', 'text' => 'Blåbær æøå', 'enabled' => true]];
    $body = ['revision' => $first['revision'], 'entries' => $entries];

    $n = count(h_runner_log('personal'));
    eq(401, (new Browser())->get($url)['status'], 'signed out');
    eq(403, $b->request('PUT', $url, ['body' => json_encode($body), 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    eq(404, $b->get('/api/nosuchtab/projects/Shared%20notes/memory')['status'], 'a tab not in the registry');
    eq(405, $b->write('POST', $url, $body, $csrf)['status']);
    foreach (['%2e%2e', 'a%2Fb', 'a%252Fb', '%00'] as $bad) {
        ok(in_array($b->write('PUT', "/api/personal/projects/$bad/memory", $body, $csrf)['status'], [400, 404], true), $bad);
    }
    eq([], fs_log_since('personal', $n), 'runner untouched');

    $r = $b->write('PUT', $url, $body, $csrf);
    eq(200, $r['status'], $r['body']);
    $saved = json_decode($r['body'], true);
    eq($entries, $saved['entries']);
    ok($saved['revision'] !== $first['revision'], 'a new revision');
    eq($saved, json_decode($b->get($url)['body'], true));
    $stale = $b->write('PUT', $url, $body, $csrf);
    eq(409, $stale['status']);
    eq('stale_memory', json_decode($stale['body'], true)['error']['code']);
    // Another tab has its own runner: the same project name there is another project.
    $b->write('POST', '/api/work/projects', ['name' => 'Shared notes'], $csrf);
    eq([], json_decode($b->get('/api/work/projects/Shared%20notes/memory')['body'], true)['entries'], 'not shared between tabs');
});

test('git and GitHub pass through with session, CSRF and tab checks; the token is never in a log of the site', function () {
    if (!mock_only('a scripted repository')) return;
    $b = fs_user();
    $csrf = $b->csrf();
    $b->write('POST', '/api/personal/projects', ['name' => 'My repo'], $csrf);
    $git = '/api/personal/projects/My%20repo/git';
    $json = fn(array $r) => json_decode($r['body'], true);

    // Refused by the site: the runner hears nothing.
    $n = count(h_runner_log('personal'));
    foreach ([$git, "$git/diff?path=a", '/api/personal/github'] as $u) eq(401, (new Browser())->get($u)['status'], $u);
    foreach (["$git/push", "$git/commit", '/api/personal/github/clone'] as $u) eq(403, $b->request('POST', $u, ['body' => '{}', 'headers' => ['Content-Type: application/json']])['status'], "$u without CSRF");
    eq(403, $b->request('PUT', '/api/personal/github', ['body' => '{"token":"x"}', 'headers' => ['Content-Type: application/json']])['status']);
    eq(404, $b->get('/api/nosuchtab/github')['status']);
    eq(400, $b->get("$git/diff?path=" . rawurlencode('../secret'))['status']);
    eq(404, $b->write('POST', "$git/reset", [], $csrf)['status']);
    eq([], fs_log_since('personal', $n), 'runner untouched');

    $token = 'github_pat_' . 'SITE0123456789';
    eq([400, 'bad_token'], [($r = $b->write('PUT', '/api/personal/github', ['token' => 'wrong'], $csrf))['status'], $json($r)['error']['code']]);
    eq(409, $b->write('POST', "$git/push", ['remote' => 'octo/app', 'branch' => 'main', 'sha' => str_repeat('a', 40)], $csrf)['status'], 'not connected');
    $r = $b->write('PUT', '/api/personal/github', ['token' => $token], $csrf);
    eq([200, true, 'octo'], [$r['status'], $json($r)['connected'], $json($r)['login']]);
    ok(!str_contains($r['body'], $token), 'not in the reply');
    ok(!str_contains(h_php_log(), $token), 'not in a log');
    eq(false, $json($b->get('/api/work/github'))['connected'], 'another tab has its own');

    $s = $json($b->get($git));
    eq(['main', 'octo/app', 'src/a b.txt'], [$s['branch'], $s['remote'], $s['files'][0]['path']]);
    $d = $json($b->get("$git/diff?path=" . rawurlencode('src/a b.txt') . '&evil=1'));
    eq(["one\n", "two\n"], [$d['before'], $d['after']]);
    $log = h_runner_log('personal');
    eq('/projects/My%20repo/git/diff?path=src%2Fa+b.txt', end($log)['url'], 'only path reaches the runner');
    eq(409, $b->write('POST', "$git/commit", ['message' => 'm', 'paths' => ['src/a b.txt'], 'stamp' => 'old'], $csrf)['status'], 'stale passes through');
    $s = $json($b->write('POST', "$git/commit", ['message' => 'Blåbær', 'paths' => ['src/a b.txt'], 'stamp' => $s['stamp']], $csrf));
    eq(['Blåbær', 1, 1], [$s['head']['subject'], $s['ahead'], count($s['files'])]);
    $r = $b->write('POST', "$git/push", ['remote' => 'octo/app', 'branch' => 'main', 'sha' => $s['head']['sha']], $csrf);
    eq([202, 'push', 'running'], [$r['status'], $json($r)['kind'], $json($r)['state']]);
    $job = $json($r)['id'];
    $b->get("/api/personal/github/jobs/$job");
    eq('done', $json($b->get("/api/personal/github/jobs/$job"))['state']);
    eq(0, $json($b->get($git))['ahead']);
    $b->write('POST', "$git/branch", ['name' => 'topic', 'create' => true], $csrf);
    $r = $b->write('POST', "$git/pull-request", ['remote' => 'octo/app', 'head' => 'topic', 'base' => 'main', 'title' => 'T', 'body' => '', 'draft' => false], $csrf);
    eq([201, 7], [$r['status'], $json($r)['number']]);
    $r = $b->write('POST', '/api/personal/github/clone', ['repo' => 'octo/app', 'project' => 'Copy'], $csrf);
    eq(202, $r['status']);
    eq(204, $b->write('DELETE', '/api/personal/github', [], $csrf)['status']);
    eq(false, $json($b->get('/api/personal/github'))['connected']);
});
