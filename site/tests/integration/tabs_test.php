<?php
declare(strict_types=1);

suite('tabs');

function tabs_user(): Browser
{
    h_config([]);
    h_control([]);
    h_tabd_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

function tabs_ids(Browser $b): array
{
    return array_column(json_decode($b->get('/api/session')['body'], true)['categories'], 'id');
}

function tabs_requests_since(int $n): array
{
    return array_slice(h_tabd_log(), $n);
}

test('the session lists the registry: id, title, icon and order, in the owner\'s order', function () {
    $b = tabs_user();
    $c = json_decode($b->get('/api/session')['body'], true)['categories'];
    eq(['work', 'personal', 'studio', 'archive'], array_column($c, 'id'));
    eq(['id' => 'work', 'title' => 'Work', 'label' => 'Work', 'icon' => 'briefcase', 'order' => 0], $c[0]);
    eq(401, (new Browser())->get('/api/tabs')['status'], 'signed out: nothing');
});

test('adding a tab: CSRF, a checked title and icon, the id made by the helper, never taken from the request', function () {
    $b = tabs_user();
    $n = count(h_tabd_log());
    eq(403, $b->request('POST', '/api/tabs', ['body' => '{"title":"Clients","icon":"users"}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    foreach ([['title' => ''], ['title' => str_repeat('x', 25)], ['title' => "Two\nlines"], ['title' => "Bell\x07"], ['title' => ' padded '],
              ['title' => 'Ok', 'icon' => '../../x'], ['title' => 'Ok', 'icon' => 'Upper'], ['title' => 'Ok', 'icon' => 'users2'], ['title' => 'Ok', 'icon' => 'my-icon'], ['title' => 'Ok', 'icon' => 'abcdefghijklmnopq'], ['title' => ['array']]] as $bad) {
        eq(400, $b->write('POST', '/api/tabs', $bad + ['icon' => 'users'])['status'], json_encode($bad));
    }
    eq([], tabs_requests_since($n), 'nothing reached the helper');
    $r = $b->write('POST', '/api/tabs', ['title' => 'Clients', 'icon' => 'users', 'id' => '../../root', 'n' => 99]);
    eq(201, $r['status'], $r['body']);
    eq('clients', json_decode($r['body'], true)['tab']['id']);
    eq(['op' => 'add', 'title' => 'Clients', 'icon' => 'users'], tabs_requests_since($n)[0], 'only title and icon passed on');
    eq(['work', 'personal', 'studio', 'archive', 'clients'], tabs_ids($b));
    eq(503, $b->get('/api/clients/state')['status'], 'a new tab is a real tab (its runner is not up in the test)');
});

test('renaming and reordering: only tabs in the registry, only whole orders', function () {
    $b = tabs_user();
    $r = $b->write('PATCH', '/api/tabs/clients', ['title' => 'Customers']);
    eq(200, $r['status'], $r['body']);
    eq('Customers', json_decode($r['body'], true)['tab']['title']);
    eq('users', json_decode($r['body'], true)['tab']['icon'], 'the icon kept');
    eq(400, $b->write('PATCH', '/api/tabs/clients', ['title' => str_repeat('y', 30)])['status']);
    $n = count(h_tabd_log());
    foreach ([['work'], ['work', 'work', 'personal', 'studio', 'archive'], ['work', 'personal', 'studio', 'archive', 'nope'], 'work', [1, 2, 3, 4, 5]] as $bad) {
        eq(400, $b->write('PUT', '/api/tabs/order', ['ids' => $bad])['status'], json_encode($bad));
    }
    eq([], tabs_requests_since($n), 'no bad order reached the helper');
    eq(200, $b->write('PUT', '/api/tabs/order', ['ids' => ['clients', 'studio', 'work', 'personal', 'archive']])['status']);
    eq(['clients', 'studio', 'work', 'personal', 'archive'], tabs_ids($b));
});

test('a tab id that is not in the registry, and path tricks in tab ids, go nowhere', function () {
    $b = tabs_user();
    $n = count(h_tabd_log());
    foreach (['/api/tabs/nope', '/api/tabs/Work', '/api/tabs/..%2Fwork', '/api/tabs/work%00', '/api/tabs/work/..', '/api/tabs/w', '/api/tabs/' . str_repeat('a', 30)] as $p) {
        $r = $b->write('PATCH', $p, ['title' => 'X']);
        ok(in_array($r['status'], [400, 404, 405], true), "$p gave {$r['status']}");
    }
    eq([], tabs_requests_since($n), 'the helper heard nothing');
    foreach (['/api/nope/state', '/api/Work/state', '/api/wor%6b/state', '/api/work/../personal/state', '/api/work%2F..%2Fpersonal/state', '/api/-work/state'] as $p) {
        $r = $b->get($p);
        ok(in_array($r['status'], [400, 404], true), "$p gave {$r['status']}");
    }
    ok(in_array(h_stream($b, '/live/nope/conversations/c1/events', 2)['status'], [403, 404], true), 'the live stream of an unknown tab');
});

test('signed out, the live stream answers the same for every tab id, existing or not', function () {
    $b = new Browser();
    foreach (['work', 'personal', 'archive', 'nosuchtab', 'zz'] as $id) {
        eq(401, $b->get("/live/$id/conversations/c1/events")['status'], $id);
        eq(401, $b->get("/live/$id/conversations/c1/events?after=3")['status'], "$id with after");
    }
    foreach (['work', 'nosuchtab'] as $id) eq(401, $b->get("/api/$id/conversations")['status'], "/api/$id");
});

test('a registry entry with a reserved or bad id is never a tab', function () {
    $b = tabs_user();
    $file = h()['dir'] . '/tabs/tabs.json';
    $doc = json_decode(file_get_contents($file), true);
    $saved = $doc;
    $doc['tabs'][] = ['id' => 'account', 'title' => 'Sneaky', 'icon' => 'user', 'n' => 40, 'order' => 50];
    $doc['tabs'][] = ['id' => 'tabs', 'title' => 'Sneaky', 'icon' => 'user', 'n' => 41, 'order' => 51];
    $doc['tabs'][] = ['id' => 'x/../y', 'title' => 'Sneaky', 'icon' => 'user', 'n' => 42, 'order' => 52];
    file_put_contents($file, json_encode($doc));
    ok(!array_intersect(['account', 'tabs', 'x/../y'], tabs_ids($b)), 'not listed');
    eq('oidc', json_decode($b->get('/api/account')['body'], true)['auth'], '/api/account is still the account API');
    file_put_contents($file, json_encode($saved));
});

test('removing a tab: the typed title, CSRF, busy refused by the helper, then gone', function () {
    $b = tabs_user();
    $n = count(h_tabd_log());
    eq(403, $b->request('DELETE', '/api/tabs/clients', ['body' => '{"confirm":"Customers"}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    eq(400, $b->write('DELETE', '/api/tabs/clients', [])['status'], 'no confirmation');
    eq(400, $b->write('DELETE', '/api/tabs/clients', ['confirm' => 'customers'])['status'], 'not the exact title');
    eq(400, $b->write('DELETE', '/api/tabs/clients', ['confirm' => 'Clients'])['status'], 'an old title');
    eq([], tabs_requests_since($n));
    h_tabd_control(['busy' => ['clients']]);
    $r = $b->write('DELETE', '/api/tabs/clients', ['confirm' => 'Customers']);
    eq(409, $r['status']);
    contains('Something is running', json_decode($r['body'], true)['error']['message']);
    h_tabd_control([]);
    eq(204, $b->write('DELETE', '/api/tabs/clients', ['confirm' => 'Customers'])['status']);
    eq(['studio', 'work', 'personal', 'archive'], tabs_ids($b));
    eq(404, $b->write('DELETE', '/api/tabs/clients', ['confirm' => 'Customers'])['status'], 'gone');
    eq(200, $b->write('PUT', '/api/tabs/order', ['ids' => ['work', 'personal', 'studio', 'archive']])['status'], 'the test order back');
});

test('the helper being down: a clear 503, nothing changed', function () {
    $b = tabs_user();
    h_config(['tabs_socket' => h()['dir'] . '/tabs/missing.sock']);
    $r = $b->write('POST', '/api/tabs', ['title' => 'Later', 'icon' => 'clock']);
    eq(503, $r['status']);
    eq('tabs_unavailable', json_decode($r['body'], true)['error']['code']);
    eq(503, $b->write('PATCH', '/api/tabs/work', ['title' => 'Job'])['status']);
    eq(['work', 'personal', 'studio', 'archive'], tabs_ids($b), 'the list still reads from the registry');
    eq(200, $b->get('/api/work/state')['status'], 'the tabs themselves keep working');
    h_config([]);
});

test('password mode: removing a tab needs the password again', function () {
    h_config(['auth' => 'password']);
    h_sql('DELETE FROM account; DELETE FROM recovery_codes; DELETE FROM setup_tokens; DELETE FROM throttle; DELETE FROM sessions;');
    $b = pw_owner();
    $csrf = $b->csrf();
    eq(201, $b->write('POST', '/api/tabs', ['title' => 'Scratch', 'icon' => 'folder'], $csrf)['status']);
    h_sql('UPDATE sessions SET reauth = ' . (time() - 700));
    eq(403, $b->write('DELETE', '/api/tabs/scratch', ['confirm' => 'Scratch'], $csrf)['status']);
    eq(200, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status']);
    eq(204, $b->write('DELETE', '/api/tabs/scratch', ['confirm' => 'Scratch'], $csrf)['status']);
    h_config([]);
});

suite('signing the AIs in (pass-through)');

test('start, read, give a code, stop, sign out: passed through, CSRF on every write, the code never in a log', function () {
    $b = tabs_user();
    $csrf = $b->csrf();
    $secret = 'CODE-' . bin2hex(random_bytes(8));
    eq(403, $b->request('POST', '/api/work/signin/claude', ['body' => '{}', 'headers' => ['Content-Type: application/json']])['status'], 'no CSRF');
    $s = $b->write('POST', '/api/work/signin/claude', [], $csrf);
    eq(201, $s['status'], $s['body']);
    $id = json_decode($s['body'], true)['id'];
    $g = json_decode($b->get("/api/work/signin/$id")['body'], true);
    eq('https://login.example/device', $g['url']);
    eq('WXYZ-1234', $g['userCode']);
    eq(403, $b->request('POST', "/api/work/signin/$id/input", ['body' => json_encode(['text' => $secret]), 'headers' => ['Content-Type: application/json']])['status'], 'input without CSRF');
    $in = $b->write('POST', "/api/work/signin/$id/input", ['text' => $secret], $csrf);
    eq(200, $in['status']);
    eq('done', json_decode($in['body'], true)['state']);
    if (mock_only('what the runner received')) {
        $got = array_values(array_filter(h_runner_log('work'), fn($e) => str_ends_with($e['url'], '/input')));
        eq($secret, end($got)['body']['text'], 'the code reached the runner as it was typed');
    }
    $logs = '';
    $logs = h_php_log();
    foreach (['nginx/access.log', 'nginx/error.log', 'fpm.log'] as $f) $logs .= (string) @file_get_contents(h()['dir'] . "/$f");
    ok(!str_contains($logs, $secret), 'not in the site\'s logs');
    eq(204, $b->request('DELETE', "/api/work/signin/$id", ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(200, $b->write('POST', '/api/work/signout/gemini', [], $csrf)['status']);
    foreach (['/api/work/signin/grok', '/api/work/signout/grok', '/api/work/signin/claude/../x'] as $p) {
        ok(in_array($b->write('POST', $p, [], $csrf)['status'], [404, 405], true), $p);
    }
    eq(404, $b->write('POST', '/api/nope/signin/claude', [], $csrf)['status'], 'a tab not in the registry');
});
