<?php
declare(strict_types=1);

suite('api proxy');

function signed_in(): Browser
{
    static $b = null;
    if ($b && $b->get('/api/session')['status'] === 200) return $b;
    h_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

test('without a session the API answers 401 and the runner hears nothing', function () {
    $before = count(h_runner_log('personal'));
    $b = new Browser();
    foreach ([['GET', '/api/personal/state'], ['GET', '/api/personal/conversations'], ['POST', '/api/personal/conversations'], ['GET', '/api/personal/files/f1']] as [$m, $p]) {
        $r = $b->request($m, $p);
        eq(401, $r['status'], "$m $p");
        eq('signed_out', json_decode($r['body'], true)['error']['code']);
    }
    eq($before, count(h_runner_log('personal')));
});

test('reads pass through as JSON', function () {
    $b = signed_in();
    $r = $b->get('/api/work/state');
    eq(200, $r['status']);
    $s = json_decode($r['body'], true);
    eq('work', $s['category']);
    eq(['claude', 'chatgpt', 'gemini'], array_column($s['providers'], 'id'));
});

test('a write without the CSRF token is refused before the runner', function () {
    $b = signed_in();
    $before = count(h_runner_log('personal'));
    $r = $b->request('POST', '/api/personal/conversations', ['body' => '{}', 'headers' => ['Content-Type: application/json']]);
    eq(403, $r['status']);
    eq('csrf', json_decode($r['body'], true)['error']['code']);
    eq(403, $b->request('POST', '/api/personal/conversations', ['body' => '{}', 'headers' => ['Content-Type: application/json', 'X-CSRF-Token: wrong']])['status']);
    eq(403, $b->request('DELETE', '/api/personal/mcp/github', ['headers' => ['X-CSRF-Token: ']])['status']);
    eq($before, count(h_runner_log('personal')), 'runner untouched');
});

test('a write with the token but from another site is refused', function () {
    $b = signed_in();
    $csrf = $b->csrf();
    $r = $b->request('POST', '/api/personal/conversations', ['body' => '{}', 'headers' => ['Content-Type: application/json', "X-CSRF-Token: $csrf", 'Origin: https://evil.example']]);
    eq(403, $r['status']);
    $r = $b->request('POST', '/api/personal/conversations', ['body' => '{}', 'headers' => ['Content-Type: application/json', "X-CSRF-Token: $csrf", 'Sec-Fetch-Site: cross-site']]);
    eq(403, $r['status']);
});

test('the CSRF token of one session does not work for another', function () {
    $a = signed_in();
    $other = new Browser();
    $other->signIn();
    eq(403, $other->write('POST', '/api/personal/conversations', [], $a->csrf())['status']);
});

test('a form post (not JSON) is refused even with the token', function () {
    $b = signed_in();
    $r = $b->request('POST', '/api/personal/conversations', ['body' => 'title=x', 'headers' => ['Content-Type: application/x-www-form-urlencoded', 'X-CSRF-Token: ' . $b->csrf()]]);
    eq(415, $r['status']);
});

test('create, list, search, patch, send, stop, delete: the whole round trip', function () {
    $b = signed_in();
    $csrf = $b->csrf();
    $c = $b->write('POST', '/api/personal/conversations', ['title' => 'Plan the garden', 'mode' => 'solo'], $csrf);
    ok(in_array($c['status'], [200, 201], true), 'created: ' . $c['status']);
    $conv = json_decode($c['body'], true);
    $list = json_decode($b->get('/api/personal/conversations?q=garden&archived=0&evil=1')['body'], true);
    ok(in_array($conv['id'], array_column($list['conversations'], 'id'), true), 'found by search');
    if (mock_only('which query parameters reached the runner')) {
        $runnerLog = h_runner_log('personal');
        $search = array_values(array_filter($runnerLog, fn($e) => str_starts_with($e['url'], '/conversations?')));
        eq('/conversations?q=garden&archived=0', end($search)['url'], 'only q and archived reach the runner');
    }
    $p = $b->write('PATCH', "/api/personal/conversations/{$conv['id']}", ['title' => 'Garden', 'participants' => [['provider' => 'chatgpt', 'model' => 'gpt-6.3', 'effort' => null]]], $csrf);
    eq(200, $p['status']);
    eq('Garden', json_decode($p['body'], true)['title']);
    $m = $b->write('POST', "/api/personal/conversations/{$conv['id']}/messages", ['text' => 'slow please {{hang}}'], $csrf);
    eq(202, $m['status']);
    eq('user', json_decode($m['body'], true)['message']['author']);
    usleep(300000);
    eq(409, $b->request('DELETE', "/api/personal/conversations/{$conv['id']}", ['headers' => ["X-CSRF-Token: $csrf"]])['status'], 'busy');
    eq(202, $b->write('POST', "/api/personal/conversations/{$conv['id']}/stop", [], $csrf)['status']);
    $snap = json_decode($b->get("/api/personal/conversations/{$conv['id']}")['body'], true);
    eq('stopped', end($snap['messages'])['status']);
    eq(204, $b->request('DELETE', "/api/personal/conversations/{$conv['id']}", ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(404, $b->get("/api/personal/conversations/{$conv['id']}")['status']);
});

test('review changes: list, one file, undo with the CSRF token, a stale undo passes through as 409', function () {
    if (!mock_only('a scripted review')) return;
    $b = signed_in();
    $csrf = $b->csrf();
    $conv = json_decode($b->write('POST', '/api/personal/conversations', ['title' => 'Changes'], $csrf)['body'], true);
    $base = "/api/personal/conversations/{$conv['id']}/changes";
    $r = $b->get($base);
    eq(200, $r['status']);
    eq('src/a b.txt', json_decode($r['body'], true)['reviews'][0]['files'][0]['path']);
    $r = $b->get("$base/m1?path=" . rawurlencode('src/a b.txt') . '&evil=1');
    eq(200, $r['status']);
    $detail = json_decode($r['body'], true);
    eq(['one' . "\n", 'two' . "\n", true], [$detail['before'], $detail['after'], $detail['canUndo']]);
    $log = h_runner_log('personal');
    eq("/conversations/{$conv['id']}/changes/m1?path=src%2Fa+b.txt", end($log)['url'], 'only path reaches the runner');
    eq(400, $b->get("$base/m1?path=" . rawurlencode('../secret'))['status']);
    $undo = ['path' => 'src/a b.txt', 'token' => $detail['token']];
    $before = count(h_runner_log('personal'));
    eq(403, $b->request('POST', "$base/m1/undo", ['body' => json_encode($undo), 'headers' => ['Content-Type: application/json']])['status']);
    eq($before, count(h_runner_log('personal')), 'without the token the runner hears nothing');
    $r = $b->write('POST', "$base/m1/undo", $undo, $csrf);
    eq([200, ['ok' => true]], [$r['status'], json_decode($r['body'], true)]);
    $r = $b->write('POST', "$base/m1/undo", $undo, $csrf);
    eq([409, 'stale'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
});

test('team tasks: snapshot, events and resume pass through; resume needs the CSRF token', function () {
    if (!mock_only('scripted plans')) return;
    $b = signed_in();
    $csrf = $b->csrf();
    $member = fn(string $role, string $provider) => ['role' => $role, 'provider' => $provider, 'model' => 'x'];
    $conv = json_decode($b->write('POST', '/api/personal/conversations', ['title' => 'Team', 'mode' => 'team', 'members' => [
        $member('lead', 'claude'), $member('coder', 'chatgpt'), $member('writer', 'claude'), $member('reviewer', 'gemini'), $member('researcher', 'claude')]], $csrf)['body'], true);
    $url = "/api/personal/conversations/{$conv['id']}";
    $snap = fn() => json_decode($b->get($url)['body'], true);
    $idle = function () use ($snap) {
        for ($i = 0; $i < 100; $i++) { $s = $snap(); if (!$s['conversation']['busy']) return $s; usleep(30000); }
        throw new RuntimeException('still busy');
    };
    eq(['tasks' => [], 'resume' => null], $snap()['team']);
    eq(202, $b->write('POST', "$url/messages", ['text' => 'plan-limit'], $csrf)['status']);
    $s = $idle();
    eq(['done', 'limit', 'blocked', 'failed'], array_column($s['team']['tasks'], 'state'));
    eq([3, null], [$s['team']['resume']['open'], $s['team']['resume']['reason']]);
    $body = ['group' => $s['team']['resume']['group']];
    $before = count(h_runner_log('personal'));
    eq(403, $b->request('POST', "$url/resume", ['body' => json_encode($body), 'headers' => ['Content-Type: application/json']])['status']);
    eq($before, count(h_runner_log('personal')), 'without the token the runner hears nothing');
    eq(405, $b->get("$url/resume")['status']);
    $task = $s['team']['tasks'][1];
    $members = array_column($s['conversation']['members'], 'id', 'role');
    $r = $b->write('POST', "$url/resume", $body + ['members' => [$task['id'] => $members['reviewer']]], $csrf);
    eq([400, 'bad_member'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
    $r = $b->write('POST', "$url/resume", $body + ['members' => [$task['id'] => $members['writer']]], $csrf);
    $m = json_decode($r['body'], true);
    eq([202, 'answer', $body['group']], [$r['status'], $m['part'], $m['group']]);
    $log = h_runner_log('personal');
    eq([$task['id'] => $members['writer']], end($log)['body']['members']);
    $s = $idle();
    eq([['done', 'done', 'done', 'done'], null], [array_column($s['team']['tasks'], 'state'), $s['team']['resume']]);
    $r = $b->write('POST', "$url/resume", $body, $csrf);
    eq([409, 'stale'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
    foreach (['plan-ok' => [0, null], 'plan-lead' => [3, true]] as $text => [$open, $reason]) {
        $b->write('POST', "$url/messages", ['text' => $text], $csrf);
        $s = $idle();
        eq([$open, $reason !== null], [$s['team']['resume']['open'] ?? 0, isset($s['team']['resume']['reason'])]);
    }
    $r = $b->write('POST', "$url/resume", ['group' => $s['team']['resume']['group']], $csrf);
    eq([409, 'cannot_resume'], [$r['status'], json_decode($r['body'], true)['error']['code']]);
});

test('the runner never sees cookies or the CSRF token', function () {
    if (!mock_only('headers the runner received')) return;
    $b = signed_in();
    $b->write('PUT', '/api/personal/mcp/blender', ['enabled' => true]);
    $log = h_runner_log('personal');
    $e = end($log);
    eq('PUT', $e['method']);
    eq('/mcp/blender', $e['url']);
    foreach (['cookie', 'x-csrf-token', 'origin', 'authorization'] as $h) ok(!isset($e['headers'][$h]), "$h not passed");
});

test('routes outside the allowlist are refused', function () {
    $b = signed_in();
    $before = count(h_runner_log('personal'));
    foreach (['/api/personal/__log', '/api/personal/conversations/x/events', '/api/personal/../work/state', '/api/personal/state/', '/api/root/state', '/api/personal/conversations/a%2Fb'] as $p) {
        $r = $b->get($p);
        ok(in_array($r['status'], [400, 404], true), "$p gave {$r['status']}");
    }
    eq(405, $b->write('PUT', '/api/personal/state', [])['status']);
    eq(404, $b->write('POST', '/api/personal/__emit/x', ['event' => 'message'])['status']);
    eq($before, count(h_runner_log('personal')), 'runner untouched');
});

test('a category whose runner is down says so', function () {
    $r = signed_in()->get('/api/archive/state');
    eq(503, $r['status']);
    eq('runner_down', json_decode($r['body'], true)['error']['code']);
});

test('runner errors pass through with their status and body', function () {
    $b = signed_in();
    $r = $b->write('POST', '/api/personal/conversations', ['mode' => 'compare', 'participants' => [['provider' => 'claude', 'model' => 'auto', 'effort' => null]]]);
    eq(400, $r['status']);
    eq('too_few', json_decode($r['body'], true)['error']['code'], 'compare with one AI');
    ok(in_array($b->write('POST', '/api/personal/approvals/nope', ['allow' => true])['status'], [404, 409], true), 'unknown approval refused');
});

test('messages written while an AI answers wait, are taken back once, sent now, and held after a stop', function () {
    $b = signed_in();
    $csrf = json_decode($b->get('/api/session')['body'], true)['csrf'];
    $conv = json_decode($b->write('POST', '/api/personal/conversations', ['title' => 'Waiting'], $csrf)['body'], true);
    $base = "/api/personal/conversations/{$conv['id']}";
    $snap = fn () => json_decode($b->get($base)['body'], true);
    $say = fn (string $text, array $more) => $b->write('POST', "$base/messages", ['text' => $text, 'files' => []] + $more, $csrf);
    eq(202, $say('hang on', [])['status']);
    eq(409, $say('no when', [])['status'], 'without when: as before');
    $one = json_decode($say('one', ['when' => 'break'])['body'], true)['waiting'];
    $two = json_decode($say('two', ['when' => 'break'])['body'], true)['waiting'];
    eq(['one', 'two'], array_column($snap()['waiting'], 'text'));
    eq(403, $b->request('DELETE', "$base/waiting/{$one['id']}")['status'], 'needs the CSRF token');
    $del = $b->request('DELETE', "$base/waiting/{$one['id']}", ['headers' => ["X-CSRF-Token: $csrf"]]);
    eq([200, 'one'], [$del['status'], json_decode($del['body'], true)['waiting']['text']]);
    eq(404, $b->request('DELETE', "$base/waiting/{$one['id']}", ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(202, $b->write('POST', "$base/stop", [], $csrf)['status']);
    eq(['held'], array_column($snap()['waiting'], 'state'), 'a stop sends nothing');
    eq(202, $b->write('POST', "$base/waiting/{$two['id']}/send", [], $csrf)['status']);
    $s = $snap();
    eq([[], 1], [$s['waiting'], count(array_filter($s['messages'], fn ($m) => $m['text'] === 'two'))], 'sent once');
    eq(405, $b->get("$base/waiting/{$two['id']}/send")['status']);
});

test('approvals: allow once, then 409', function () {
    $b = signed_in();
    $csrf = $b->csrf();
    $conv = json_decode($b->write('POST', '/api/studio/conversations', ['title' => 'a'], $csrf)['body'], true);
    $b->write('POST', "/api/studio/conversations/{$conv['id']}/messages", ['text' => 'please approve {{approval:npm install}}'], $csrf);
    $approval = null;
    for ($i = 0; $i < 40 && !$approval; $i++) {
        usleep(50000);
        $snap = json_decode($b->get("/api/studio/conversations/{$conv['id']}")['body'], true);
        $approval = $snap['approvals'][0] ?? null;
    }
    ok($approval !== null, 'approval appeared');
    eq('allowed', json_decode($b->write('POST', "/api/studio/approvals/{$approval['id']}", ['allow' => true], $csrf)['body'], true)['state']);
    eq(409, $b->write('POST', "/api/studio/approvals/{$approval['id']}", ['allow' => false], $csrf)['status']);
});

test('the provider being down refuses the request but keeps the session', function () {
    $b = signed_in();
    $id = aiws_hash($b->cookies[AIWS_SESSION_COOKIE]);
    h_control(['mode' => 'userinfo_down']);
    h_sql("UPDATE sessions SET checked = " . (time() - 250) . " WHERE id = '$id'");
    eq(503, $b->get('/api/personal/state')['status']);
    ok(h_stream($b, '/live/personal/conversations/x/events', 3)['status'] !== 200, 'no new stream either');
    h_control([]);
    eq(200, $b->get('/api/personal/state')['status']);
});

test('a provider unreachable for too long ends the session, and the recheck job ends it too', function () {
    h_control([]);
    $b = new Browser();
    $b->signIn();
    $id = aiws_hash($b->cookies[AIWS_SESSION_COOKIE]);
    h_control(['mode' => 'userinfo_down']);
    h_sql("UPDATE sessions SET checked = " . (time() - 601) . " WHERE id = '$id'");
    eq(3, h_recheck(), 'the job ends it');
    h_recheck('--ack', $GLOBALS['h_recheck_out']);
    eq(401, $b->get('/api/personal/state')['status']);
    h_control([]);
});
