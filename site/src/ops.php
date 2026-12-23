<?php
declare(strict_types=1);

/**
 * The Server page: how the server is doing. The root helper aiws-opsd looks and decides what counts as a
 * problem; the site asks it over its socket and passes on only what it knows, field by field.
 */

const AIWS_OPS_TOOLS = ['programs', 'blender', 'craft', 'documents'];   // %TOOL in server/bin/aiws-opsd; a test keeps the two the same

/** One request to the root helper: one JSON line out, one JSON line back. */
function aiws_opsd(array $request): array
{
    $sock = @stream_socket_client('unix://' . aiws_config()['ops_socket'], $errno, $errstr, 5);
    if ($sock === false) throw new AiwsHttpError(503, 'ops_unavailable', 'The state of the server is not available: the status helper is not running.');
    stream_set_timeout($sock, 20);
    fwrite($sock, json_encode($request, JSON_UNESCAPED_SLASHES) . "\n");
    $line = stream_get_line($sock, 1048576, "\n");
    $meta = stream_get_meta_data($sock);
    fclose($sock);
    if ($line === false || $line === '') {
        throw new AiwsHttpError($meta['timed_out'] ? 504 : 502, 'ops_failed', $meta['timed_out'] ? 'The status helper did not answer in time.' : 'The status helper gave no answer.');
    }
    $answer = json_decode($line, true);
    if (!is_array($answer)) throw new AiwsHttpError(502, 'ops_failed', 'The status helper gave an unreadable answer.');
    if (($answer['ok'] ?? false) === true) return $answer;
    $code = is_string($answer['code'] ?? null) && preg_match('/^[a-z_]{1,32}$/D', $answer['code']) ? $answer['code'] : 'ops_failed';
    throw new AiwsHttpError($code === 'not_found' ? 404 : 502, $code, aiws_ops_text($answer['message'] ?? null) ?? 'The status helper refused the request.');
}

function aiws_ops_text(mixed $v, int $max = 400): ?string
{
    if (!is_string($v) || !mb_check_encoding($v, 'UTF-8')) return null;
    $v = trim((string) preg_replace('/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/u', ' ', $v));
    return $v === '' ? null : mb_substr($v, 0, $max);
}

/** The helper's document -> what the browser gets. Anything of the wrong kind becomes null; an unknown state is an error. */
function aiws_ops_status(array $d): array
{
    $text = aiws_ops_text(...);
    $num = fn(mixed $v): int|float|null => (is_int($v) || is_float($v)) && $v >= 0 ? $v : null;
    $bool = fn(mixed $v): bool => $v === true;
    $id = fn(mixed $v): ?string => is_string($v) && preg_match('/^[a-z][a-z0-9_-]{0,31}$/D', $v) ? $v : null;
    $one = function (mixed $v, array $of): string {
        if (!in_array($v, $of, true)) throw new AiwsHttpError(502, 'ops_failed', 'The status helper gave an unexpected answer.');
        return $v;
    };
    $list = fn(mixed $v, callable $f): array => is_array($v) ? array_map($f, array_values(array_filter(array_slice($v, 0, 100), 'is_array'))) : [];
    $good = fn(mixed $v): ?array => is_array($v) ? ['day' => $text($v['day'] ?? null, 10), 'finished' => $num($v['finished'] ?? null)] : null;
    $last = fn(mixed $v, string $size): ?array => is_array($v) ? $good($v) + ['started' => $num($v['started'] ?? null), 'ok' => $bool($v['ok'] ?? null),
        $size => $num($v[$size] ?? null), 'message' => $text($v['message'] ?? null)] : null;

    $s = is_array($d['server'] ?? null) ? $d['server'] : [];
    $out = [
        'ok' => true, 'at' => $num($d['at'] ?? null), 'installed' => $text($d['installed'] ?? null, 40), 'level' => $one($d['level'] ?? null, ['ok', 'attention', 'problem']),
        'notes' => $list($d['notes'] ?? null, fn($n) => ['level' => $one($n['level'] ?? null, ['attention', 'problem']), 'code' => $id($n['code'] ?? null), 'text' => $text($n['text'] ?? null, 1000)]),
        'server' => [],
        'tabs' => $list($d['tabs'] ?? null, fn($t) => ['id' => $id($t['id'] ?? null), 'state' => $one($t['state'] ?? null, ['running', 'stopped', 'failed', 'not answering']),
            'version' => $text($t['version'] ?? null, 40), 'current' => $bool($t['current'] ?? null), 'schema' => $num($t['schema'] ?? null), 'since' => $num($t['since'] ?? null),
            'memory' => $num($t['memory'] ?? null), 'memoryMax' => $num($t['memoryMax'] ?? null), 'tasks' => $num($t['tasks'] ?? null), 'busy' => $bool($t['busy'] ?? null), 'home' => null]),
        'services' => $list($d['services'] ?? null, fn($v) => ['id' => $id($v['id'] ?? null), 'title' => $text($v['title'] ?? null, 80), 'state' => $one($v['state'] ?? null, ['running', 'stopped', 'failed', 'off'])]),
        'tools' => $list($d['tools'] ?? null, fn($t) => ['id' => $one($t['id'] ?? null, AIWS_OPS_TOOLS), 'title' => $text($t['title'] ?? null, 80),
            'state' => $one($t['state'] ?? null, ['ok', 'missing', 'off', 'failed', 'working']), 'version' => $text($t['version'] ?? null, 40),
            'message' => $text($t['message'] ?? null), 'installable' => $bool($t['installable'] ?? null)]),
        'backup' => null, 'offsite' => null, 'upgrade' => null,
    ];
    foreach (['uptime', 'cpus', 'load1', 'memTotal', 'memUsed', 'diskTotal', 'diskFree'] as $k) $out['server'][$k] = $num($s[$k] ?? null);
    if (is_array($b = $d['backup'] ?? null)) {
        $l = $last($b['last'] ?? null, 'bytes');
        if ($l) $l += ['verified' => $bool($b['last']['verified'] ?? null), 'tabs' => $list($b['last']['tabs'] ?? null, fn($t) => ['id' => $text($t['id'] ?? null, 100),
            'ok' => $bool($t['ok'] ?? null), 'bytes' => $num($t['bytes'] ?? null), 'message' => $text($t['message'] ?? null)])];
        $out['backup'] = ['last' => $l, 'lastGood' => $good($b['lastGood'] ?? null), 'days' => $num($b['days'] ?? null), 'freeBytes' => $num($b['freeBytes'] ?? null), 'running' => $bool($b['running'] ?? null)];
    }
    if (is_array($o = $d['offsite'] ?? null)) {
        $out['offsite'] = ['configured' => $bool($o['configured'] ?? null), 'to' => $text($o['to'] ?? null, 100), 'last' => $last($o['last'] ?? null, 'sentBytes'),
            'lastGood' => $good($o['lastGood'] ?? null), 'running' => $bool($o['running'] ?? null)];
    }
    if (is_array($u = $d['upgrade'] ?? null)) {
        $out['upgrade'] = ['from' => $text($u['from'] ?? null, 40), 'to' => $text($u['to'] ?? null, 40), 'at' => $num($u['at'] ?? null), 'ok' => $bool($u['ok'] ?? null), 'message' => $text($u['message'] ?? null)];
    }
    return $out;
}

/** /api/account/server…: GET (the state), POST /backup, POST /tools/:id (with password sign-in, a recent re-authentication). */
function aiws_api_server(string $rest): never
{
    $session = aiws_session_require();
    $method = aiws_method();
    if ($rest === '') {
        if ($method !== 'GET') throw new AiwsHttpError(405, 'method', 'Method not allowed.');
        aiws_json(200, aiws_ops_status(aiws_opsd(['op' => 'status'])));
    }
    $tool = str_starts_with($rest, '/tools/') ? substr($rest, 7) : null;
    if ($rest !== '/backup' && !in_array($tool, AIWS_OPS_TOOLS, true)) throw new AiwsHttpError(404, 'not_found', 'Not found.');
    if ($method !== 'POST') throw new AiwsHttpError(405, 'method', 'Method not allowed.');
    aiws_csrf_require($session);
    if ($tool !== null) aiws_reauth_require($session);
    aiws_opsd($tool === null ? ['op' => 'backup'] : ['op' => 'tool', 'id' => $tool]);
    aiws_json(202, ['ok' => true]);
}
