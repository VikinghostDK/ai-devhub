<?php
declare(strict_types=1);

suite('session rules');

/** The single sign-on settings for one test: the rules below are oidc's. */
function oidc_rules(callable $fn): callable
{
    return function () use ($fn) {
        unset($GLOBALS['aiws_test_config']);
        $GLOBALS['aiws_test_config'] = array_merge(aiws_config(), ['auth' => 'oidc', 'session_idle' => 8 * 3600, 'session_max' => 12 * 3600]);
        try { $fn(); } finally { unset($GLOBALS['aiws_test_config']); }
    };
}

function session_row(array $over = []): array
{
    $now = 1_000_000;
    return array_merge(['id' => 'h', 'sub' => '7', 'name' => 'personal', 'access_token' => 't', 'token_expires' => $now + 3000,
        'csrf' => 'c', 'created' => $now - 100, 'seen' => $now - 10, 'checked' => $now - 10], $over);
}

$never = function (): array { throw new AssertionFailed('userinfo should not be called'); };

test('a fresh session passes without asking the provider', oidc_rules(function () use ($never) {
    eq('ok', aiws_session_evaluate(session_row(), 1_000_000, $never)['verdict']);
}));

test('a session due for a recheck asks userinfo and passes when the subject matches', oidc_rules(function () {
    $calls = 0;
    $r = aiws_session_evaluate(session_row(['checked' => 1_000_000 - 240]), 1_000_000, function ($t) use (&$calls) {
        $calls++;
        eq('t', $t);
        return ['status' => 200, 'claims' => ['sub' => '7']];
    });
    eq('checked', $r['verdict']);
    eq(1, $calls);
}));

test('withdrawn permission (401 from userinfo) ends the session', oidc_rules(function () {
    $r = aiws_session_evaluate(session_row(['checked' => 0]), 1_000_000, fn() => ['status' => 401, 'claims' => null]);
    eq('end', $r['verdict']);
}));

test('another subject from userinfo ends the session', oidc_rules(function () {
    $r = aiws_session_evaluate(session_row(['checked' => 0]), 1_000_000, fn() => ['status' => 200, 'claims' => ['sub' => '8']]);
    eq('end', $r['verdict']);
}));

test('a sign-on provider that cannot be reached ends the session after a fixed time', oidc_rules(function () {
    $down = fn() => ['status' => 0, 'claims' => null];
    throws(fn() => aiws_session_evaluate(session_row(['checked' => 1_000_000 - 590]), 1_000_000, $down), AiwsHttpError::class);
    eq('end', aiws_session_evaluate(session_row(['checked' => 1_000_000 - 600]), 1_000_000, $down)['verdict']);
    eq('end', aiws_session_evaluate(session_row(['checked' => 1_000_000 - 900]), 1_000_000, fn() => ['status' => 502, 'claims' => null])['verdict']);
}));

test('provider trouble refuses the request but keeps the session', oidc_rules(function () {
    throws(fn() => aiws_session_evaluate(session_row(['checked' => 1_000_000 - 250]), 1_000_000, fn() => ['status' => 0, 'claims' => null]), AiwsHttpError::class);
    throws(fn() => aiws_session_evaluate(session_row(['checked' => 1_000_000 - 250]), 1_000_000, fn() => ['status' => 502, 'claims' => null]), AiwsHttpError::class);
}));

test('expired access token, idle and too old sessions end without asking', oidc_rules(function () use ($never) {
    eq('end', aiws_session_evaluate(session_row(['token_expires' => 1_000_000]), 1_000_000, $never)['verdict']);
    eq('end', aiws_session_evaluate(session_row(['seen' => 1_000_000 - 8 * 3600 - 1]), 1_000_000, $never)['verdict']);
    eq('end', aiws_session_evaluate(session_row(['created' => 1_000_000 - 12 * 3600 - 1]), 1_000_000, $never)['verdict']);
}));

test('the production numbers end access within five minutes of a withdrawal', oidc_rules(function () {
    // recheck interval + recheck timer period + nginx worker_shutdown_timeout
    $server = dirname(__DIR__, 3) . '/server';
    ok(preg_match('/^OnUnitActiveSec=(\d+)s$/m', (string) file_get_contents("$server/systemd/aiws-recheck.timer"), $t) === 1, 'timer period');
    ok(preg_match('/worker_shutdown_timeout\s+(\d+)s/', (string) file_get_contents("$server/install.sh"), $m) === 1, 'shutdown timeout');
    $total = aiws_config()['recheck_seconds'] + (int) $t[1] + (int) $m[1];
    ok($total < 300, "worst case is $total s");
}));
