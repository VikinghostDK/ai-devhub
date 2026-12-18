<?php
declare(strict_types=1);

suite('live stream');

function new_conversation(Browser $b, string $cat = 'personal'): string
{
    return json_decode($b->write('POST', "/api/$cat/conversations", ['title' => 'live'])['body'], true)['id'];
}

function fresh_user(): Browser
{
    h_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

test('the live stream of a category without a session is refused, and the runner is never asked', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $before = count(h_runner_log('personal'));
    $anon = new Browser();
    $r = h_stream($anon, "/live/personal/conversations/$id/events", 3);
    eq(401, $r['status']);
    eq([], $r['events']);
    $forged = new Browser();
    $forged->cookies[AIWS_SESSION_COOKIE] = aiws_random(32);
    eq(401, h_stream($forged, "/live/personal/conversations/$id/events", 3)['status']);
    eq($before, count(h_runner_log('personal')), 'runner untouched');
});

test('only the exact stream shape is served', function () {
    $b = fresh_user();
    foreach (['/live/root/conversations/x/events', '/live/personal/conversations/x/events/', '/live/personal/conversations/../events',
              '/live/personal/state', '/live/personal/conversations/x/events?after=1;x', '/live/personal/conversations/x/events?after=1&q=2'] as $p) {
        $r = h_stream($b, $p, 3);
        ok(in_array($r['status'], [400, 403, 404], true), "$p gave {$r['status']}");
    }
});

test('events reach the browser unbuffered, in order, resumable with ?after and Last-Event-ID', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $b->write('POST', "/api/personal/conversations/$id/messages", ['text' => 'slow {{hang}}']);
    $r = h_stream($b, "/live/personal/conversations/$id/events", 6, function ($e, $all) {
        return count(array_filter($all, fn($x) => isset($x['event']))) < 2;
    });
    eq(200, $r['status']);
    contains('text/event-stream', $r['type']);
    $ev = array_values(array_filter($r['events'], fn($x) => isset($x['event'])));
    ok(count($ev) >= 2, 'got events');
    ok($ev[0]['t'] < 1.0, 'first event after ' . round($ev[0]['t'], 2) . ' s');
    // A message is emitted while the stream is open; it must arrive at once, not when a buffer fills.
    $seen = null;
    $r2 = h_stream($b, "/live/personal/conversations/$id/events?after=" . end($ev)['id'], 5, function ($e) use (&$seen, $b, $id) {
        if ($seen === null && !isset($e['event'])) { // the stream's first non-event block: ": open" (mock) or "retry:" (runner)
            $seen = microtime(true);
            $b->write('POST', "/api/personal/conversations/$id/stop", []);
            return true;
        }
        if (isset($e['event']) && $seen === null) return true; // replayed history, before the stream is live
        if (isset($e['event']) && ($e['event'] === 'message' || $e['event'] === 'conversation')) { $seen = microtime(true) - $seen; return false; }
        return true;
    });
    ok(is_float($seen) && $seen < 1.0, 'live event delay ' . var_export($seen, true));
    $ids = array_map(fn($e) => (int) $e['id'], array_filter($r2['events'], fn($x) => isset($x['id'])));
    ok(min($ids) > (int) end($ev)['id'], 'resumed after the cursor');
    $r3 = h_stream($b, "/live/personal/conversations/$id/events", 3, fn($e) => !isset($e['event']), ['Last-Event-ID: ' . end($ev)['id']]);
    $first = array_values(array_filter($r3['events'], fn($x) => isset($x['id'])))[0] ?? null;
    ok($first && (int) $first['id'] > (int) end($ev)['id'], 'Last-Event-ID passed to the runner');
    $log = h_runner_log('personal');
    $streams = array_values(array_filter($log, fn($e) => str_contains($e['url'], '/events')));
    $e = end($streams);
    ok(!isset($e['headers']['cookie']), 'no cookie to the runner');
});

test('keep-alive comments pass through', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $r = h_stream($b, "/live/personal/conversations/$id/events", h_real() ? 17 : 2.5);
    ok(count(array_filter($r['events'], fn($e) => $e['raw'] === ': keepalive')) >= 1, 'keepalive seen');
});

test('a withdrawn permission ends access, live streams included, well within 5 minutes', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $sid = aiws_hash($b->cookies[AIWS_SESSION_COOKIE]);
    $state = ['cut' => null];
    $r = h_stream($b, "/live/personal/conversations/$id/events", 20, function ($e) use (&$state, $sid) {
        if ($state['cut'] === null && !isset($e['event'])) {
            // The provider withdraws the permission. Four minutes pass (the recheck interval), then the timer runs.
            h_control(['revoked' => true]);
            h_sql("UPDATE sessions SET checked = checked - 240 WHERE id = '$sid'");
            eq(3, h_recheck(), 'recheck reports an ended session');
            $n = $GLOBALS['h_recheck_out'];
            eq(3, h_recheck(), 'not acknowledged yet (as after a failed reload): reported again');
            h_nginx_reload();
            eq(0, h_recheck('--ack', $n), 'acknowledged after the reload');
            $state['cut'] = microtime(true);
        }
        return true;
    });
    ok($state['cut'] !== null, 'stream opened');
    $after = microtime(true) - $state['cut'];
    ok($after < 6, 'stream closed ' . round($after, 1) . ' s after the reload (worker_shutdown_timeout is 3 s in the test)');
    eq('0', h_sql("SELECT COUNT(*) FROM sessions WHERE id = '$sid'"), 'session gone');
    eq(401, h_stream($b, "/live/personal/conversations/$id/events", 3)['status'], 'reconnect refused');
    eq(401, $b->get('/api/personal/state')['status'], 'API refused');
    eq(0, h_recheck(), 'nothing new to cut');
    h_control([]);
});

test('a withdrawn permission is also noticed by the next request after four minutes', function () {
    $b = fresh_user();
    $sid = aiws_hash($b->cookies[AIWS_SESSION_COOKIE]);
    h_control(['revoked' => true]);
    eq(200, $b->get('/api/personal/state')['status'], 'not yet due');
    h_sql("UPDATE sessions SET checked = checked - 240 WHERE id = '$sid'");
    eq(401, $b->get('/api/personal/state')['status'], 'due: refused');
    h_control([]);
});

suite('files');

test('a 50 MB upload streams through a PHP worker limited to 16 MB', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $file = h()['dir'] . '/big.bin';
    $fh = fopen($file, 'wb');
    $block = random_bytes(1048576);
    for ($i = 0; $i < 50; $i++) fwrite($fh, $block);
    fclose($fh);
    $name = 'Big file ø.bin';
    $r = $b->request('POST', "/api/personal/conversations/$id/files", ['file' => $file, 'timeout' => 120, 'headers' => [
        'Content-Type: application/octet-stream', 'X-Filename: ' . rawurlencode($name), 'X-CSRF-Token: ' . $b->csrf(),
    ]]);
    eq(200, $r['status'], $r['body']);
    $ref = json_decode($r['body'], true);
    eq($name, $ref['name']);
    eq(52428800, $ref['size']);
    if (h_real()) {
        $back = $b->get('/api/personal/files/' . $ref['id'], ['timeout' => 120]);
        eq(hash_file('sha256', $file), hash('sha256', $back['body']), 'bytes arrived intact (read back)');
    } else {
        $log = h_runner_log('personal');
        $up = end($log);
        eq(hash_file('sha256', $file), $up['sha256'], 'bytes arrived intact');
        eq('1.0', $up['httpVersion']);
        eq('52428800', $up['headers']['content-length']);
    }
});

test('51 MB is refused by nginx before PHP', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $file = h()['dir'] . '/big.bin';
    $fh = fopen($file, 'ab');
    fwrite($fh, str_repeat('x', 1048576));
    fclose($fh);
    $before = count(h_runner_log('personal'));
    $r = $b->request('POST', "/api/personal/conversations/$id/files", ['file' => $file, 'timeout' => 120, 'headers' => [
        'Content-Type: application/octet-stream', 'X-Filename: big.bin', 'X-CSRF-Token: ' . $b->csrf(),
    ]]);
    eq(413, $r['status']);
    eq($before, count(h_runner_log('personal')));
    unlink($file);
});

test('uploads need the CSRF token and a proper file name', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $base = ['body' => 'hello', 'headers' => ['Content-Type: text/plain']];
    eq(403, $b->request('POST', "/api/personal/conversations/$id/files", $base + ['headers' => ['Content-Type: text/plain', 'X-Filename: a.txt']])['status']);
    eq(400, $b->request('POST', "/api/personal/conversations/$id/files", ['body' => 'hello', 'headers' => ['Content-Type: text/plain', 'X-CSRF-Token: ' . $b->csrf(), "X-Filename: a b\"c"]])['status']);
});

test('downloads: raster images inline, everything else as an attachment, always nosniff and sandboxed', function () {
    $b = fresh_user();
    $id = new_conversation($b);
    $csrf = $b->csrf();
    $up = fn($name, $type, $body) => json_decode($b->request('POST', "/api/personal/conversations/$id/files", ['body' => $body, 'headers' => [
        "Content-Type: $type", 'X-Filename: ' . rawurlencode($name), "X-CSRF-Token: $csrf"]])['body'], true);
    $png = $up('p.png', 'image/png', h_png());
    $html = $up('x.html', 'text/html', '<script>alert(1)</script>');
    $svg = $up('x.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    $r = $b->get("/api/personal/files/{$png['id']}");
    eq(200, $r['status']);
    eq('image/png', $r['headers']['content-type'][0]);
    ok(str_starts_with($r['headers']['content-disposition'][0], 'inline'), 'png inline');
    foreach ([$html, $svg] as $f) {
        $r = $b->get("/api/personal/files/{$f['id']}");
        ok(str_starts_with($r['headers']['content-disposition'][0], 'attachment'), "{$f['mime']} as attachment");
        eq('nosniff', $r['headers']['x-content-type-options'][0]);
        contains('sandbox', $r['headers']['content-security-policy'][0]);
        contains('no-store', $r['headers']['cache-control'][0], 'never reused from the cache after sign-out');
    }
    contains('no-store', $b->get("/api/personal/files/{$png['id']}")['headers']['cache-control'][0], 'images too');
    eq(404, $b->get('/api/personal/files/nope')['status']);
    eq(401, (new Browser())->get("/api/personal/files/{$png['id']}")['status'], 'no session, no file');
});
