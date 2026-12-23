<?php
declare(strict_types=1);

suite('server page');

function ops_since(int $n): array
{
    return array_slice(h_opsd_log(), $n);
}

test('the state: signed in only, only what the site knows', function () {
    h_opsd_control([]);
    eq(401, (new Browser())->get('/api/account/server')['status'], 'signed out: nothing');
    $b = tabs_user();
    $r = $b->get('/api/account/server');
    eq(200, $r['status'], $r['body']);
    $d = json_decode($r['body'], true);
    eq(['ok', '1.8.0', ['work', 'personal', 'studio', 'archive']], [$d['level'], $d['installed'], array_column($d['tabs'], 'id')]);
    contains('no-store', implode(',', $r['headers']['cache-control'] ?? []));
    h_opsd_control(['raw' => ['ok' => true, 'level' => 'ok', 'leak' => 'SECRET']]);
    ok(!str_contains($b->get('/api/account/server')['body'], 'SECRET'), 'an unknown field stays behind');
    foreach (['nonsense', ['ok' => true, 'level' => 'splendid'], ['ok' => false, 'code' => 'failed', 'message' => 'systemd did not answer.']] as $raw) {
        h_opsd_control(['raw' => $raw]);
        eq(502, $b->get('/api/account/server')['status'], json_encode($raw));
    }
    h_opsd_control([]);
});

test('starting a backup or an install: CSRF, POST only, only the known tools', function () {
    $b = tabs_user();
    $csrf = $b->csrf();
    $n = count(h_opsd_log());
    foreach (['backup', 'tools/blender'] as $p) {
        eq(403, $b->request('POST', "/api/account/server/$p", ['body' => '{}', 'headers' => ['Content-Type: application/json']])['status'], "$p without CSRF");
        eq(405, $b->get("/api/account/server/$p")['status'], "GET $p");
    }
    foreach (['tools/nginx', 'tools/', 'tools', 'tools/blender/x', 'tools/blender%0a', 'restart', 'x'] as $p) eq(404, $b->write('POST', "/api/account/server/$p", [], $csrf)['status'], $p);
    eq(404, $b->write('POST', '/api/account/serverx', [], $csrf)['status']);
    eq(405, $b->write('POST', '/api/account/server', [], $csrf)['status']);
    eq([], ops_since($n), 'nothing reached the helper');
    eq(202, $b->write('POST', '/api/account/server/backup', ['id' => 'x', 'op' => 'tool'], $csrf)['status']);
    eq(202, $b->write('POST', '/api/account/server/tools/blender', [], $csrf)['status']);
    eq([['op' => 'backup'], ['op' => 'tool', 'id' => 'blender']], ops_since($n), 'nothing from the request but the tool\'s id');
    $d = json_decode($b->get('/api/account/server')['body'], true);
    eq([true, 'working'], [$d['backup']['running'], $d['tools'][1]['state']]);
});

test('a tab\'s runner says /about to the helper only', function () {
    $b = tabs_user();
    eq(404, $b->get('/api/work/about')['status']);
});

test('the helper being down: a clear 503, and the account still works', function () {
    $b = tabs_user();
    h_config(['ops_socket' => h()['dir'] . '/tabs/missing.sock']);
    $r = $b->get('/api/account/server');
    eq([503, 'ops_unavailable'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
    eq(503, $b->write('POST', '/api/account/server/backup')['status']);
    eq(200, $b->get('/api/account')['status']);
    h_config([]);
});

test('password mode: an install needs the password again, a backup does not', function () {
    h_config(['auth' => 'password']);
    h_sql('DELETE FROM account; DELETE FROM recovery_codes; DELETE FROM setup_tokens; DELETE FROM throttle; DELETE FROM sessions;');
    $b = pw_owner();
    $csrf = $b->csrf();
    h_sql('UPDATE sessions SET reauth = ' . (time() - 700));
    $n = count(h_opsd_log());
    $r = $b->write('POST', '/api/account/server/tools/craft', [], $csrf);
    eq([403, 'reauth_required'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
    eq([], ops_since($n));
    eq(202, $b->write('POST', '/api/account/server/backup', [], $csrf)['status']);
    eq(200, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status']);
    eq(202, $b->write('POST', '/api/account/server/tools/craft', [], $csrf)['status']);
    h_config([]);
});
