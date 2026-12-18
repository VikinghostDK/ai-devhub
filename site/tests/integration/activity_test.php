<?php
declare(strict_types=1);

suite('activity across categories');

function activity_browser(): Browser
{
    static $b = null;
    if ($b && $b->get('/api/session')['status'] === 200) return $b;
    h_control([]);
    $b = new Browser();
    $b->signIn();
    return $b;
}

function activity_get(Browser $b): array
{
    $r = $b->get('/api/activity');
    eq(200, $r['status'], 'GET /api/activity');
    return json_decode($r['body'], true)['activity'];
}

test('signed out: 401, and no runner is asked', function () {
    $before = count(h_runner_log('work'));
    $r = (new Browser())->get('/api/activity');
    eq(401, $r['status']);
    eq('signed_out', json_decode($r['body'], true)['error']['code']);
    eq($before, count(h_runner_log('work')));
});

test('every category is there, a stopped runner (archive) as an empty list', function () {
    $a = activity_get(activity_browser());
    eq(['work', 'personal', 'studio', 'archive'], array_keys($a), 'every tab of the registry, in its order');
    eq([], $a['archive']);
});

test('a running answer shows as working, a pending approval as waiting, each in its own category', function () {
    if (!mock_only('the mock runner scripts "slow" and "approve"')) return;
    $b = activity_browser();
    $work = json_decode($b->write('POST', '/api/work/conversations', ['title' => 'Busy one'])['body'], true);
    $b->write('POST', "/api/work/conversations/{$work['id']}/messages", ['text' => 'slow please']);
    $gos = json_decode($b->write('POST', '/api/studio/conversations', ['title' => 'Asks first'])['body'], true);
    $b->write('POST', "/api/studio/conversations/{$gos['id']}/messages", ['text' => 'approve this']);
    usleep(600000);
    $a = activity_get($b);
    $w = array_values(array_filter($a['work'], fn($x) => $x['id'] === $work['id']));
    $g = array_values(array_filter($a['studio'], fn($x) => $x['id'] === $gos['id']));
    eq(1, count($w), 'work has it');
    eq('working', $w[0]['state']);
    eq('Busy one', $w[0]['title']);
    ok(is_int($w[0]['since']), 'since is a number');
    ok(is_array($w[0]['members']), 'members (team mode names) is a list');
    eq(1, count($g), 'studio has it');
    eq('waiting', $g[0]['state']);
    ok(!in_array($work['id'], array_column($a['personal'], 'id'), true), 'nothing leaks into personal');
    $b->write('POST', "/api/work/conversations/{$work['id']}/stop", []);
});

test('a runner that hangs gives an empty list within the deadline; the others still answer', function () {
    if (!mock_only('the mock runner can be told to hang')) return;
    $b = activity_browser();
    $slow = h()['dir'] . '/fs/work/.activity-slow';
    touch($slow);
    try {
        $t = microtime(true);
        $a = activity_get($b);
        $took = microtime(true) - $t;
        ok($took < 3.0, 'answered in ' . round($took, 2) . ' s');
        eq([], $a['work']);
        eq(['work', 'personal', 'studio', 'archive'], array_keys($a), 'every tab of the registry, in its order');
    } finally {
        unlink($slow);
    }
});

test('only GET', function () {
    $b = activity_browser();
    $r = $b->write('POST', '/api/activity', []);
    eq(405, $r['status']);
});
