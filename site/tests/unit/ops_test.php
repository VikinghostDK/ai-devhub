<?php
declare(strict_types=1);

suite('server page');

function ops_doc(array $changes = []): array
{
    return array_replace(['ok' => true, 'at' => 1800000000, 'installed' => '1.8.0', 'level' => 'ok', 'notes' => [],
        'server' => ['uptime' => 5, 'cpus' => 2, 'load1' => 0.5, 'memTotal' => 10, 'memUsed' => 4, 'diskTotal' => 100, 'diskFree' => 50],
        'tabs' => [['id' => 'work', 'state' => 'running', 'version' => '1.8.0', 'current' => true, 'schema' => 14, 'since' => 1, 'memory' => 2, 'memoryMax' => 3, 'tasks' => 4, 'busy' => false, 'home' => null]],
        'services' => [['id' => 'nginx', 'title' => 'Web server', 'state' => 'running']],
        'tools' => [['id' => 'blender', 'title' => 'Blender', 'state' => 'off', 'version' => null, 'message' => null, 'installable' => true]],
        'backup' => null, 'offsite' => null, 'upgrade' => null], $changes);
}

test('a good answer passes through as it is', function () {
    eq(ops_doc(), aiws_ops_status(ops_doc()));
});

test('unknown fields stay behind, values of the wrong kind become null', function () {
    $o = aiws_ops_status(ops_doc(['secret' => 'x', 'server' => ['uptime' => 'long', 'cpus' => -1, 'host' => 'name'], 'installed' => ['x'],
        'backup' => ['last' => ['day' => '2026-12-01', 'finished' => 'now', 'ok' => 'yes', 'bytes' => 7, 'path' => '/x', 'message' => "two\nlines", 'tabs' => [['id' => 'work', 'ok' => true, 'x' => 1], 'odd']], 'lastGood' => 3, 'running' => 1],
        'offsite' => 'no', 'upgrade' => ['from' => '1.7.0', 'ok' => true]]));
    ok(!isset($o['secret']) && !array_key_exists('host', $o['server']), 'only known fields');
    eq([null, null, null], [$o['server']['uptime'], $o['server']['cpus'], $o['installed']]);
    eq(['last' => ['day' => '2026-12-01', 'finished' => null, 'started' => null, 'ok' => false, 'bytes' => 7, 'message' => 'two lines', 'verified' => false,
        'tabs' => [['id' => 'work', 'ok' => true, 'bytes' => null, 'message' => null]]], 'lastGood' => null, 'days' => null, 'freeBytes' => null, 'running' => false], $o['backup']);
    eq(null, $o['offsite']);
    eq(['from' => '1.7.0', 'to' => null, 'at' => null, 'ok' => true, 'message' => null], $o['upgrade']);
});

test('an unknown level, state or tool is an error, not something to show', function () {
    foreach ([['level' => 'fine'], ['tabs' => [['id' => 'work', 'state' => 'asleep']]], ['tools' => [['id' => 'other', 'state' => 'ok']]], ['services' => [['id' => 'x']]], ['notes' => [['level' => 'ok', 'text' => 'x']]]] as $bad) {
        try { aiws_ops_status(ops_doc($bad)); ok(false, json_encode($bad)); }
        catch (AiwsHttpError $e) { eq([502, 'ops_failed'], [$e->status, $e->errorCode]); }
    }
});

test('the tools are the root helper\'s, word for word', function () {
    $opsd = (string) file_get_contents(dirname(__DIR__, 3) . '/server/bin/aiws-opsd');
    ok(preg_match('/%TOOL = map \{[^}]*\} qw\(([^)]*)\)/', $opsd, $m) === 1, 'the helper has its list');
    eq(preg_split('/\s+/', trim($m[1])), AIWS_OPS_TOOLS);
});
