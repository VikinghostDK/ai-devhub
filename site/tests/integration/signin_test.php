<?php
declare(strict_types=1);

suite('sign-in');

function session_count(): int
{
    return (int) h_sql('SELECT COUNT(*) FROM sessions');
}

/** Starts a sign-in and fetches a code from the provider, without finishing. */
function begin_login(Browser $b, string $return = '/chat'): array
{
    $start = $b->get('/login?return=' . rawurlencode($return));
    $auth = $b->get($start['location']);
    parse_str((string) parse_url((string) $auth['location'], PHP_URL_QUERY), $q);
    return ['start' => $start, 'callback' => $auth['location'], 'code' => $q['code'] ?? null, 'state' => $q['state'] ?? null];
}

/** True when the browser ended up without a session. */
function refused(Browser $b, array $r): void
{
    eq(400, $r['status'], 'callback status');
    ok(!isset($b->cookies[AIWS_SESSION_COOKIE]), 'no session cookie');
    eq(401, $b->get('/api/session')['status'], 'no session');
}

test('the landing page is public, says nothing and keeps search engines away', function () {
    h_control([]);
    $r = (new Browser())->get('/');
    eq(200, $r['status']);
    contains('noindex', $r['headers']['x-robots-tag'][0] ?? '');
    contains('<meta name="robots" content="noindex, nofollow">', $r['body']);
    contains('href="/login"', $r['body']);
    eq("User-agent: *\nDisallow: /\n", (new Browser())->get('/robots.txt')['body']);
});

test('pages carry a strict CSP and no inline script', function () {
    $r = (new Browser())->get('/');
    $csp = $r['headers']['content-security-policy'][0] ?? '';
    foreach (["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "require-trusted-types-for 'script'"] as $part) contains($part, $csp);
    ok(!str_contains($csp, 'unsafe-inline') && !str_contains($csp, 'unsafe-eval'), 'no unsafe-*');
    ok(preg_match('/<script(?![^>]*\ssrc=)/', $r['body']) === 0, 'no inline script');
    ok(preg_match('/\son[a-z]+=|style=/i', $r['body']) === 0, 'no inline handlers or styles');
});

test('the chat page sends signed-out visitors to sign in, keeping a safe return', function () {
    $r = (new Browser())->get('/chat?c=work');
    eq(302, $r['status']);
    eq('/login?return=' . rawurlencode('/chat?c=work'), $r['location']);
});

test('a full sign-in: PKCE, state, nonce, cookie flags, return path', function () {
    h_control([]);
    $b = new Browser();
    $start = $b->get('/login?return=' . rawurlencode('/chat?c=work'));
    eq(302, $start['status']);
    $loc = $start['location'];
    ok(str_starts_with($loc, h()['issuer'] . '/oauth/authorize.php?'), 'goes to the provider');
    parse_str((string) parse_url($loc, PHP_URL_QUERY), $q);
    eq('code', $q['response_type']);
    eq('aiws-test', $q['client_id']);
    eq(h()['url'] . '/auth/callback', $q['redirect_uri']);
    eq('S256', $q['code_challenge_method']);
    ok(strlen($q['state']) >= 43 && strlen($q['nonce']) >= 43, 'random state and nonce');
    $login = implode("\n", $b->setCookies);
    contains('__Host-aiws_login=', $login);
    $cb = $b->get($b->get($loc)['location']);
    eq(302, $cb['status']);
    eq('/chat?c=work', $cb['location']);
    $set = implode("\n", array_filter($b->setCookies, fn($c) => str_starts_with($c, '__Host-aiws=')));
    foreach (['secure', 'httponly', 'samesite=lax', 'path=/'] as $flag) contains($flag, strtolower($set), 'session cookie');
    ok(stripos($set, 'domain=') === false, 'no Domain on a __Host- cookie');
    $s = json_decode($b->get('/api/session')['body'], true);
    eq('7', $s['user']['sub']);
    eq('personal', $s['user']['name']);
    eq(['work', 'personal', 'studio', 'archive'], array_column($s['categories'], 'id'), 'the registry, in its order');
    eq(['id', 'title', 'label', 'icon', 'order'], array_keys($s['categories'][0]));
    eq(200, $b->get('/chat')['status']);
    eq(302, $b->get('/')['status'], 'signed in: landing goes to chat');
});

test('wrong state is refused', function () {
    h_control([]);
    $b = new Browser();
    $l = begin_login($b);
    refused($b, $b->get('/auth/callback?' . http_build_query(['code' => $l['code'], 'state' => aiws_random(32)])));
});

test('a state started in another browser is refused (login CSRF)', function () {
    h_control([]);
    $attacker = new Browser();
    $l = begin_login($attacker);
    $victim = new Browser();
    refused($victim, $victim->get($l['callback']));
    refused($attacker, $attacker->get($l['callback'])); // the state is used up too
});

test('a reused code is refused, at the site and at the provider', function () {
    h_control([]);
    $b = new Browser();
    $l = begin_login($b);
    eq(302, $b->get($l['callback'])['status']);
    $b2 = new Browser();
    $b2->cookies = $b->cookies;
    unset($b2->cookies[AIWS_SESSION_COOKIE]);
    refused($b2, $b2->get($l['callback']));
    // The same code with a fresh state of this browser: the provider sees the code again, and the PKCE verifier differs.
    $c = new Browser();
    $fresh = begin_login($c);
    refused($c, $c->get('/auth/callback?' . http_build_query(['code' => $l['code'], 'state' => $fresh['state']])));
});

$tokenAttacks = [
    'wrong nonce' => 'wrong_nonce', 'missing nonce' => 'no_nonce', 'wrong audience' => 'wrong_aud', 'wrong issuer' => 'wrong_iss',
    'expired token' => 'expired', 'bad signature' => 'bad_sig', 'signed by another key' => 'other_key', 'alg none' => 'alg_none',
    'HS256 with the public key as secret' => 'hs256', 'unknown key id' => 'unknown_kid',
];
foreach ($tokenAttacks as $name => $mode) {
    test("ID token attack refused: $name", function () use ($mode) {
        h_control(['mode' => $mode]);
        $before = session_count();
        $b = new Browser();
        refused($b, $b->signIn());
        eq($before, session_count(), 'no session row');
        h_control([]);
    });
}

test('the provider saying no (access_denied) ends in a refusal, not a session', function () {
    h_control(['deny' => true]);
    $b = new Browser();
    refused($b, $b->signIn());
    h_control([]);
});

test('userinfo refusing right after the token exchange ends in a refusal', function () {
    h_control(['revoked' => true]);
    $b = new Browser();
    refused($b, $b->signIn());
    h_control([]);
});

test('no open redirect after sign-in', function () {
    h_control([]);
    foreach (['//evil.example', 'https://evil.example/', '/\\evil.example', '/%2F%2Fevil.example', 'javascript:alert(1)', "/chat\r\nX: y"] as $bad) {
        $b = new Browser();
        $cb = $b->signIn($bad);
        eq(302, $cb['status']);
        eq('/chat', $cb['location'], 'return for ' . json_encode($bad));
    }
    $b = new Browser();
    $b->signIn();
    eq('/chat', $b->get('/login?return=' . rawurlencode('//evil.example'))['location'], 'signed in already');
});

test('a callback with no sign-in in progress, or garbage, is refused', function () {
    $b = new Browser();
    refused($b, $b->get('/auth/callback'));
    refused($b, $b->get('/auth/callback?state[]=x&code[]=y'));
    refused($b, $b->get('/auth/callback?state=' . str_repeat('a', 500)));
});

test('a forged session cookie is not a session', function () {
    $b = new Browser();
    $b->cookies[AIWS_SESSION_COOKIE] = aiws_random(32);
    eq(401, $b->get('/api/session')['status']);
    $b->cookies[AIWS_SESSION_COOKIE] = "' OR 1=1 --";
    eq(401, $b->get('/api/session')['status']);
});

test('sign-out needs the CSRF token and ends the session', function () {
    h_control([]);
    $b = new Browser();
    $b->signIn();
    $csrf = $b->csrf();
    eq(403, $b->request('POST', '/logout')['status'], 'without token');
    eq(200, $b->get('/api/session')['status'], 'still signed in');
    $cookie = $b->cookies[AIWS_SESSION_COOKIE];
    eq(200, $b->request('POST', '/logout', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(401, $b->get('/api/session')['status']);
    $replay = new Browser();
    $replay->cookies[AIWS_SESSION_COOKIE] = $cookie;
    eq(401, $replay->get('/api/session')['status'], 'the old cookie is dead');
});

test('the access token expiring ends the session', function () {
    h_control([]);
    $b = new Browser();
    $b->signIn();
    $id = aiws_hash($b->cookies[AIWS_SESSION_COOKIE]);
    h_sql("UPDATE sessions SET token_expires = " . (time() - 1) . " WHERE id = '$id'");
    eq(401, $b->get('/api/session')['status']);
});

test('X-Forwarded-Proto from anyone but the proxy does not switch on HSTS', function () {
    // Plain HTTP underneath (the harness otherwise stands in for TLS), a spoofed header on top.
    $r = (new Browser())->get('/', ['headers' => ['X-Test-Plain-Http: 1', 'X-Forwarded-Proto: https', 'X-Forwarded-For: 1.2.3.4']]);
    ok(!isset($r['headers']['strict-transport-security']), 'no HSTS from a spoofed header');
    ok(isset((new Browser())->get('/')['headers']['strict-transport-security']), 'HSTS over HTTPS');
});

/** A silent renewal, as the page starts it: returns the callback's response. */
function renew(Browser $b, string $return = '/chat'): array
{
    $start = $b->get('/login?prompt=none&return=' . rawurlencode($return));
    eq(302, $start['status'], 'renewal starts');
    return $b->get($b->get($start['location'])['location']);
}

test('a renewal keeps the CSRF token, so the other open tabs keep working', function () {
    h_control([]);
    $b = new Browser();
    eq(302, $b->get(begin_login($b)['callback'])['status']);
    $csrf = $b->csrf();
    $cookie = $b->cookies[AIWS_SESSION_COOKIE];
    $n = session_count();
    eq(302, renew($b, '/chat?c=archive')['status'], 'renewed');
    ok($cookie !== $b->cookies[AIWS_SESSION_COOKIE], 'a new session');
    eq($n, session_count(), 'the old session is gone');
    eq($csrf, $b->csrf(), 'the same CSRF token');
    // A tab that still holds the token from before the renewal can write.
    eq(200, $b->request('POST', '/logout', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
});

test('a sign-in after signing out gets a new CSRF token', function () {
    h_control([]);
    $b = new Browser();
    eq(302, $b->get(begin_login($b)['callback'])['status']);
    $csrf = $b->csrf();
    eq(200, $b->request('POST', '/logout', ['headers' => ["X-CSRF-Token: $csrf"]])['status']);
    eq(302, $b->get(begin_login($b)['callback'])['status']);
    ok($csrf !== $b->csrf(), 'a new token');
});

test('two tabs renewing at the same moment both finish', function () {
    h_control([]);
    $b = new Browser();
    eq(302, $b->get(begin_login($b)['callback'])['status']);
    $csrf = $b->csrf();
    $n = session_count();
    // Both tabs start before either comes back.
    $one = $b->get($b->get('/login?prompt=none&return=%2Fchat%3Fc%3Dpersonal')['location'])['location'];
    $two = $b->get($b->get('/login?prompt=none&return=%2Fchat%3Fc%3Dwork')['location'])['location'];
    $r1 = $b->get($one);
    eq(302, $r1['status'], 'the first tab');
    eq('/chat?c=personal', $r1['location']);
    $r2 = $b->get($two);
    eq(302, $r2['status'], 'the second tab');
    eq('/chat?c=work', $r2['location']);
    eq($n, session_count(), 'still one session for this browser');
    eq($csrf, $b->csrf(), 'the same CSRF token');
    ok(!isset($b->cookies['__Host-aiws_login']) || $b->cookies['__Host-aiws_login'] === '', 'the sign-in cookie is gone once both are back');
});
