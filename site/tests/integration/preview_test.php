<?php
declare(strict_types=1);

suite('page previews');

/** Where a tab's files really are in the test, for the mock runner and for the real one. */
function pv_dir(string $cat, string $rel): string
{
    [$area, $rest] = explode('/', $rel, 2);
    return h_real() ? h()['dir'] . "/home/$cat/" . ($area === 'projects' ? 'projects' : 'work') . "/$rest" : h()['dir'] . "/fs/$cat/$rel";
}

/** Writes files as the tab's own user would: [path => text, or ['link' => target]]. */
function pv_files(string $cat, string $folder, array $files): void
{
    $root = pv_dir($cat, $folder);
    @mkdir($root, 0755, true);
    foreach ($files as $name => $what) {
        @mkdir(dirname("$root/$name"), 0755, true);
        if (is_array($what)) symlink($what['link'], "$root/$name"); else file_put_contents("$root/$name", $what);
    }
    if (h_real()) h_run(['chown', '-R', '-h', '--reference=' . h()['dir'] . "/home/$cat", $root]);
}

/** A project with a page and the traps around it; made once. */
function pv_site(): void
{
    static $done = false;
    if ($done) return;
    $done = true;
    pv_files('work', 'projects/Neighbour', ['index.html' => 'NEIGHBOUR']);
    pv_files('work', 'projects/Web site', ['outside.txt' => 'PROJECT-FILE', 'dist/index.html' => '<h1>Hello</h1>', 'dist/app.js' => 'export const a = 1;',
        'dist/data.json' => '{"a":1}', 'dist/ten.txt' => '0123456789', 'dist/sub dir/index.html' => 'SUB', 'dist/empty/x.txt' => 'x', 'dist/.env' => 'HIDDEN-SECRET',
        'dist/.git/config' => 'HIDDEN-SECRET', 'dist/server.key' => 'HIDDEN-SECRET', 'dist/secrets/a.txt' => 'HIDDEN-SECRET', 'dist/odd.html.bin' => '<script>1</script>',
        'dist/noext' => '<script>1</script>', 'dist/æ ø.txt' => 'danish',
        'dist/out.txt' => ['link' => '../outside.txt'], 'dist/passwd.txt' => ['link' => '/etc/passwd'], 'dist/up' => ['link' => '..'], 'dist/next' => ['link' => '../../Neighbour'],
        'dist/env.txt' => ['link' => '.env'], 'dist/ok.txt' => ['link' => 'ten.txt'], 'linked' => ['link' => 'dist']]);
}

function pv_user(): Browser
{
    static $b = null;
    pv_site();
    if (!$b || $b->get('/api/session')['status'] !== 200) { h_config([]); h_control([]); $b = new Browser(); $b->signIn(); }
    return $b;
}

function pv_start(Browser $b, string $path = 'projects/Web site/dist', bool $internet = false, string $cat = 'work'): string
{
    $r = $b->write('POST', "/api/$cat/preview", ['path' => $path, 'internet' => $internet]);
    eq(200, $r['status'], $r['body']);
    $a = json_decode($r['body'], true);
    eq(['url', 'expiresAt'], array_keys($a));
    ok(preg_match('#^/preview/[A-Za-z0-9_-]{43}/$#D', $a['url']) === 1, $a['url']);
    ok(abs($a['expiresAt'] / 1000 - time() - 7200) < 5, 'two hours');
    return $a['url'];
}

/** A request with no cookie, as a preview's own requests are. */
function pv_get(string $url, array $headers = [], string $method = 'GET', array $opt = []): array
{
    return (new Browser())->request($method, $url, $opt + ['headers' => $headers, 'timeout' => 15]);
}

/** One request as raw bytes, for what a client library will not send. */
function pv_raw(string $request): string
{
    $s = fsockopen('127.0.0.1', h()['port'], $n, $e, 5);
    fwrite($s, $request);
    stream_set_timeout($s, 5);
    $out = (string) stream_get_contents($s);
    fclose($s);
    return $out;
}

const PV_DEAD_CSP = "default-src 'none'; sandbox; frame-ancestors 'self'";

function pv_csp(string $url, bool $internet = false): string
{
    $s = h()['url'];
    $n = $internet ? ' https:' : '';
    return "sandbox allow-scripts allow-forms allow-modals allow-pointer-lock; default-src $s$url data: blob:$n; script-src $s$url 'unsafe-inline' 'unsafe-eval' blob: data:$n; "
        . "style-src $s$url 'unsafe-inline' data:$n; connect-src $s$url data: blob:$n" . ($internet ? ' wss:' : '') . "; form-action 'none'; base-uri $s$url; frame-ancestors $s";
}

/** Every header a preview's answer has, once, whatever the answer is; and none it must not have. */
function pv_headers(array $r, string $csp, string $what): void
{
    $want = ['content-security-policy' => $csp, 'access-control-allow-origin' => '*', 'cross-origin-resource-policy' => 'cross-origin', 'x-content-type-options' => 'nosniff',
        'referrer-policy' => 'no-referrer', 'cache-control' => 'no-store', 'x-robots-tag' => 'noindex, nofollow', 'x-dns-prefetch-control' => 'off'];
    foreach ($want as $k => $v) eq([$v], $r['headers'][$k] ?? null, "$what: $k");
    eq(1, count($r['headers']['permissions-policy'] ?? []), "$what: permissions-policy");
    ok(!preg_match('/=\((?!\))|=\*/', $r['headers']['permissions-policy'][0]), "$what: every power off");
    foreach (['set-cookie', 'access-control-allow-credentials', 'x-frame-options', 'refresh', 'clear-site-data', 'x-aiws-preview-csp', 'x-accel-redirect', 'x-powered-by', 'service-worker-allowed'] as $k) {
        ok(!isset($r['headers'][$k]), "$what: no $k");
    }
}

test('a page, its files, a folder, a link inside; types by name; nothing about it depends on a cookie', function () {
    $b = pv_user();
    $u = pv_start($b);
    $want = ['' => ['<h1>Hello</h1>', 'text/html; charset=utf-8'], 'index.html' => ['<h1>Hello</h1>', 'text/html; charset=utf-8'], 'app.js' => ['export const a = 1;', 'text/javascript; charset=utf-8'],
        'data.json?v=1' => ['{"a":1}', 'application/json'], 'sub%20dir/' => ['SUB', 'text/html; charset=utf-8'], 'ok.txt' => ['0123456789', 'text/plain; charset=utf-8'], '%C3%A6%20%C3%B8.txt' => ['danish', 'text/plain; charset=utf-8'],
        'odd.html.bin' => ['<script>1</script>', 'application/octet-stream'], 'noext' => ['<script>1</script>', 'application/octet-stream']];
    foreach ($want as $path => [$body, $type]) {
        $r = pv_get($u . $path);
        eq(200, $r['status'], $path);
        eq($body, $r['body'], $path);
        if (h_real()) eq([$type], $r['headers']['content-type'], $path); else ok(str_starts_with($type, explode(';', $r['headers']['content-type'][0])[0]), $path);
        pv_headers($r, pv_csp($u), $path);
    }
    $r = pv_get($u . 'sub%20dir');
    eq(302, $r['status']);
    ok(str_ends_with((string) $r['location'], './sub%20dir/'), (string) $r['location']);
    pv_headers($r, pv_csp($u), 'redirect');
    $r = pv_get($u, ['Host: evil.example', 'X-Forwarded-Host: evil.example', 'Origin: null']);
    pv_headers($r, pv_csp($u), 'the address in the policy is the configured one');
    $on = pv_start($b, 'projects/Web site/dist', true);
    pv_headers(pv_get($on), pv_csp($on, true), 'internet on');
    if (mock_only('what the runner received')) {
        $b->get($u, ['headers' => ['Authorization: Bearer x']]);
        $got = array_filter(h_runner_log('work'), fn($e) => str_starts_with($e['url'], '/fs/preview?'));
        ok(count($got) > 5);
        foreach ($got as $e) foreach (['cookie', 'authorization', 'origin', 'referer'] as $k) ok(empty($e['headers'][$k]), "$k reached the runner");
    }
});

test('HEAD, Range, 206, 416, 404 and every refusal carry the headers', function () {
    $u = pv_start(pv_user());
    $raw = pv_raw("HEAD {$u}ten.txt HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    ok(str_starts_with($raw, 'HTTP/1.1 200') && str_ends_with($raw, "\r\n\r\n") && stripos($raw, 'Content-Length: 10') !== false, 'HEAD: the headers only');
    contains('Content-Security-Policy: ' . pv_csp($u), $raw);
    $r = pv_get($u . 'ten.txt', ['Range: bytes=2-5']);
    eq([206, '2345', ['bytes 2-5/10']], [$r['status'], $r['body'], $r['headers']['content-range']]);
    pv_headers($r, pv_csp($u), '206');
    $r = pv_get($u . 'ten.txt', ['Range: bytes=99-']);
    eq(416, $r['status']);
    pv_headers($r, pv_csp($u), '416');
    $r = pv_get($u . 'missing.html');
    eq(404, $r['status']);
    ok(str_starts_with($r['headers']['content-type'][0], 'text/plain'));
    pv_headers($r, pv_csp($u), '404');
    $other = '/preview/' . str_repeat('A', 43) . '/';
    foreach ([$other, $other . 'index.html', '/preview/', '/preview/x', '/preview/' . str_repeat('A', 42) . '/', rtrim($u, '/')] as $p) {
        $r = pv_get($p);
        eq(404, $r['status'], $p);
        pv_headers($r, PV_DEAD_CSP, $p);
    }
    foreach (['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND'] as $m) {
        $r = pv_get($u . 'ten.txt', ['Origin: null'], $m, $m === 'POST' ? ['body' => str_repeat('x', 100)] : []);
        eq(405, $r['status'], $m);
        pv_headers($r, PV_DEAD_CSP, $m);
    }
    $r = pv_get($u, [], 'POST', ['body' => str_repeat('x', 1100000)]);
    ok(in_array($r['status'], [405, 413], true), 'a large body: ' . $r['status']);
    pv_headers($r, PV_DEAD_CSP, 'large body');
    $r = pv_get($u, ['X-Test-Plain-Http: 1']);
    eq(421, $r['status']);
    pv_headers($r, PV_DEAD_CSP, 'plain HTTP');
});

test('nothing outside the folder, nothing hidden, however it is asked for', function () {
    $u = pv_start(pv_user());
    $bad = ['../outside.txt', '..%2foutside.txt', '%2e%2e/outside.txt', '%2e%2e%2foutside.txt', '.%2e/outside.txt', '..%5coutside.txt', '..\\outside.txt', '%252e%252e%252foutside.txt',
        '%252e%252e/outside.txt', '..%c0%afoutside.txt', '%c0%ae%c0%ae/outside.txt', 'sub%20dir/../../outside.txt', 'sub%20dir%2findex.html', 'index.html/', 'index.html/x', './index.html/.', '//etc/passwd',
        '%2fetc%2fpasswd', 'sub%20dir//index.html', 'a%0ab', 'index.html%0a', 'index.html%7f', 'index.html%ff',
        'out.txt', 'passwd.txt', 'up/', 'up/outside.txt', 'next/', 'next/index.html', '.env', '%2eenv', '.git/config', '.git/', 'server.key', 'SERVER.KEY', 'secrets/a.txt', 'env.txt', 'empty/', 'empty',
        '..%2f..%2fapi/session', '..%2f..%2fchat', '..%2f..%2fjs/client.js', '..%2f..%2frobots.txt', '..%2f..%2f@aiws_preview?root=projects/Neighbour&path=index.html',
        '..%2f..%2f_runner/work/fs/file?path=projects/Neighbour/index.html', '..%2f..%2flive/work/conversations/c1/events', '..%2f' . str_repeat('A', 43) . '/', str_repeat('a', 5000), str_repeat('a/', 2000), str_repeat('%41', 2500)];
    foreach ($bad as $p) {
        $r = pv_get($u . $p);
        $short = substr($p, 0, 60);
        ok(in_array($r['status'], [400, 404, 414], true), "$short: {$r['status']} " . substr($r['body'], 0, 80));
        foreach (['PROJECT-FILE', 'root:', 'NEIGHBOUR', 'HIDDEN-SECRET', 'csrf', 'Hello'] as $leak) ok(!str_contains($r['body'], $leak), "$short leaks $leak");
        if ($r['headers']) pv_headers($r, $r['headers']['content-security-policy'][0] === PV_DEAD_CSP ? PV_DEAD_CSP : pv_csp($u), $short);
    }
    $h = "Host: x\r\nConnection: close\r\n\r\n";
    foreach (["GET {$u}a%00b HTTP/1.1\r\n$h", "GET {$u}%zz HTTP/1.1\r\n$h", "GET {$u}../../../../x HTTP/1.1\r\n$h", "TRACE $u HTTP/1.1\r\n$h", "GET $u" . str_repeat('a', 40000) . " HTTP/1.1\r\n$h", "GET $u HTTP/1.1\r\nConnection: close\r\n\r\n"] as $q) {
        $a = pv_raw($q);
        ok(preg_match('#^HTTP/1\.1 (400|404|405|414) #', $a) === 1, substr($q, 0, 90) . ' -> ' . substr($a, 0, 40));
        eq(1, preg_match_all('/^content-security-policy: /im', $a), 'one policy: ' . substr($q, 0, 90));
        contains(PV_DEAD_CSP, $a);
        contains('X-Content-Type-Options: nosniff', $a);
    }
    foreach (['/@aiws_preview', '/%40aiws_preview', '/fs/preview?root=projects/Neighbour&path=index.html'] as $p) eq(404, pv_get($p)['status'], $p);
    $long = implode('/', array_fill(0, 10, str_repeat('é', 120)));   // 7200 bytes as sent; nginx takes 8 KB
    eq(404, pv_get($u . implode('/', array_map('rawurlencode', explode('/', $long))))['status'], 'a long path that is allowed still gets to the runner');
    eq(404, pv_user()->get('/api/work/fs/preview?root=projects/Neighbour&path=index.html')['status'], 'not a route for the browser');
});

test('starting one: signed in, CSRF, this origin, a real folder that may be shown', function () {
    $b = pv_user();
    $json = ['Content-Type: application/json'];
    $body = json_encode(['path' => 'projects/Web site/dist', 'internet' => false]);
    eq(401, pv_get('/api/work/preview', $json, 'POST', ['body' => $body])['status'], 'signed out');
    eq(403, $b->request('POST', '/api/work/preview', ['body' => $body, 'headers' => $json])['status'], 'no CSRF token');
    eq(403, $b->request('POST', '/api/work/preview', ['body' => $body, 'headers' => [...$json, 'X-CSRF-Token: ' . $b->csrf(), 'Origin: null']])['status'], 'from a sandboxed page');
    foreach (['', 'projects', 'projects/', 'conversations', '/etc', '../x', 'projects/../x', 'projects/Web site/..', "projects/Web site\0", 5, null, ['a'], 'data/x'] as $p) {
        eq(400, $b->write('POST', '/api/work/preview', ['path' => $p])['status'], var_export($p, true));
    }
    foreach (['projects/Nowhere', 'projects/Web site/linked', 'projects/Web site/dist/up', 'projects/Web site/dist/next', 'projects/Web site/dist/index.html'] as $p) {
        ok(in_array($b->write('POST', '/api/work/preview', ['path' => $p])['status'], [400, 403, 404], true), $p);
    }
    eq(400, $b->write('POST', '/api/work/preview', ['path' => 'projects/Web site', 'internet' => 'yes'])['status']);
    eq(404, $b->write('POST', '/api/nope/preview', ['path' => 'projects/Web site'])['status']);
    eq(405, $b->get('/api/work/preview')['status']);
    eq('0', h_sql('SELECT COUNT(*) FROM previews WHERE path NOT LIKE \'projects/Web site%\''));
});

test('the token: stored hashed, renewed by use, two hours idle and twelve in all, at most 20 a session', function () {
    $b = pv_user();
    $u = pv_start($b);
    $token = explode('/', $u)[2];
    $id = hash('sha256', $token);
    eq('1', h_sql("SELECT COUNT(*) FROM previews WHERE id = '$id'"));
    ok(!str_contains(h_sql('SELECT * FROM previews'), $token), 'not in the database');
    $t = time();
    h_sql("UPDATE previews SET expires = $t + 100 WHERE id = '$id'");
    eq(200, pv_get($u)['status']);
    ok(abs((int) h_sql("SELECT expires FROM previews WHERE id = '$id'") - $t - 7200) < 5, 'renewed');
    h_sql("UPDATE previews SET created = $t - 43200 + 600 WHERE id = '$id'");
    h_sql("UPDATE previews SET expires = $t + 100 WHERE id = '$id'");
    eq(200, pv_get($u)['status']);
    ok(abs((int) h_sql("SELECT expires FROM previews WHERE id = '$id'") - $t - 600) < 5, 'never past twelve hours');
    h_sql("UPDATE previews SET created = $t - 43201, expires = $t + 5000 WHERE id = '$id'");
    eq(404, pv_get($u)['status'], 'twelve hours');
    h_sql("UPDATE previews SET created = $t, expires = $t - 1 WHERE id = '$id'");
    $r = pv_get($u);
    eq(404, $r['status'], 'expired');
    pv_headers($r, PV_DEAD_CSP, 'expired');
    h_recheck();
    eq('0', h_sql("SELECT COUNT(*) FROM previews WHERE id = '$id'"), 'the recheck job tidies up');
    $csrf = $b->csrf();
    $all = [];
    for ($i = 0; $i < 22; $i++) $all[] = json_decode($b->write('POST', '/api/work/preview', ['path' => 'projects/Web site/dist'], $csrf)['body'], true)['url'];
    eq([404, 404, 200, 200], [pv_get($all[0])['status'], pv_get($all[1])['status'], pv_get($all[2])['status'], pv_get($all[21])['status']], 'the oldest go');
});

test('it ends with DELETE, sign-out, an idle session, its tab, a tab made again under the same name', function () {
    $b = new Browser();
    $b->signIn();
    $u = pv_start($b);
    $token = explode('/', $u)[2];
    $mine = pv_user();
    eq(403, $b->request('DELETE', "/api/work/preview/$token")['status'], 'no CSRF');
    eq(204, $mine->write('DELETE', "/api/work/preview/$token")['status'], 'another session');
    eq(204, $b->write('DELETE', "/api/personal/preview/$token")['status'], 'another tab');
    eq(200, pv_get($u)['status'], 'neither ended it');
    eq(204, $b->write('DELETE', "/api/work/preview/$token")['status']);
    eq(404, pv_get($u)['status'], 'DELETE');
    $u = pv_start($b);
    $keep = pv_start($mine);
    eq(200, $b->write('POST', '/logout')['status']);
    eq(404, pv_get($u)['status'], 'signed out');
    eq(200, pv_get($keep)['status'], 'the other session\'s stays');
    $b->signIn();
    $u = pv_start($b);
    $sid = hash('sha256', $b->cookies[AIWS_SESSION_COOKIE]);
    h_sql("UPDATE sessions SET seen = seen - 90000 WHERE id = '$sid'");
    eq(404, pv_get($u)['status'], 'the session was idle too long');
    eq('0', h_sql("SELECT COUNT(*) FROM previews WHERE session = '$sid'"));
    $b->signIn();
    $u = pv_start($b);
    $sid = hash('sha256', $b->cookies[AIWS_SESSION_COOKIE]);
    h_sql("UPDATE sessions SET seen = seen - 70 WHERE id = '$sid'");
    $seen = h_sql("SELECT seen FROM sessions WHERE id = '$sid'");
    eq(200, pv_get($u)['status']);
    eq($seen, h_sql("SELECT seen FROM sessions WHERE id = '$sid'"), 'a preview does not keep its session alive');
    // The session is renewed in the background (single sign-on): its previews go on.
    $again = $b->get($b->get('/login?return=%2Fsigned-in&prompt=none')['location']);
    eq('/signed-in', $b->get($again['location'])['location']);
    ok(hash('sha256', $b->cookies[AIWS_SESSION_COOKIE]) !== $sid, 'a new session');
    eq(200, pv_get($u)['status'], 'renewed session');
    // The tab leaves the registry, however that happens.
    $file = h()['dir'] . '/tabs/tabs.json';
    $saved = (string) file_get_contents($file);
    $doc = json_decode($saved, true);
    $doc['tabs'] = array_values(array_filter($doc['tabs'], fn($t) => $t['id'] !== 'work'));
    file_put_contents($file, json_encode($doc));
    h_recheck();
    file_put_contents($file, $saved);
    eq(404, pv_get($u)['status'], 'removed, and back under the same id');
});

test('a runner that is down, PHP that is down: 502 with the headers', function () {
    $u = pv_start(pv_user());
    $sock = h()['dir'] . '/run/work/http.sock';
    rename($sock, "$sock.off");
    $r = pv_get($u);
    rename("$sock.off", $sock);
    eq(502, $r['status']);
    pv_headers($r, pv_csp($u), 'runner down');
    $fpm = h()['dir'] . '/fpm.sock';
    rename($fpm, "$fpm.off");
    $r = pv_get($u);
    rename("$fpm.off", $fpm);
    eq(502, $r['status']);
    pv_headers($r, PV_DEAD_CSP, 'PHP down');
    eq(200, pv_get($u)['status'], 'and back');
});

test('in its own window: a frame around the page that can go nowhere else', function () {
    $u = pv_start(pv_user());
    $r = pv_get($u . 'sub%20dir/?a=1&b="><script>', ['Sec-Fetch-Dest: document']);
    eq(200, $r['status']);
    $csp = $r['headers']['content-security-policy'][0];
    pv_headers($r, $csp, 'window');
    foreach (["default-src 'none'; frame-src " . h()['url'] . $u . ';', 'frame-src ' . h()['url'] . $u . ';', "frame-ancestors 'none'", "base-uri 'none'"] as $part) contains($part, $csp);
    ok(!str_contains($csp, 'script-src') && !str_contains($csp, 'unsafe'), 'nothing runs in it');
    ok(!str_contains($r['body'], '<script'), 'the address is only text in it');
    contains('sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"', $r['body']);
    contains('src="' . $u . 'sub%20dir/?a=1&amp;b=', $r['body']);
    contains("style-src 'sha256-", $csp);
});

test('the token is in no log, also when it ends, when it is refused early, or when something is down', function () {
    $b = pv_user();
    $u = pv_start($b);
    $token = explode('/', $u)[2];
    $h = "Host: x\r\nConnection: close\r\n\r\n";
    pv_get($u);
    pv_get($u . 'missing');
    pv_get($u . '..%2f..%2fchat');
    pv_get($u . '..%2f..%2fjs/client.js');
    pv_get('/' . $u);
    pv_get('/x/..' . $u);
    foreach (["GET {$u}a%00b HTTP/1.1\r\n$h", "GET http://x{$u}%zz HTTP/1.1\r\n$h", "TRACE $u HTTP/1.1\r\n$h", "GET $u" . str_repeat('a', 40000) . " HTTP/1.1\r\n$h"] as $q) pv_raw($q);
    $sock = h()['dir'] . '/run/work/http.sock';
    rename($sock, "$sock.off");
    pv_get($u);
    rename("$sock.off", $sock);
    $csrf = $b->csrf();
    $fpm = h()['dir'] . '/fpm.sock';
    rename($fpm, "$fpm.off");
    pv_get($u);
    eq(502, $b->write('DELETE', "/api/work/preview/$token", [], $csrf)['status']);
    rename("$fpm.off", $fpm);
    eq(204, $b->write('DELETE', "/api/work/preview/$token", [], $csrf)['status']);
    pv_get('/robots.txt?probe=LOGGED-PROBE');
    usleep(300000);
    $logs = h_php_log();
    foreach (['nginx/access.log', 'nginx/error.log', 'fpm.log', 'nginx.out', 'fpm.out', 'runner-work.out', 'log/runner-work.jsonl'] as $f) $logs .= (string) @file_get_contents(h()['dir'] . "/$f");
    ok(!str_contains($logs, $token), 'the token is in a log');
    contains('LOGGED-PROBE', $logs, 'the access log works for everything else');
    contains('POST /api/work/preview HTTP', $logs, 'making one is logged: that address has no token');
});

test('password sign-in: a password change ends the previews of every session, this one\'s too', function () {
    pv_site();
    h_config(['auth' => 'password']);
    h_sql('DELETE FROM account; DELETE FROM recovery_codes; DELETE FROM setup_tokens; DELETE FROM throttle; DELETE FROM sessions;');
    eq('0', h_sql('SELECT COUNT(*) FROM previews'), 'no session, no previews');
    $b = pw_owner();
    $u = pv_start($b);
    eq(200, pv_get($u)['status']);
    eq(200, $b->write('POST', '/api/account/password', ['current' => PW, 'new' => 'another long password'])['status']);
    eq(200, $b->get('/api/session')['status'], 'still signed in');
    eq(404, pv_get($u)['status'], 'the preview is gone');
    $u = pv_start($b);
    eq(200, $b->write('POST', '/api/account/signout-all')['status']);
    eq(404, pv_get($u)['status'], 'signed out everywhere');
    h_config([]);
});

test('the other addresses are as they were: their headers, and none of the previews\'', function () {
    $b = pv_user();
    foreach (['/chat', '/api/session', '/js/client.js', '/robots.txt', '/nope', '/preview', '/previews/x', '/api/work/state'] as $p) {
        $r = $b->get($p);
        foreach (['access-control-allow-origin', 'permissions-policy-report-only', 'x-dns-prefetch-control'] as $k) ok(!isset($r['headers'][$k]), "$p: $k");
        ok(count($r['headers']['content-security-policy'] ?? []) <= 1, "$p: one policy");
        ok(count($r['headers']['cache-control'] ?? []) <= 1, "$p: one cache-control");
    }
    contains("frame-ancestors 'none'", $b->get('/chat')['headers']['content-security-policy'][0]);
    $r = pv_raw("GET /a%00b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    ok(str_starts_with($r, 'HTTP/1.1 400') && !stripos($r, 'content-security-policy'), 'a bad request elsewhere');
});
