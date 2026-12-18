<?php
declare(strict_types=1);

suite('password sign-in');

const PW = 'a long and fine password';
const PW_NAME = 'owner';

/** Password mode, no account, no throttle, no sessions: a clean start for the next test. */
function pw_fresh(): void
{
    h_config(['auth' => 'password']);
    (new Browser())->get('/login');                        // the first request makes the tables
    h_sql('DELETE FROM account; DELETE FROM recovery_codes; DELETE FROM setup_tokens; DELETE FROM throttle; DELETE FROM sessions;');
}

function pw_unthrottle(): void
{
    h_sql('DELETE FROM throttle;');
}

/** The root command, as root, against the test's settings. */
function pw_cli(string $name, array $args = [], ?string $stdin = null): array
{
    $cmd = array_merge([h()['site'] . '/bin/' . $name], $args);
    $p = proc_open($cmd, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, ['AIWS_SITE_CONFIG' => h()['dir'] . '/site.php', 'PATH' => getenv('PATH')]);
    if ($stdin !== null) fwrite($pipes[0], $stdin);
    fclose($pipes[0]);
    $out = stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    return ['code' => proc_close($p), 'out' => trim($out), 'err' => trim($err)];
}

function pw_setup_token(): string
{
    $r = pw_cli('aiws-setup-link');
    eq(0, $r['code'], 'aiws-setup-link: ' . $r['err']);
    ok(preg_match('#^' . preg_quote(h()['url'], '#') . '/setup\?token=([A-Za-z0-9_-]{43})$#', $r['out'], $m) === 1, 'link: ' . $r['out']);
    return $m[1];
}

/** The value of a form's csrf field on a page. */
function pw_csrf(array $page): string
{
    ok(preg_match('/name="csrf" value="([A-Za-z0-9_-]{43})"/', $page['body'], $m) === 1, 'no csrf field in: ' . substr($page['body'], 0, 300));
    return $m[1];
}

/** Posts a form as the page would, with the browser's form cookie and a same-origin Origin. */
function pw_post(Browser $b, string $path, array $fields, array $headers = []): array
{
    return $b->request('POST', $path, ['body' => http_build_query($fields), 'headers' => array_merge(
        ['Content-Type: application/x-www-form-urlencoded', 'Origin: ' . h()['url']], $headers)]);
}

/** Opens the setup link as a browser would: the token moves into a cookie, then the bare /setup form. */
function pw_setup_open(Browser $b, string $token): array
{
    $r = $b->get('/setup?token=' . $token);
    eq(303, $r['status'], 'the link moves the token out of the address');
    eq('/setup', $r['location']);
    $form = $b->get('/setup');
    eq(200, $form['status'], 'setup form');
    return $form;
}

function pw_setup(Browser $b, string $token, array $over = []): array
{
    $form = pw_setup_open($b, $token);
    return pw_post($b, '/setup', array_merge(['csrf' => pw_csrf($form), 'username' => PW_NAME, 'password' => PW, 'password2' => PW], $over));
}

/** Requests are seen as coming through the proxy from $ip (the harness's connections come from 127.0.0.1). */
function pw_via_proxy(array $more = []): void
{
    h_config(array_merge(['auth' => 'password', 'trusted_proxy' => '127.0.0.1'], $more));
}

function pw_from(string $ip): array
{
    return ['X-Forwarded-For: ' . $ip];
}

/** Waits for a fresh minute when this one is nearly over, so a per-minute count is not cut in two. */
function pw_fresh_minute(): void
{
    if (time() % 60 > 40) sleep(61 - time() % 60);
}

function pw_login(Browser $b, string $name = PW_NAME, string $password = PW, string $code = '', array $headers = []): array
{
    $form = $b->get('/login');
    return pw_post($b, '/login', ['csrf' => pw_csrf($form), 'username' => $name, 'password' => $password, 'code' => $code], $headers);
}

/** A ready account and a signed-in browser. */
function pw_owner(): Browser
{
    pw_fresh();
    $b = new Browser();
    eq(302, pw_setup($b, pw_setup_token())['status']);
    pw_unthrottle();
    return $b;
}

function pw_refused(array $r, string $what): void
{
    eq(401, $r['status'], "$what: status");
    contains(AIWS_REFUSAL, $r['body'], $what);
    ok(!isset($r['headers']['location']), "$what: no redirect");
}

function pw_body_without_tokens(string $body): string
{
    return preg_replace('/[A-Za-z0-9_-]{43}/', 'T', $body);
}

/* ---- First run ---------------------------------------------------------------------------- */

test('before setup: no account, /setup is 404 without a valid token, /login says how to begin', function () {
    pw_fresh();
    $b = new Browser();
    eq(404, $b->get('/setup')['status']);
    eq(404, $b->get('/setup?token=' . aiws_random(32))['status']);
    eq(404, $b->get('/setup?token=../../etc/passwd')['status']);
    $l = $b->get('/login');
    eq(503, $l['status']);
    contains('aiws-setup-link', $l['body']);
});

test('setup token guessing: ten wrong tokens and even the right one is turned away for a while', function () {
    pw_fresh();
    $token = pw_setup_token();
    $b = new Browser();
    for ($i = 0; $i < 10; $i++) eq(404, $b->get('/setup?token=' . aiws_random(32))['status']);
    eq(404, $b->get('/setup?token=' . $token)['status'], 'throttled: the real token too');
    eq(404, (new Browser())->get('/setup?token=' . $token, ['headers' => ['X-Forwarded-For: 203.0.113.' . rand(1, 254)]])['status'], 'not undone by a forged X-Forwarded-For');
    pw_unthrottle();
    eq(303, $b->get('/setup?token=' . $token)['status'], 'after the wait it works');
});

test('setup refuses a missing CSRF token, another origin, and bad names and passwords, keeping the token', function () {
    pw_fresh();
    $token = pw_setup_token();
    $b = new Browser();
    $form = pw_setup_open($b, $token);
    $csrf = pw_csrf($form);
    $base = ['csrf' => $csrf, 'username' => PW_NAME, 'password' => PW, 'password2' => PW];
    eq(403, pw_post($b, '/setup', array_merge($base, ['csrf' => '']))['status'], 'no csrf');
    eq(403, pw_post($b, '/setup', array_merge($base, ['csrf' => aiws_random(32)]))['status'], 'wrong csrf');
    eq(403, pw_post($b, '/setup', $base, ['Origin: https://evil.example'])['status'], 'other origin');
    eq(403, (new Browser())->request('POST', '/setup', ['body' => http_build_query($base), 'headers' => ['Content-Type: application/x-www-form-urlencoded', 'Origin: ' . h()['url']]])['status'], 'csrf field without its cookie');
    foreach ([['username' => 'Ow'], ['username' => 'bad name'], ['password' => 'short', 'password2' => 'short'],
              ['password' => 'password1234', 'password2' => 'password1234'], ['password2' => PW . 'x'], ['username' => 'longername', 'password' => 'LongerName', 'password2' => 'LongerName']] as $over) {
        $r = pw_post($b, '/setup', array_merge($base, $over));
        eq(400, $r['status'], json_encode($over));
    }
    eq(0, (int) h_sql('SELECT COUNT(*) FROM account'), 'no account yet');
    eq(302, pw_post($b, '/setup', $base)['status'], 'the token still works');
});

test('setup: creates the account, signs in, and uses the token up for good', function () {
    pw_fresh();
    $token = pw_setup_token();
    $b = new Browser();
    $r = pw_setup($b, $token);
    eq(302, $r['status']);
    eq('/chat', $r['location']);
    $s = json_decode($b->get('/api/session')['body'], true);
    eq('password', $s['auth']);
    eq(PW_NAME, $s['user']['name']);
    $hash = h_sql('SELECT hash FROM account');
    ok(str_starts_with($hash, defined('PASSWORD_ARGON2ID') ? '$argon2id$' : '$2y$12$'), 'Argon2id: ' . substr($hash, 0, 12));
    $again = new Browser();
    eq(404, $again->get('/setup?token=' . $token)['status'], 'reused token');
    eq(404, $again->get('/setup')['status']);
    $c = pw_cli('aiws-setup-link');
    ok($c['code'] !== 0 && str_contains($c['err'], 'aiws-reset-password'), 'no new link once an account exists: ' . $c['err']);
    // A token planted in the database after setup still leads nowhere.
    $t = aiws_random(32);
    h_sql("INSERT INTO setup_tokens (hash, expires) VALUES ('" . aiws_hash($t) . "', " . (time() + 3600) . ')');
    eq(404, $again->get('/setup?token=' . $t)['status'], 'setup after an account exists');
    eq(1, (int) h_sql('SELECT COUNT(*) FROM account'));
});

test('the setup link: 60 minutes, moved out of the address into this browser only, never in a page', function () {
    pw_fresh();
    $token = pw_setup_token();
    $left = (int) h_sql('SELECT expires FROM setup_tokens') - time();
    ok($left > 3590 && $left <= 3600, "60 minutes: $left s");
    $err = pw_cli('aiws-setup-link')['err'];
    contains('60 minutes', $err);
    contains('run aiws-setup-link again', $err);
    $token = pw_setup_token();                                    // the newest one counts
    $b = new Browser();
    $r = $b->get('/setup?token=' . $token);
    eq(303, $r['status']);
    eq('/setup', $r['location'], 'a redirect to the address without the token');
    ok(!str_contains($r['body'], $token), 'not in the redirect');
    $sc = implode("\n", $b->setCookies);
    ok(preg_match('/__Host-aiws_setup=' . preg_quote($token, '/') . '; expires=[^;]+; Max-Age=(\d+); path=\/; secure; HttpOnly/i', $sc, $m) === 1, 'a __Host- cookie: ' . $sc);
    ok((int) $m[1] <= 3600 && (int) $m[1] > 3500, 'it lasts no longer than the token');
    $form = $b->get('/setup');
    eq(200, $form['status']);
    ok(!str_contains($form['body'], $token), 'the form page does not carry the token');
    eq(404, (new Browser())->get('/setup')['status'], 'another browser without the cookie');
    $f = ['csrf' => pw_csrf($form), 'username' => PW_NAME, 'password' => PW, 'password2' => PW];
    $thief = new Browser();
    $thief->cookies[AIWS_FORM_COOKIE] = $b->cookies[AIWS_FORM_COOKIE];
    eq(404, pw_post($thief, '/setup', $f + ['token' => $token])['status'], 'the token in the form, without the cookie');
    eq(302, pw_post($b, '/setup', $f)['status']);
    ok(!isset($b->cookies[AIWS_SETUP_COOKIE]), 'the cookie is gone after the setup');
});

test('an expired setup token is 404', function () {
    pw_fresh();
    $token = pw_setup_token();
    h_sql('UPDATE setup_tokens SET expires = ' . (time() - 1));
    eq(404, (new Browser())->get('/setup?token=' . $token)['status']);
});

/* ---- Sign-in ------------------------------------------------------------------------------- */

test('sign-in works without script: a form, a redirect, a session', function () {
    pw_owner();
    $b = new Browser();
    $page = $b->get('/login?return=' . rawurlencode('/chat?c=work'));
    eq(200, $page['status']);
    foreach (['name="username"', 'name="password"', 'name="csrf"', 'method="post"'] as $f) contains($f, $page['body']);
    contains('name="code"', $page['body'], 'a code field, optional, whether the second factor is on or not');
    $r = pw_post($b, '/login?return=' . rawurlencode('/chat?c=work'), ['csrf' => pw_csrf($page), 'username' => PW_NAME, 'password' => PW]);
    eq(302, $r['status']);
    eq('/chat?c=work', $r['location']);
    eq(200, $b->get('/api/session')['status']);
    eq(302, $b->get('/login')['status'], 'signed in: the form sends you on');
});

test('user enumeration by wording: an unknown name and a wrong password get the same answer, byte for byte', function () {
    pw_owner();
    $a = pw_login(new Browser(), PW_NAME, 'wrong password here');
    pw_unthrottle();
    $u = pw_login(new Browser(), 'nobody', 'wrong password here');
    pw_unthrottle();
    $e = pw_login(new Browser(), '', '');
    pw_refused($a, 'wrong password');
    pw_refused($u, 'unknown name');
    pw_refused($e, 'empty');
    eq(pw_body_without_tokens($a['body']), pw_body_without_tokens($u['body']), 'the same page');
    eq(pw_body_without_tokens($a['body']), pw_body_without_tokens($e['body']));
});

test('user enumeration by timing: an unknown name takes as long as a known one', function () {
    pw_owner();
    $time = function (string $name) {
        $t = [];
        for ($i = 0; $i < 6; $i++) {
            pw_unthrottle();
            $b = new Browser();
            $form = $b->get('/login');
            $s = microtime(true);
            pw_post($b, '/login', ['csrf' => pw_csrf($form), 'username' => $name, 'password' => 'not the password']);
            $t[] = microtime(true) - $s;
        }
        sort($t);
        return $t[2];   // a middle value
    };
    $time('nobody');                       // warm up (the dummy hash is made once)
    $known = $time(PW_NAME);
    $unknown = $time('nobody-at-all');
    $ratio = max($known, $unknown) / max(0.001, min($known, $unknown));
    ok($ratio < 1.5, sprintf('known %.0f ms, unknown %.0f ms', $known * 1000, $unknown * 1000));
    ok(min($known, $unknown) > 0.01, 'a real password check happens either way');
    pw_unthrottle();
});

test('a stranger\'s failures make only the stranger\'s own address wait, never the owner\'s', function () {
    pw_owner();
    pw_via_proxy();
    $stranger = pw_from('198.51.100.66');
    for ($i = 0; $i < 5; $i++) pw_refused(pw_login(new Browser(), PW_NAME, "wrong $i", '', $stranger), "failure $i");
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', $stranger), 'the right password from the waiting address');
    $until = (int) h_sql("SELECT until FROM throttle WHERE k = 'wait:198.51.100.66'");
    ok($until - time() >= 25 && $until - time() <= 31, 'a 30 s wait first');
    eq(302, pw_login(new Browser(), PW_NAME, PW, '', pw_from('203.0.113.9'))['status'], 'the owner, from their own address, gets in');
    // Keep going from the stranger's address: the wait doubles there, and the owner still gets in.
    h_sql("UPDATE throttle SET until = 0 WHERE k = 'wait:198.51.100.66'");
    pw_refused(pw_login(new Browser(), PW_NAME, 'wrong again', '', $stranger), 'sixth failure');
    $until = (int) h_sql("SELECT until FROM throttle WHERE k = 'wait:198.51.100.66'");
    ok($until - time() >= 55 && $until - time() <= 61, 'then it doubles');
    eq(302, pw_login(new Browser(), PW_NAME, PW, '', pw_from('203.0.113.9'))['status'], 'the owner again');
    // Unknown names count the same, so the wait says nothing about which names exist.
    for ($i = 0; $i < 5; $i++) pw_login(new Browser(), 'nobody', 'x', '', pw_from('198.51.100.77'));
    ok((int) h_sql("SELECT until FROM throttle WHERE k = 'wait:198.51.100.77'") > time(), 'unknown names make the address wait too');
    h_sql("UPDATE throttle SET until = 0 WHERE k = 'wait:198.51.100.66'");
    eq(302, pw_login(new Browser(), PW_NAME, PW, '', $stranger)['status'], 'after the wait the password works there too');
    eq('', h_sql("SELECT k FROM throttle WHERE k = 'wait:198.51.100.66'"), 'a success clears that address');
    h_config(['auth' => 'password']);
});

test('the account\'s rate: over the cap refused unchecked, first come first served; a browser that signed in before has its own share', function () {
    pw_owner();
    pw_via_proxy(['signin_per_minute' => 3, 'signin_per_minute_device' => 2]);
    $owner = new Browser();
    eq(302, pw_login($owner, PW_NAME, PW, '', pw_from('203.0.113.9'))['status']);
    ok(preg_match('/__Host-aiws_device=[1-9][0-9]*\.[A-Za-z0-9_-]{43}; expires=[^;]+; Max-Age=34560000; path=\/; secure; HttpOnly/i', implode("\n", $owner->setCookies)) === 1, 'a long-lived device cookie');
    $owner->cookies = [AIWS_DEVICE_COOKIE => $owner->cookies[AIWS_DEVICE_COOKIE]];   // signed out, the device cookie kept
    pw_unthrottle();
    pw_fresh_minute();
    for ($i = 1; $i <= 3; $i++) pw_refused(pw_login(new Browser(), PW_NAME, "guess $i", '', pw_from("198.51.100.$i")), "guess $i");
    eq('3', h_sql("SELECT fails FROM throttle WHERE k = 'cap:all'"), 'three checks this minute');
    $s = microtime(true);
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', pw_from('198.51.100.4')), 'over the cap, even the right password');
    $fast = microtime(true) - $s;
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', pw_from('203.0.113.10')), 'the owner without the device cookie');
    $forged = new Browser();
    $forged->cookies[AIWS_DEVICE_COOKIE] = time() . '.' . aiws_random(32);
    pw_refused(pw_login($forged, PW_NAME, PW, '', pw_from('198.51.100.5')), 'a made-up device cookie');
    eq('', h_sql("SELECT fails FROM throttle WHERE k = 'cap:device'"), 'none of them took the device share');
    eq(302, pw_login($owner, PW_NAME, PW, '', pw_from('203.0.113.11'))['status'], 'the owner with the device cookie gets through');
    eq('1', h_sql("SELECT fails FROM throttle WHERE k = 'cap:device'"));
    // The refused-over-cap answer is the wrong-password answer, and no password was checked for it.
    $b = new Browser();
    $page = $b->get('/login', ['headers' => pw_from('198.51.100.6')]);
    $over = pw_post($b, '/login', ['csrf' => pw_csrf($page), 'username' => PW_NAME, 'password' => 'x'], pw_from('198.51.100.6'));
    pw_unthrottle();
    $wrong = pw_login(new Browser(), PW_NAME, 'x', '', pw_from('198.51.100.7'));
    eq(pw_body_without_tokens($wrong['body']), pw_body_without_tokens($over['body']), 'the same page');
    ok($fast < 0.05, sprintf('refused without a password check (%.0f ms)', $fast * 1000));
    h_config(['auth' => 'password']);
});

test('the brakes count a whole IPv6 /64 as one visitor', function () {
    pw_owner();
    pw_via_proxy();
    for ($i = 1; $i <= 5; $i++) pw_refused(pw_login(new Browser(), PW_NAME, "wrong $i", '', pw_from("2001:db8:1:2::$i")), "failure $i from a fresh address");
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', pw_from('2001:db8:1:2:ffff::99')), 'yet another address in the same /64 waits');
    ok((int) h_sql("SELECT until FROM throttle WHERE k = 'wait:2001:db8:1:2::/64'") > time(), 'one wait for the /64');
    eq('6', h_sql("SELECT fails FROM throttle WHERE k = 'ip:2001:db8:1:2::/64'"), 'one address count for the /64');
    eq(302, pw_login(new Browser(), PW_NAME, PW, '', pw_from('2001:db8:1:3::1'))['status'], 'the next /64 is someone else');
    h_config(['auth' => 'password']);
});

test('a password change, sign out everywhere and aiws-reset-password make every device cookie worthless', function () {
    $b = pw_owner();                                              // signed in, with a device cookie from the setup
    pw_via_proxy(['signin_per_minute' => 0, 'signin_per_minute_device' => 100]);   // only a valid device cookie gets a check
    $only = function (?string $device): Browser { $x = new Browser(); if ($device !== null) $x->cookies[AIWS_DEVICE_COOKIE] = $device; return $x; };
    pw_refused(pw_login($only(null), PW_NAME, PW, '', pw_from('203.0.113.1')), 'no device cookie, no share');
    $old = $b->cookies[AIWS_DEVICE_COOKIE];
    eq(302, pw_login($only($old), PW_NAME, PW, '', pw_from('203.0.113.2'))['status'], 'the device cookie works');
    $csrf = $b->csrf();
    eq(200, $b->write('POST', '/api/account/password', ['current' => PW, 'new' => 'another long password'], $csrf)['status']);
    $fresh = $b->cookies[AIWS_DEVICE_COOKIE];
    ok($fresh !== $old, 'the browser that changed it got a fresh cookie');
    pw_refused(pw_login($only($old), PW_NAME, 'another long password', '', pw_from('203.0.113.3')), 'after a password change the old cookie is worthless');
    $other = $only($fresh);
    eq(302, pw_login($other, PW_NAME, 'another long password', '', pw_from('203.0.113.4'))['status'], 'the fresh one works');
    $before = $other->cookies[AIWS_DEVICE_COOKIE];
    eq(200, $other->write('POST', '/api/account/signout-all', [], $other->csrf())['status']);
    ok($other->cookies[AIWS_DEVICE_COOKIE] !== $before, 'sign out everywhere: a fresh cookie for this browser');
    pw_refused(pw_login($only($before), PW_NAME, 'another long password', '', pw_from('203.0.113.5')), 'after sign out everywhere the earlier one is worthless');
    $last = $other->cookies[AIWS_DEVICE_COOKIE];
    eq(0, pw_cli('aiws-reset-password', [], "a brand new long password\n")['code']);
    pw_refused(pw_login($only($last), PW_NAME, 'a brand new long password', '', pw_from('203.0.113.6')), 'after aiws-reset-password every cookie is worthless');
    h_config(['auth' => 'password']);
});

test('throttled tries cost no password check; at most hash_slots checks run at once', function () {
    pw_owner();
    pw_via_proxy(['hash_slots' => 2, 'hash_wait' => 1]);
    $time = function (array $headers) {
        $b = new Browser();
        $form = $b->get('/login', ['headers' => $headers]);
        $s = microtime(true);
        $r = pw_post($b, '/login', ['csrf' => pw_csrf($form), 'username' => 'nobody', 'password' => 'not the password'], $headers);
        return [microtime(true) - $s, $r];
    };
    [$normal] = $time(pw_from('198.51.100.20'));
    for ($i = 0; $i < 10; $i++) $time(pw_from('198.51.100.21'));
    [$throttled, $r] = $time(pw_from('198.51.100.21'));
    pw_refused($r, 'throttled');
    ok($throttled < $normal / 3, sprintf('a throttled try is refused before hashing: %.0f ms against %.0f ms', $throttled * 1000, $normal * 1000));
    // Every slot taken (as by checks already running): the right password is refused unchecked after hash_wait.
    pw_unthrottle();
    $locks = [];
    for ($i = 0; $i < 2; $i++) {
        $f = h()['dir'] . "/state/hash-slot-$i.lock";
        touch($f);
        chown($f, 'www-data');
        $locks[$i] = fopen($f, 'c');
        ok(flock($locks[$i], LOCK_EX | LOCK_NB), "slot $i held");
    }
    $s = microtime(true);
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', pw_from('203.0.113.9')), 'all slots busy');
    $took = microtime(true) - $s;
    ok($took >= 0.9 && $took < 3, sprintf('waited for a slot, then gave up: %.1f s', $took));
    eq('', h_sql("SELECT k FROM throttle WHERE k = 'wait:203.0.113.9'"), 'a busy refusal is not counted as a failure');
    flock($locks[0], LOCK_UN);
    eq(302, pw_login(new Browser(), PW_NAME, PW, '', pw_from('203.0.113.9'))['status'], 'one slot free: it works');
    flock($locks[1], LOCK_UN);
    h_config(['auth' => 'password']);
});

test('throttle by address: 10 tries in 15 minutes, not undone by X-Forwarded-For from anyone but the proxy', function () {
    pw_owner();
    for ($i = 0; $i < 10; $i++) {
        pw_login(new Browser(), 'nobody', 'x', '', ['X-Forwarded-For: 198.51.100.' . ($i + 1), 'X-Real-IP: 198.51.100.' . ($i + 1)]);
    }
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '', ['X-Forwarded-For: 203.0.113.9']), 'the right password from a throttled address');
    eq('11', h_sql("SELECT fails FROM throttle WHERE k = 'ip:127.0.0.1'"), 'every try counted against the real address');
    pw_unthrottle();
});

test('CSRF on /login: no field, a wrong one, a field without its cookie, another origin', function () {
    pw_owner();
    $b = new Browser();
    $csrf = pw_csrf($b->get('/login'));
    $f = ['username' => PW_NAME, 'password' => PW];
    eq(403, pw_post($b, '/login', $f)['status'], 'no field');
    eq(403, pw_post($b, '/login', $f + ['csrf' => aiws_random(32)])['status'], 'wrong');
    eq(403, pw_post(new Browser(), '/login', $f + ['csrf' => $csrf])['status'], 'without its cookie');
    eq(403, pw_post($b, '/login', $f + ['csrf' => $csrf], ['Origin: https://evil.example'])['status'], 'other origin');
    eq(403, pw_post($b, '/login', $f + ['csrf' => $csrf], ['Origin: null'])['status'], 'null origin');
    eq(401, $b->get('/api/session')['status'], 'none of them signed in');
    ok(preg_match('/__Host-aiws_form=[^;]+;.*samesite=strict/i', implode("\n", $b->setCookies)) === 1, 'the form cookie is __Host- and SameSite=Strict');
});

test('session fixation: a cookie set before sign-in is never the session afterwards', function () {
    pw_owner();
    $b = new Browser();
    $planted = aiws_random(32);
    $b->cookies[AIWS_SESSION_COOKIE] = $planted;
    eq(302, pw_login($b)['status']);
    ok($b->cookies[AIWS_SESSION_COOKIE] !== $planted, 'a new value');
    $attacker = new Browser();
    $attacker->cookies[AIWS_SESSION_COOKIE] = $planted;
    eq(401, $attacker->get('/api/session')['status']);
    // A real, valid session of the same browser is ended by a new sign-in there.
    $old = $b->cookies[AIWS_SESSION_COOKIE];
    $r = pw_post($b, '/login', ['csrf' => $b->cookies[AIWS_FORM_COOKIE], 'username' => PW_NAME, 'password' => PW]);
    eq(302, $r['status']);
    ok($b->cookies[AIWS_SESSION_COOKIE] !== $old, 'a new value again');
    $back = new Browser();
    $back->cookies[AIWS_SESSION_COOKIE] = $old;
    eq(401, $back->get('/api/session')['status'], 'the session that was there before is ended');
});

/* ---- Second factor ---------------------------------------------------------------------------- */

/** Switches TOTP on for the signed-in browser; returns [secret, recovery codes]. */
function pw_totp_on(Browser $b): array
{
    $csrf = $b->csrf();
    $start = $b->write('POST', '/api/account/totp/start', [], $csrf);
    eq(200, $start['status'], $start['body']);
    $secret = json_decode($start['body'], true)['secret'];
    $code = aiws_totp_code($secret, intdiv(time(), 30));
    $c = $b->write('POST', '/api/account/totp/confirm', ['code' => $code], $csrf);
    eq(200, $c['status'], $c['body']);
    return [$secret, json_decode($c['body'], true)['recovery']];
}

test('TOTP: switched on after one code; ten recovery codes, shown once; the uri names the product', function () {
    $b = pw_owner();
    $csrf = $b->csrf();
    $start = json_decode($b->write('POST', '/api/account/totp/start', [], $csrf)['body'], true);
    ok(preg_match('/^[A-Z2-7]{32}$/', $start['secret']) === 1, 'a 160-bit secret');
    contains('otpauth://totp/AI%20DevHub%3A' . PW_NAME . '?secret=' . $start['secret'], $start['uri']);
    eq(400, $b->write('POST', '/api/account/totp/confirm', ['code' => '000000'], $csrf)['status'], 'a wrong code');
    $ok = $b->write('POST', '/api/account/totp/confirm', ['code' => aiws_totp_code($start['secret'], intdiv(time(), 30))], $csrf);
    $codes = json_decode($ok['body'], true)['recovery'];
    eq(10, count(array_unique($codes)));
    eq('0', h_sql('SELECT COUNT(*) FROM recovery_codes WHERE hash IN (' . implode(',', array_map(fn($c) => "'" . $c . "'", $codes)) . ')'), 'stored only as hashes');
    eq(true, json_decode($b->get('/api/account')['body'], true)['totp']);
    contains('name="code"', (new Browser())->get('/login')['body'], 'the form asks for a code');
});

test('the sign-in page looks the same whether the second factor is on or off', function () {
    $b = pw_owner();
    $off = (new Browser())->get('/login');
    pw_totp_on($b);
    $on = (new Browser())->get('/login');
    eq(200, $on['status']);
    eq(pw_body_without_tokens($off['body']), pw_body_without_tokens($on['body']));
    ok(preg_match('/<input name="code"[^>]*required/', $on['body']) === 0, 'the code field is never required on the page');
});

test('two confirmations of the authenticator at once: it ends switched on, once', function () {
    $b = pw_owner();
    for ($round = 0; $round < 6; $round++) {
        h_sql('UPDATE account SET totp_secret = NULL, totp_pending = NULL, totp_last_step = 0; DELETE FROM recovery_codes;');
        $csrf = $b->csrf();
        $secret = json_decode($b->write('POST', '/api/account/totp/start', [], $csrf)['body'], true)['secret'];
        $code = aiws_totp_code($secret, intdiv(time(), 30));
        $mh = curl_multi_init();
        $hs = [];
        for ($i = 0; $i < 4; $i++) {
            $ch = curl_init(h()['url'] . '/api/account/totp/confirm');
            curl_setopt_array($ch, [CURLOPT_CUSTOMREQUEST => 'POST', CURLOPT_RETURNTRANSFER => true, CURLOPT_POSTFIELDS => json_encode(['code' => $code]),
                CURLOPT_HTTPHEADER => array_merge(h_cookie_header($b), ['Content-Type: application/json', "X-CSRF-Token: $csrf", 'Origin: ' . h()['url'], 'Expect:'])]);
            curl_multi_add_handle($mh, $ch);
            $hs[] = $ch;
        }
        do { curl_multi_exec($mh, $running); curl_multi_select($mh, 0.05); } while ($running > 0);
        $codes = array_map(fn($ch) => (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), $hs);
        eq(1, count(array_filter($codes, fn($c) => $c === 200)), "round $round: one confirmation wins: " . json_encode($codes));
        eq($secret, h_sql('SELECT totp_secret FROM account'), "round $round: the factor is on, with the confirmed secret");
        eq('10', h_sql('SELECT COUNT(*) FROM recovery_codes WHERE used = 0'), "round $round: one set of recovery codes");
    }
});

test('TOTP replay: a code that signed in once does not sign in again; a missing or wrong code is the same refusal', function () {
    $b = pw_owner();
    [$secret] = pw_totp_on($b);
    pw_refused(pw_login(new Browser()), 'no code');
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, PW, '123456'), 'wrong code');
    pw_unthrottle();
    $next = aiws_totp_code($secret, intdiv(time(), 30) + 1);   // the confirmation used this step
    eq(302, pw_login(new Browser(), PW_NAME, PW, $next)['status'], 'a fresh code');
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, PW, $next), 'the same code again');
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, PW, aiws_totp_code($secret, intdiv(time(), 30))), 'an older step than the one used');
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, 'wrong', $next), 'right code, wrong password');
});

test('recovery codes: each works once, with or without dashes and in any case', function () {
    $b = pw_owner();
    [, $codes] = pw_totp_on($b);
    eq(302, pw_login(new Browser(), PW_NAME, PW, $codes[0])['status']);
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, PW, $codes[0]), 'used twice');
    pw_unthrottle();
    eq(302, pw_login(new Browser(), PW_NAME, PW, strtoupper(str_replace('-', '', $codes[1])))['status'], 'another, written differently');
    pw_unthrottle();
    pw_refused(pw_login(new Browser(), PW_NAME, PW, 'aaaa-bbbb-cccc'), 'a made-up one');
});

/* ---- Re-authentication and the account API ------------------------------------------------- */

test('re-authentication: sensitive changes need the password within 10 minutes', function () {
    $b = pw_owner();
    $csrf = $b->csrf();
    h_sql('UPDATE sessions SET reauth = ' . (time() - 601));
    $r = $b->write('POST', '/api/account/totp/start', [], $csrf);
    eq(403, $r['status']);
    eq('reauth_required', json_decode($r['body'], true)['error']['code']);
    eq(403, $b->write('DELETE', '/api/tabs/studio', ['confirm' => 'Studio'], $csrf)['status'], 'removing a tab too');
    eq(403, $b->write('POST', '/api/account/reauth', ['password' => 'wrong'], $csrf)['status'], 'a wrong password does not count');
    eq(200, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status']);
    eq(200, $b->write('POST', '/api/account/totp/start', [], $csrf)['status'], 'now it may');
    h_sql('UPDATE sessions SET reauth = ' . (time() - 599));
    eq(200, $b->write('POST', '/api/account/totp/start', [], $csrf)['status'], 'still inside the 10 minutes');
});

test('re-authentication is never held up by the sign-in brakes', function () {
    $b = pw_owner();
    $csrf = $b->csrf();
    $win = intdiv(time(), 60) * 60;
    h_sql("INSERT INTO throttle (k, fails, first, until) VALUES ('ip:127.0.0.1', 50, " . time() . ", 0), ('wait:127.0.0.1', 30, " . time() . ', ' . (time() + 900) . "),
        ('account', 30, " . time() . ', ' . (time() + 900) . "), ('cap:all', 1000, $win, 0)");
    pw_refused(pw_login(new Browser()), 'sign-in from here is braked');
    eq(200, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status'], 'the session gives its password all the same');
    eq(200, $b->write('POST', '/api/account/password', ['current' => PW, 'new' => 'another long password'], $csrf)['status'], 'and changes it');
});

test('five wrong passwords inside a session end that session; the count is per session', function () {
    $b = pw_owner();
    $other = new Browser();
    eq(302, pw_login($other)['status']);
    pw_unthrottle();
    $csrf = $b->csrf();
    for ($i = 1; $i <= 4; $i++) eq(403, $b->write('POST', '/api/account/reauth', ['password' => "wrong $i"], $csrf)['status'], "wrong $i");
    eq(200, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status'], 'the right one resets the count');
    for ($i = 1; $i <= 4; $i++) eq(403, $b->write('DELETE', '/api/account/totp', ['password' => "wrong $i"], $csrf)['status'], "again wrong $i");
    $r = $b->write('POST', '/api/account/password', ['current' => 'wrong 5', 'new' => 'another long password'], $csrf);
    eq(401, $r['status'], 'the fifth wrong one');
    eq('signed_out', json_decode($r['body'], true)['error']['code']);
    eq(401, $b->get('/api/session')['status'], 'that session is over');
    eq(401, $b->write('POST', '/api/account/reauth', ['password' => PW], $csrf)['status'], 'the right password no longer helps it');
    eq(200, $other->get('/api/session')['status'], 'the other session goes on');
    eq(200, $other->write('POST', '/api/account/reauth', ['password' => PW], $other->csrf())['status'], 'with its own count');
    eq(302, pw_login(new Browser())['status'], 'signing in again works');
});

test('CSRF on every account call', function () {
    $b = pw_owner();
    foreach ([['POST', 'reauth', ['password' => PW]], ['POST', 'password', ['current' => PW, 'new' => 'another long password']], ['POST', 'totp/start', []],
              ['POST', 'totp/confirm', ['code' => '123456']], ['DELETE', 'totp', ['password' => PW]], ['POST', 'signout-all', []]] as [$m, $p, $body]) {
        $r = $b->request($m, "/api/account/$p", ['body' => json_encode($body), 'headers' => ['Content-Type: application/json']]);
        eq(403, $r['status'], "$m $p without the token");
        $r = $b->request($m, "/api/account/$p", ['body' => json_encode($body), 'headers' => ['Content-Type: application/json', 'X-CSRF-Token: ' . $b->csrf(), 'Origin: https://evil.example']]);
        eq(403, $r['status'], "$m $p from another site");
    }
    eq(200, $b->get('/api/session')['status'], 'still signed in: none of them ran');
    eq(PW_NAME, h_sql('SELECT name FROM account'));
});

test('changing the password: needs the current one, follows the rules, ends the other sessions', function () {
    $b = pw_owner();
    $other = new Browser();
    eq(302, pw_login($other)['status']);
    $csrf = $b->csrf();
    eq(403, $b->write('POST', '/api/account/password', ['current' => 'wrong', 'new' => 'another long password'], $csrf)['status']);
    pw_unthrottle();
    eq(400, $b->write('POST', '/api/account/password', ['current' => PW, 'new' => 'short'], $csrf)['status']);
    eq(200, $b->write('POST', '/api/account/password', ['current' => PW, 'new' => 'another long password'], $csrf)['status']);
    eq(200, $b->get('/api/session')['status'], 'this session stays');
    eq(401, $other->get('/api/session')['status'], 'the others end');
    pw_refused(pw_login(new Browser()), 'the old password');
    pw_unthrottle();
    eq(302, pw_login(new Browser(), PW_NAME, 'another long password')['status']);
});

test('switching the second factor off needs the password; sign out everywhere ends every session', function () {
    $b = pw_owner();
    pw_totp_on($b);
    $csrf = $b->csrf();
    eq(403, $b->write('DELETE', '/api/account/totp', ['password' => 'wrong'], $csrf)['status']);
    pw_unthrottle();
    eq(200, $b->write('DELETE', '/api/account/totp', ['password' => PW], $csrf)['status']);
    eq('0', h_sql('SELECT COUNT(*) FROM recovery_codes'));
    $other = new Browser();
    eq(302, pw_login($other)['status']);
    $a = json_decode($b->get('/api/account')['body'], true);
    eq(['name' => PW_NAME, 'auth' => 'password', 'totp' => false, 'sessions' => 2], array_intersect_key($a, array_flip(['name', 'auth', 'totp', 'sessions'])));
    eq(200, $b->write('POST', '/api/account/signout-all', [], $csrf)['status']);
    eq(401, $b->get('/api/session')['status']);
    eq(401, $other->get('/api/session')['status']);
    eq('0', h_sql('SELECT COUNT(*) FROM sessions'));
});

test('aiws-reset-password: a new password from the server, the second factor off on request, every session ended', function () {
    $b = pw_owner();
    pw_totp_on($b);
    $weak = pw_cli('aiws-reset-password', [], "short\n");
    ok($weak['code'] !== 0 && str_contains($weak['err'], '12 characters'), 'the rules apply: ' . $weak['err']);
    $r = pw_cli('aiws-reset-password', ['--disable-2fa'], "a brand new long password\n");
    eq(0, $r['code'], $r['err']);
    contains('second factor is off', $r['out']);
    eq(401, $b->get('/api/session')['status'], 'sessions ended');
    eq(302, pw_login(new Browser(), PW_NAME, 'a brand new long password')['status'], 'no code needed any more');
    eq('www-data', posix_getpwuid(fileowner(h()['dir'] . '/state/site.sqlite'))['name'], 'the database still belongs to the web server');
    ok(pw_cli('aiws-reset-password', ['--bogus'], "x\n")['code'] !== 0, 'unknown options are refused');
});

test('session rules in password mode: idle 24 hours, at most 30 days', function () {
    $b = pw_owner();
    eq(200, $b->get('/api/session')['status']);
    h_sql('UPDATE sessions SET seen = ' . (time() - 86400 - 5));
    eq(401, $b->get('/api/session')['status'], 'idle');
    $c = new Browser();
    eq(302, pw_login($c)['status']);
    h_sql('UPDATE sessions SET created = ' . (time() - 30 * 86400 - 5));
    eq(401, $c->get('/api/session')['status'], 'too old');
    $d = new Browser();
    eq(302, pw_login($d)['status']);
    h_sql('UPDATE sessions SET seen = ' . (time() - 20 * 3600) . ', created = ' . (time() - 20 * 86400));
    eq(200, $d->get('/api/session')['status'], 'inside both limits');
});

test('switching the mode ends the other kind of session; oidc keeps its own pages and hides these', function () {
    $b = pw_owner();
    h_config([]);   // single sign-on
    eq(401, $b->get('/api/session')['status'], 'a password session does not carry over');
    eq(404, $b->get('/setup?token=' . aiws_random(32))['status']);
    eq(405, pw_post(new Browser(), '/login', ['username' => 'x'])['status']);
    h_control([]);
    $o = new Browser();
    $o->signIn();
    eq(['name' => 'personal', 'auth' => 'oidc'], json_decode($o->get('/api/account')['body'], true));
    eq(404, $o->write('POST', '/api/account/reauth', ['password' => 'x'])['status']);
    eq(404, $o->write('POST', '/api/account/totp/start', [])['status']);
});

test('without a site_url the site refuses to run, and says why', function () {
    h_config(['site_url' => '']);
    $r = (new Browser())->get('/');
    eq(503, $r['status']);
    contains('site_url is not set', $r['body']);
    $j = (new Browser())->get('/api/session');
    eq(503, $j['status']);
    eq('not_configured', json_decode($j['body'], true)['error']['code']);
    h_config(['auth' => 'oidc', 'issuer' => '']);
    contains('issuer is not set', (new Browser())->get('/')['body']);
    h_config([]);
});

/* ---- Plain HTTP ------------------------------------------------------------------------------- */

test('over plain HTTP every page says the site needs HTTPS and how, and sets no cookie', function () {
    foreach ([['auth' => 'password'], []] as $mode) {
        h_config($mode);
        $plain = ['X-Test-Plain-Http: 1'];
        foreach (['/', '/login', '/setup?token=' . aiws_random(32), '/chat', '/files', '/signed-in'] as $p) {
            $b = new Browser();
            $r = $b->get($p, ['headers' => $plain]);
            eq(421, $r['status'], "$p status");
            contains('works only over HTTPS', $r['body'], $p);
            contains('--tls certbot', $r['body'], $p);
            contains('--behind-proxy ADDRESS', $r['body'], $p);
            ok(!preg_match('/localhost|127\.0\.0\.1|local trial|try it/i', $r['body']), "$p: no promise of a local trial");
            ok(!str_contains($r['body'], 'name="password"'), "$p: no sign-in form that cannot work");
            eq([], $b->setCookies, "$p: no cookie");
        }
        $j = (new Browser())->get('/api/session', ['headers' => $plain]);
        eq(421, $j['status']);
        eq('https_required', json_decode($j['body'], true)['error']['code']);
        eq(421, (new Browser())->request('POST', '/login', ['headers' => array_merge($plain, ['Content-Type: application/x-www-form-urlencoded']), 'body' => 'username=x'])['status']);
        // A header from anyone but the proxy does not make plain HTTP count as HTTPS ...
        eq(421, (new Browser())->get('/login', ['headers' => array_merge($plain, ['X-Forwarded-Proto: https'])])['status']);
        // ... the proxy saying so does.
        h_config($mode + ['trusted_proxy' => '127.0.0.1']);
        ok((new Browser())->get('/login', ['headers' => array_merge($plain, ['X-Forwarded-Proto: https'])])['status'] !== 421, 'through the proxy over HTTPS');
        eq(421, (new Browser())->get('/login', ['headers' => array_merge($plain, ['X-Forwarded-Proto: http'])])['status'], 'the proxy saying http');
    }
    h_config([]);
});

/* ---- The root commands ---------------------------------------------------------------------- */

test('the root commands drop every root group, refuse a linked state folder and never print a name with terminal codes', function () {
    pw_owner();
    $dir = h()['dir'];
    file_put_contents("$dir/probe.php", '<?php require ' . var_export(h()['site'] . '/bin/cli-common.php', true) . '; cli_become_site();'
        . ' echo json_encode(["uid" => posix_geteuid(), "ruid" => posix_getuid(), "gid" => posix_getegid(), "groups" => posix_getgroups()]);');
    $p = proc_open(['php', "$dir/probe.php"], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, ['AIWS_SITE_CONFIG' => "$dir/site.php", 'PATH' => getenv('PATH')]);
    $out = stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    eq(0, proc_close($p), $err);
    $id = json_decode($out, true);
    $www = posix_getpwnam('www-data');
    eq($www['uid'], $id['uid']);
    eq($www['uid'], $id['ruid']);
    eq($www['gid'], $id['gid']);
    ok(!in_array(0, $id['groups'], true), 'no root group left: ' . json_encode($id['groups']));
    // A state folder that is a link: root must not take the identity of whatever it points at.
    symlink("$dir/state", "$dir/state-link");
    $c = include "$dir/site.php";
    file_put_contents("$dir/site-link.php", '<?php return ' . var_export(['state_dir' => "$dir/state-link"] + $c, true) . ';');
    $p = proc_open([h()['site'] . '/bin/aiws-reset-password'], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, ['AIWS_SITE_CONFIG' => "$dir/site-link.php", 'PATH' => getenv('PATH')]);
    fwrite($pipes[0], "a brand new long password\n");
    fclose($pipes[0]);
    stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    ok(proc_close($p) !== 0 && str_contains($err, 'symbolic link'), 'refused: ' . $err);
    unlink("$dir/state-link");
    // The web server's user can write anything into the database: the name is checked before it is printed.
    h_sql("UPDATE account SET name = 'owner' || char(27) || ']0;pwned' || char(7)");
    $r = pw_cli('aiws-reset-password', [], "a brand new long password\n");
    ok($r['code'] !== 0 && str_contains($r['err'], 'not a valid user name'), 'refused: ' . $r['err']);
    ok(!str_contains($r['out'] . $r['err'], "\e"), 'no terminal code printed');
    ok(password_verify(PW, h_sql('SELECT hash FROM account')), 'nothing changed');
    h_config([]);
});
