<?php
declare(strict_types=1);

/**
 * Password sign-in ('auth' => 'password'): one owner account per install.
 *
 *  - First run: /setup?token=… while no account exists. The token (32 random bytes, stored as SHA-256,
 *    60 minutes, used up by a successful setup) comes from `aiws-setup-link` on the server. The first
 *    GET moves it out of the address into a short-lived __Host- cookie of that browser and redirects to
 *    a bare /setup. Without a valid token, or once an account exists, /setup is 404.
 *  - Sign-in: POST /login (username, password, code, csrf). One wording for every refusal. The brakes
 *    (see Throttle) come first and refuse without any password check; past them, exactly one check,
 *    against a stored dummy hash for unknown names, so a known and an unknown name take as long.
 *  - Re-authentication inside a session has its own count (5 wrong passwords end that session) and is
 *    never held up by the sign-in brakes.
 *  - Optional TOTP (RFC 6238, SHA-1, 6 digits, 30 s, ±1 step, a step is accepted once) with ten
 *    one-time recovery codes. Re-authentication (10 minutes) for password, second factor, tab removal.
 *  - The forms are server-rendered and read by field name only (pages.php owns the markup).
 */

const AIWS_TOTP_PERIOD = 30;
const AIWS_REFUSAL = 'Sign-in failed. Check your details and try again.';   // the page's own wording (pages.php)

/* ---- Hashes and the account ---------------------------------------------------------------- */

function aiws_pw_hash(string $password): string
{
    return defined('PASSWORD_ARGON2ID') ? password_hash($password, PASSWORD_ARGON2ID) : password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]);
}

/** A hash of a random password, made once and kept, so an unknown name costs exactly one check too. */
function aiws_pw_dummy(): string
{
    $h = aiws_meta('dummy_hash');
    if ($h === null || password_needs_rehash($h, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_BCRYPT, defined('PASSWORD_ARGON2ID') ? [] : ['cost' => 12])) {
        $h = aiws_pw_hash(aiws_random(24));
        aiws_meta_set('dummy_hash', $h);
    }
    return $h;
}

function aiws_account(): ?array
{
    $row = aiws_db()->query('SELECT * FROM account WHERE id = 1')->fetch();
    return $row ?: null;
}

/** The most common passwords of 12 characters or more (the shorter ones are refused by length). */
function aiws_common_passwords(): array
{
    return ['123456789012', '1234567890123', 'password1234', 'password12345', 'passwordpassword', 'qwertyuiopas', 'qwertyuiop123',
        '1q2w3e4r5t6y', 'qwerty123456', 'abc123456789', 'iloveyou1234', '111111111111', '000000000000', '123123123123',
        'abcdefghijkl', 'aaaaaaaaaaaa', 'letmein12345', 'welcome12345', 'administrator', 'changeme1234', 'football1234',
        'monkey123456', 'dragon123456', 'trustno1trustno1', 'superman1234', 'baseball1234', 'princess1234', 'sunshine1234',
        'master123456', 'starwars1234', 'zaq12wsxcde3', '1qaz2wsx3edc', 'qazwsxedcrfv', 'asdfghjkl123', 'passw0rd1234',
        'p@ssw0rd1234', 'password123!', 'welcome123!!', 'correcthorsebatterystaple'];
}

/** Why this password cannot be used, or null. */
function aiws_pw_policy(string $username, string $password): ?string
{
    if (mb_strlen($password) < 12) return 'The password needs at least 12 characters.';
    if (strlen($password) > 1024) return 'The password is too long.';
    $low = mb_strtolower($password);
    if ($low === mb_strtolower($username) || str_contains($low, mb_strtolower($username)) && mb_strlen($username) >= 6 && mb_strlen($low) - mb_strlen($username) < 4) {
        return 'The password must not be the user name.';
    }
    if (in_array($low, aiws_common_passwords(), true) || preg_match('/^(.)\1+$/u', $password)) return 'That password is one of the most common ones. Choose another.';
    return null;
}

function aiws_username_ok(mixed $u): bool
{
    return is_string($u) && preg_match('/^[a-z0-9._-]{3,32}$/D', $u) === 1;
}

/* ---- The forms' own CSRF token (before any session) ----------------------------------------- */

/** The token for the sign-in and setup forms: a __Host- cookie and the same value in the field. */
function aiws_form_token(): string
{
    $t = $_COOKIE[AIWS_FORM_COOKIE] ?? '';
    if (!is_string($t) || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $t)) {
        $t = aiws_random(32);
        setcookie(AIWS_FORM_COOKIE, $t, ['expires' => 0, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Strict']);
        $_COOKIE[AIWS_FORM_COOKIE] = $t;
    }
    return $t;
}

/** A posted form: application/x-www-form-urlencoded from php://input (the pool does not parse bodies). */
function aiws_form_body(): array
{
    $ct = strtolower(trim(explode(';', (string) ($_SERVER['CONTENT_TYPE'] ?? ''))[0]));
    if ($ct !== 'application/x-www-form-urlencoded') return [];
    parse_str(aiws_small_body(65536), $f);
    return array_map(fn($v) => is_string($v) ? $v : '', array_filter($f, 'is_string', ARRAY_FILTER_USE_KEY));
}

function aiws_form_check(array $form): bool
{
    $cookie = $_COOKIE[AIWS_FORM_COOKIE] ?? '';
    $field = $form['csrf'] ?? '';
    return is_string($cookie) && strlen($cookie) === 43 && is_string($field) && hash_equals($cookie, $field)
        && aiws_same_origin($_SERVER, aiws_config()['site_url']);
}

/* ---- Throttle ----------------------------------------------------------------------------- */
// The brakes on sign-in. None of them can keep the owner out for good, and each refuses before any
// password check, with the same answer as a wrong password:
//  - per address: 10 tries in 15 minutes (row ip:<address>);
//  - per account and address: 5 failures, then a wait that doubles from 30 s to 15 minutes (row
//    wait:<address>). A stranger's failures only ever hold up the stranger's own address. Failures with
//    an unknown name count too, so the wait says nothing about which names exist;
//  - the account, from all addresses together: signin_per_minute password checks a minute, first come
//    first served (row cap:all). With 25 a minute a guesser gets 13 million tries a year; a 12-character
//    password from the policy, even one of only lower-case letters, has 26^12 = 9.5e16 possibilities:
//    about 3.6 billion years for half of them. A browser holding a device cookie (set at a successful
//    sign-in, signed, bound to the account) has its own signin_per_minute_device on top (cap:device),
//    so the owner gets through while somebody hammers the name;
//  - the whole site: at most hash_slots password checks at once (lock files), so sign-in can never
//    take every PHP worker or its memory.

/**
 * What one visitor is, for the brakes: an IPv4 address, or a whole IPv6 /64 (one line or host usually
 * has a /64 and can use any address in it). From the client's own address, never an X-Forwarded-For
 * that did not come from the proxy.
 */
function aiws_throttle_net(string $ip): string
{
    $b = aiws_ip_bin($ip);
    if ($b === null) return $ip;
    if (strlen($b) === 4) return inet_ntop($b);
    return inet_ntop(substr($b, 0, 8) . str_repeat("\0", 8)) . '/64';
}

function aiws_throttle_ip(): string
{
    return 'ip:' . aiws_throttle_net(aiws_client_ip($_SERVER, (string) aiws_config()['trusted_proxy']));
}

function aiws_throttle_row(string $k): ?array
{
    $st = aiws_db()->prepare('SELECT * FROM throttle WHERE k = ?');
    $st->execute([$k]);
    return $st->fetch() ?: null;
}

/** Per address: 10 tries in 15 minutes. Counts this try and says whether it may go on. */
function aiws_throttle_address_try(): bool
{
    $k = aiws_throttle_ip();
    $now = time();
    $db = aiws_db();
    $db->prepare('DELETE FROM throttle WHERE k LIKE \'ip:%\' AND first < ?')->execute([$now - 900]);
    $db->prepare('INSERT INTO throttle (k, fails, first, until) VALUES (?, 1, ?, 0) ON CONFLICT(k) DO UPDATE SET fails = fails + 1')->execute([$k, $now]);
    return (int) aiws_throttle_row($k)['fails'] <= 10;
}

function aiws_throttle_address_clear(): void
{
    aiws_db()->prepare('DELETE FROM throttle WHERE k = ?')->execute([aiws_throttle_ip()]);
}

/** Looks at the address throttle without counting a try. */
function aiws_throttle_address_ok_peek(): bool
{
    $r = aiws_throttle_row(aiws_throttle_ip());
    return $r === null || (int) $r['first'] < time() - 900 || (int) $r['fails'] < 10;
}

function aiws_throttle_wait_key(): string
{
    return 'wait:' . aiws_throttle_net(aiws_client_ip($_SERVER, (string) aiws_config()['trusted_proxy']));
}

/** True while this address must wait after repeated failures. */
function aiws_throttle_waiting(): bool
{
    $r = aiws_throttle_row(aiws_throttle_wait_key());
    return $r !== null && (int) $r['until'] > time();
}

/** A failure from this address. The count starts over a day after the last failure. */
function aiws_throttle_wait_fail(): void
{
    $k = aiws_throttle_wait_key();
    $now = time();
    $db = aiws_db();
    $db->prepare('DELETE FROM throttle WHERE k LIKE \'wait:%\' AND first < ? AND until < ?')->execute([$now - 86400, $now]);
    $db->prepare('INSERT INTO throttle (k, fails, first, until) VALUES (?, 1, ?, 0) ON CONFLICT(k) DO UPDATE SET fails = fails + 1, first = excluded.first')->execute([$k, $now]);
    $fails = (int) aiws_throttle_row($k)['fails'];
    if ($fails >= 5) {
        $wait = (int) min(900, 30 * (2 ** min(10, $fails - 5)));
        $db->prepare('UPDATE throttle SET until = ? WHERE k = ?')->execute([$now + $wait, $k]);
    }
}

function aiws_throttle_wait_clear(): void
{
    aiws_db()->prepare('DELETE FROM throttle WHERE k = ?')->execute([aiws_throttle_wait_key()]);
}

/** Every brake back to nothing (aiws-reset-password). */
function aiws_throttle_clear_all(): void
{
    aiws_db()->query('DELETE FROM throttle');
}

/** Takes one password check from this minute's share: the device share first for a known browser. */
function aiws_throttle_cap_take(bool $device): bool
{
    $c = aiws_config();
    $window = intdiv(time(), 60) * 60;
    $buckets = [['cap:all', (int) $c['signin_per_minute']]];
    if ($device) array_unshift($buckets, ['cap:device', (int) $c['signin_per_minute_device']]);
    foreach ($buckets as [$k, $cap]) {
        if ($cap < 1) continue;
        // One statement: a new minute starts the count at 1; within the minute it grows only below the cap.
        $st = aiws_db()->prepare('INSERT INTO throttle (k, fails, first, until) VALUES (?, 1, ?, 0) ON CONFLICT(k) DO UPDATE
            SET fails = CASE WHEN first = excluded.first THEN fails + 1 ELSE 1 END, first = excluded.first
            WHERE first <> excluded.first OR fails < ?');
        $st->execute([$k, $window, $cap]);
        if ($st->rowCount() === 1) return true;
    }
    return false;
}

/* ---- Device cookie ------------------------------------------------------------------------- */

const AIWS_DEVICE_DAYS = 400;

function aiws_device_key(): string
{
    $k = aiws_meta('device_key');
    if ($k === null) {
        aiws_db()->prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (\'device_key\', ?)')->execute([aiws_random(32)]);
        $k = (string) aiws_meta('device_key');
    }
    return $k;
}

/** Moves on at a password change, "sign out everywhere" and aiws-reset-password: every device cookie signed before is worthless. */
function aiws_device_generation(): int
{
    return (int) aiws_meta('device_gen', '0');
}

function aiws_device_revoke_all(): void
{
    aiws_db()->query("INSERT INTO meta (k, v) VALUES ('device_gen', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1");
}

function aiws_device_mac(array $account, int $issued): string
{
    $gen = aiws_device_generation();
    return aiws_b64url(hash_hmac('sha256', "device\n$gen\n$issued\n{$account['name']}\n{$account['created']}", aiws_device_key(), true));
}

/** True when this browser carries a device cookie that this account signed. */
function aiws_device_ok(?array $account): bool
{
    $v = $_COOKIE[AIWS_DEVICE_COOKIE] ?? null;
    if ($account === null || !is_string($v) || !preg_match('/^([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/D', $v, $m)) return false;
    $issued = (int) $m[1];
    if ($issued > time() + 60 || $issued < time() - AIWS_DEVICE_DAYS * 86400) return false;
    return hash_equals(aiws_device_mac($account, $issued), $m[2]);
}

function aiws_device_set(array $account): void
{
    $t = time();
    aiws_cookie(AIWS_DEVICE_COOKIE, $t . '.' . aiws_device_mac($account, $t), AIWS_DEVICE_DAYS * 86400);
}

/* ---- Password checks, a few at a time ---------------------------------------------------------- */

/**
 * Runs $check while holding one of hash_slots lock files in the state folder: Argon2id takes 64 MiB and
 * real CPU, so only a few run at once for the whole site. null when no slot came free within hash_wait
 * seconds (the caller refuses without checking).
 */
function aiws_hash_slot(callable $check): ?bool
{
    $c = aiws_config();
    $n = max(1, (int) $c['hash_slots']);
    $deadline = microtime(true) + max(0.0, (float) $c['hash_wait']);
    $start = random_int(0, $n - 1);
    while (true) {
        for ($j = 0; $j < $n; $j++) {
            $i = ($start + $j) % $n;
            $f = @fopen($c['state_dir'] . "/hash-slot-$i.lock", 'c');
            if ($f === false) continue;
            if (flock($f, LOCK_EX | LOCK_NB)) {
                try {
                    return (bool) $check();
                } finally {
                    flock($f, LOCK_UN);
                    fclose($f);
                }
            }
            fclose($f);
        }
        if (microtime(true) >= $deadline) return null;
        usleep(50000);
    }
}

/* ---- TOTP and recovery codes ------------------------------------------------------------------ */

function aiws_b32_encode(string $bin): string
{
    $abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    $bits = '';
    foreach (str_split($bin) as $c) $bits .= str_pad(decbin(ord($c)), 8, '0', STR_PAD_LEFT);
    $out = '';
    foreach (str_split($bits, 5) as $chunk) $out .= $abc[bindec(str_pad($chunk, 5, '0'))];
    return $out;
}

function aiws_b32_decode(string $s): ?string
{
    $s = strtoupper(preg_replace('/[\s=]/', '', $s));
    if ($s === '' || !preg_match('/^[A-Z2-7]+$/D', $s)) return null;
    $bits = '';
    foreach (str_split($s) as $c) $bits .= str_pad(decbin(strpos('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', $c)), 5, '0', STR_PAD_LEFT);
    $out = '';
    foreach (str_split($bits, 8) as $byte) if (strlen($byte) === 8) $out .= chr(bindec($byte));
    return $out;
}

/** The 6-digit code of a step (RFC 4226 truncation over HMAC-SHA1). */
function aiws_totp_code(string $secretB32, int $step): string
{
    $key = aiws_b32_decode($secretB32) ?? '';
    $mac = hash_hmac('sha1', pack('N2', ($step >> 32) & 0xffffffff, $step & 0xffffffff), $key, true);
    $o = ord($mac[19]) & 0x0f;
    $n = ((ord($mac[$o]) & 0x7f) << 24) | (ord($mac[$o + 1]) << 16) | (ord($mac[$o + 2]) << 8) | ord($mac[$o + 3]);
    return str_pad((string) ($n % 1000000), 6, '0', STR_PAD_LEFT);
}

/** The step a code belongs to (now, or one step either side), when it is later than $lastStep; else null. */
function aiws_totp_match(string $secretB32, string $code, int $now, int $lastStep): ?int
{
    if (!preg_match('/^[0-9]{6}$/D', $code)) return null;
    $step = intdiv($now, AIWS_TOTP_PERIOD);
    foreach ([$step - 1, $step, $step + 1] as $s) {
        if ($s > $lastStep && hash_equals(aiws_totp_code($secretB32, $s), $code)) return $s;
    }
    return null;
}

function aiws_recovery_normal(string $code): string
{
    return strtolower(preg_replace('/[\s-]/', '', $code));
}

/** Ten new one-time codes (the old ones stop working); returns them once, keeps only their hashes. */
function aiws_recovery_new(): array
{
    $db = aiws_db();
    $db->query('DELETE FROM recovery_codes');
    $codes = [];
    $ins = $db->prepare('INSERT INTO recovery_codes (hash, used) VALUES (?, 0)');
    for ($i = 0; $i < 10; $i++) {
        $raw = strtolower(aiws_b32_encode(random_bytes(8)));                  // 64 bits
        $code = substr($raw, 0, 4) . '-' . substr($raw, 4, 4) . '-' . substr($raw, 8, 4);
        $codes[] = $code;
        $ins->execute([aiws_hash(aiws_recovery_normal($code))]);
    }
    return $codes;
}

/** Uses up a recovery code; true when it was one and unused. Atomic: a code works once. */
function aiws_recovery_use(string $code): bool
{
    $n = aiws_recovery_normal($code);
    if (!preg_match('/^[a-z2-7]{12}$/D', $n)) return false;
    $st = aiws_db()->prepare('UPDATE recovery_codes SET used = 1 WHERE hash = ? AND used = 0');
    $st->execute([aiws_hash($n)]);
    return $st->rowCount() === 1;
}

/** The second factor: a TOTP code (moves the last-used step on) or a recovery code. */
function aiws_second_factor_ok(array $account, string $code): bool
{
    $code = trim($code);
    $step = aiws_totp_match((string) $account['totp_secret'], $code, time(), (int) $account['totp_last_step']);
    if ($step !== null) {
        // Only one sign-in can take a step: the update succeeds only while the step is still newer.
        $st = aiws_db()->prepare('UPDATE account SET totp_last_step = ? WHERE id = 1 AND totp_last_step < ?');
        $st->execute([$step, $step]);
        return $st->rowCount() === 1;
    }
    return $code !== '' && aiws_recovery_use($code);
}

/* ---- Sign-in ---------------------------------------------------------------------------------- */

/** GET /login and GET / in password mode. */
function aiws_password_login_page(string $return, int $status = 200, string $message = ''): never
{
    if (!aiws_account()) aiws_page_problem(503, 'Not set up yet', 'This ' . AIWS_PRODUCT . ' has no account yet. Ask the server\'s administrator for the setup link (aiws-setup-link).');
    // One wording for every refusal (also while throttled): the page shows it for any refused status, never a wait time.
    // The code field is always there and optional: the page never says whether the second factor is on.
    aiws_page_landing($message !== '' ? 'error' : '', 'Sign in', '', $status, 'password', aiws_form_token(), null, 0, $return);
}

/** POST /login. */
function aiws_password_login_post(string $return): never
{
    $form = aiws_form_body();
    if (!aiws_form_check($form)) aiws_page_problem(403, 'Sign-in refused', 'The form was too old or came from another site. Open the sign-in page again.');
    $refuse = function () use ($return): never {
        error_log('aiws: sign-in refused from ' . aiws_client_ip($_SERVER, (string) aiws_config()['trusted_proxy']));
        aiws_password_login_page($return, 401, AIWS_REFUSAL);
    };
    // The brakes first: refused by any of them, no password check at all.
    if (!aiws_throttle_address_try() || aiws_throttle_waiting()) $refuse();
    $account = aiws_account();
    if (!aiws_throttle_cap_take(aiws_device_ok($account))) $refuse();
    $name = (string) ($form['username'] ?? '');
    $password = (string) ($form['password'] ?? '');
    $known = $account !== null && hash_equals((string) $account['name'], $name);
    // Exactly one password check past the brakes, so the answer takes as long for a known and an unknown name.
    $passOk = aiws_hash_slot(fn() => password_verify(substr($password, 0, 1024), $known ? (string) $account['hash'] : aiws_pw_dummy()));
    if ($passOk === null) $refuse();                       // every slot busy: refused unchecked, not counted
    if (!$known || !$passOk) { aiws_throttle_wait_fail(); $refuse(); }
    if ($account['totp_secret'] !== null && !aiws_second_factor_ok($account, (string) ($form['code'] ?? ''))) {
        aiws_throttle_wait_fail();
        $refuse();
    }
    aiws_throttle_wait_clear();
    aiws_throttle_address_clear();
    if (password_needs_rehash((string) $account['hash'], defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_BCRYPT)) {
        // Only over the hash just checked: a password changed meanwhile is never put back.
        aiws_db()->prepare('UPDATE account SET hash = ?, updated = ? WHERE id = 1 AND hash = ?')->execute([aiws_pw_hash($password), time(), $account['hash']]);
    }
    aiws_device_set($account);
    aiws_password_session_start((string) $account['name']);
    aiws_redirect(aiws_safe_return($return));
}

/** A fresh session (a new cookie value always: no fixation), with the password just given. */
function aiws_password_session_start(string $name): void
{
    $old = aiws_session_lookup();
    if ($old) aiws_session_end((string) $old['id'], 'replaced by a sign-in');
    aiws_session_create('local:' . $name, $name, '', aiws_config()['session_max'], null, 'password');
}

/* ---- First run -------------------------------------------------------------------------------- */

const AIWS_SETUP_TTL = 3600;

/** A new setup token (earlier ones stop working). Only while no account exists. */
function aiws_setup_token_new(): string
{
    if (aiws_account()) throw new RuntimeException('An account exists already: use aiws-reset-password instead.');
    $t = aiws_random(32);
    $db = aiws_db();
    $db->query('DELETE FROM setup_tokens');
    $db->prepare('INSERT INTO setup_tokens (hash, expires) VALUES (?, ?)')->execute([aiws_hash($t), time() + AIWS_SETUP_TTL]);
    return $t;
}

function aiws_setup_token_ok(mixed $t): bool
{
    if (!is_string($t) || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $t) || aiws_account()) return false;
    $st = aiws_db()->prepare('SELECT expires FROM setup_tokens WHERE hash = ?');
    $st->execute([aiws_hash($t)]);
    $exp = $st->fetchColumn();
    return $exp !== false && (int) $exp > time();
}

function aiws_not_found(): never
{
    aiws_page_problem(404, 'Not found', 'There is nothing here.');
}

/** The setup token's expiry time, when it is valid; else null. */
function aiws_setup_token_expires(mixed $t): ?int
{
    if (!aiws_setup_token_ok($t)) return null;
    $st = aiws_db()->prepare('SELECT expires FROM setup_tokens WHERE hash = ?');
    $st->execute([aiws_hash((string) $t)]);
    return (int) $st->fetchColumn();
}

/**
 * GET /setup?token=… moves a valid token out of the address: into a __Host- cookie of this browser that
 * lasts no longer than the token, then a redirect to the bare /setup, so the token is not left in the
 * history, a Referer or a log. GET /setup then shows the form to that browser only.
 */
function aiws_setup_get(): never
{
    $inUrl = isset($_GET['token']);
    $token = $inUrl ? $_GET['token'] : ($_COOKIE[AIWS_SETUP_COOKIE] ?? null);
    $expires = aiws_throttle_address_ok_peek() ? aiws_setup_token_expires($token) : null;
    if ($expires === null) {
        aiws_throttle_address_try();
        if (!$inUrl && isset($_COOKIE[AIWS_SETUP_COOKIE])) aiws_cookie(AIWS_SETUP_COOKIE, '', 0);
        aiws_not_found();
    }
    if ($inUrl) {
        aiws_cookie(AIWS_SETUP_COOKIE, (string) $token, max(1, $expires - time()));
        header('Cache-Control: no-store');
        header('Location: /setup', true, 303);
        exit;
    }
    aiws_page_setup('', aiws_form_token());
}

/** POST /setup: token, username, password, password2, csrf. */
function aiws_setup_post(): never
{
    $form = aiws_form_body();
    if (!aiws_form_check($form)) aiws_page_problem(403, 'Setup refused', 'The form was too old or came from another site. Open the setup link again.');
    $token = $_COOKIE[AIWS_SETUP_COOKIE] ?? '';             // only from this browser's cookie, never from the form
    if (!aiws_throttle_address_ok_peek() || !aiws_setup_token_ok($token)) {
        aiws_throttle_address_try();
        aiws_not_found();
    }
    $name = $form['username'] ?? '';
    $pw = $form['password'] ?? '';
    $problem = !aiws_username_ok($name) ? 'A user name is 3 to 32 of a-z, 0-9, dot, underscore and dash.'
        : (aiws_pw_policy($name, $pw) ?? (!hash_equals($pw, (string) ($form['password2'] ?? '')) ? 'The two passwords are not the same.' : null));
    if ($problem !== null) aiws_page_setup('', aiws_form_token(), $problem, 400);
    $db = aiws_db();
    $now = time();
    try {
        // id is always 1: a second setup, even at the same moment, fails on the primary key.
        $db->prepare('INSERT INTO account (id, name, hash, created, updated) VALUES (1, ?, ?, ?, ?)')->execute([$name, aiws_pw_hash($pw), $now, $now]);
    } catch (PDOException) {
        aiws_not_found();
    }
    $db->query('DELETE FROM setup_tokens');
    aiws_cookie(AIWS_SETUP_COOKIE, '', 0);
    aiws_throttle_address_clear();
    aiws_device_set(aiws_account());
    aiws_password_session_start($name);
    aiws_redirect('/chat');
}

/* ---- Re-authentication and the account API ------------------------------------------------- */

/** Sensitive changes need the password given within reauth_seconds (password mode). */
function aiws_reauth_require(array $session): void
{
    if ((string) ($session['kind'] ?? '') !== 'password') return;
    if (time() - (int) ($session['reauth'] ?? 0) > aiws_config()['reauth_seconds']) {
        throw new AiwsHttpError(403, 'reauth_required', 'Give your password again first.');
    }
}

const AIWS_REAUTH_TRIES = 5;

/**
 * The password again, inside a live session (re-authentication, password change, second factor off).
 * Its own count per session: the 5th wrong password ends the session, which must sign in again. The
 * sign-in brakes never apply here, so a stranger hammering the sign-in cannot stop the owner.
 */
function aiws_password_check(array $session, mixed $password): void
{
    $db = aiws_db();
    // Count the try before checking, so parallel requests cannot get more than five checks.
    $st = $db->prepare('UPDATE sessions SET reauth_fails = reauth_fails + 1 WHERE id = ? AND reauth_fails < ?');
    $st->execute([$session['id'], AIWS_REAUTH_TRIES]);
    if ($st->rowCount() !== 1) aiws_reauth_exhausted($session);
    $account = aiws_account();
    $ok = $account !== null && is_string($password) && $password !== ''
        ? aiws_hash_slot(fn() => password_verify(substr($password, 0, 1024), (string) $account['hash']))
        : false;
    if ($ok === null) {
        $db->prepare('UPDATE sessions SET reauth_fails = reauth_fails - 1 WHERE id = ? AND reauth_fails > 0')->execute([$session['id']]);
        throw new AiwsHttpError(503, 'busy', 'Too many password checks at once. Try again in a moment.');
    }
    if ($ok) {
        $db->prepare('UPDATE sessions SET reauth_fails = 0 WHERE id = ?')->execute([$session['id']]);
        return;
    }
    $st = $db->prepare('SELECT reauth_fails FROM sessions WHERE id = ?');
    $st->execute([$session['id']]);
    if ((int) $st->fetchColumn() >= AIWS_REAUTH_TRIES) aiws_reauth_exhausted($session);
    throw new AiwsHttpError(403, 'wrong_password', 'That password did not work.');
}

function aiws_reauth_exhausted(array $session): never
{
    aiws_session_end((string) $session['id'], 'too many wrong passwords');
    aiws_cookie(AIWS_SESSION_COOKIE, '', 0);
    throw new AiwsHttpError(401, 'signed_out', 'Too many wrong passwords. Sign in again.');
}

function aiws_mark_reauth(array $session): void
{
    aiws_db()->prepare('UPDATE sessions SET reauth = ? WHERE id = ?')->execute([time(), $session['id']]);
}

/** /api/account… */
function aiws_api_account(string $rest): never
{
    $session = aiws_session_require();
    $method = aiws_method();
    if (aiws_auth_mode() !== 'password') {
        if ($rest === '' && $method === 'GET') aiws_json(200, ['name' => $session['name'], 'auth' => 'oidc']);
        throw new AiwsHttpError(404, 'not_found', 'Not found.');
    }
    if ($method !== 'GET') aiws_csrf_require($session);
    $body = $method === 'GET' ? [] : aiws_json_body();
    $account = aiws_account();
    if (!$account) throw new AiwsHttpError(404, 'not_found', 'No account.');
    $key = $method . ' ' . $rest;
    switch ($key) {
        case 'GET ':
            $n = (int) aiws_db()->query("SELECT COUNT(*) FROM sessions WHERE kind = 'password'")->fetchColumn();
            aiws_json(200, ['name' => $account['name'], 'auth' => 'password', 'totp' => $account['totp_secret'] !== null, 'sessions' => $n,
                'reauthUntil' => ((int) $session['reauth'] + aiws_config()['reauth_seconds']) * 1000]);
        case 'POST reauth':
            aiws_password_check($session, $body['password'] ?? null);
            aiws_mark_reauth($session);
            aiws_json(200, ['ok' => true, 'reauthUntil' => (time() + aiws_config()['reauth_seconds']) * 1000]);
        case 'POST password':
            aiws_password_check($session, $body['current'] ?? null);
            $new = $body['new'] ?? null;
            if (!is_string($new)) throw new AiwsHttpError(400, 'bad_password', 'Give the new password.');
            $problem = aiws_pw_policy((string) $account['name'], $new);
            if ($problem !== null) throw new AiwsHttpError(400, 'bad_password', $problem);
            $db = aiws_db();
            // Only over the hash that was just checked: of two changes at once, one wins and the other is told.
            $st = $db->prepare('UPDATE account SET hash = ?, updated = ? WHERE id = 1 AND hash = ?');
            $st->execute([aiws_pw_hash($new), time(), $account['hash']]);
            if ($st->rowCount() !== 1) throw new AiwsHttpError(409, 'changed', 'The password was changed meanwhile. Load the page again.');
            foreach ($db->query('SELECT id FROM sessions')->fetchAll(PDO::FETCH_COLUMN) as $id) if ($id !== $session['id']) aiws_session_end((string) $id, 'password changed');
            $db->query('DELETE FROM previews');                          // this session stays, its open previews do not
            aiws_device_revoke_all();
            aiws_device_set($account);                                   // this browser keeps its share, with a fresh cookie
            aiws_mark_reauth($session);
            aiws_json(200, ['ok' => true]);
        case 'POST totp/start':
            aiws_reauth_require($session);
            if ($account['totp_secret'] !== null) throw new AiwsHttpError(409, 'totp_on', 'The second factor is on already. Switch it off first.');
            $secret = aiws_b32_encode(random_bytes(20));
            $st = aiws_db()->prepare('UPDATE account SET totp_pending = ?, updated = ? WHERE id = 1 AND totp_secret IS NULL');
            $st->execute([$secret, time()]);
            if ($st->rowCount() !== 1) throw new AiwsHttpError(409, 'totp_on', 'The second factor is on already. Switch it off first.');
            $label = rawurlencode(AIWS_PRODUCT . ':' . $account['name']);
            aiws_json(200, ['secret' => $secret, 'uri' => "otpauth://totp/$label?secret=$secret&issuer=" . rawurlencode(AIWS_PRODUCT) . '&algorithm=SHA1&digits=6&period=30']);
        case 'POST totp/confirm':
            aiws_reauth_require($session);
            if ($account['totp_pending'] === null) throw new AiwsHttpError(409, 'totp_not_started', 'Start setting up the second factor first.');
            $step = aiws_totp_match((string) $account['totp_pending'], (string) ($body['code'] ?? ''), time(), 0);
            if ($step === null) throw new AiwsHttpError(400, 'bad_code', 'That code is not right. Check the time on your phone and try the next code.');
            // The secret that was read and checked, and only while it is still the pending one: of two
            // confirmations at once, one switches the factor on and the other changes nothing.
            $st = aiws_db()->prepare('UPDATE account SET totp_secret = ?, totp_pending = NULL, totp_last_step = ?, updated = ? WHERE id = 1 AND totp_pending = ? AND totp_secret IS NULL');
            $st->execute([$account['totp_pending'], $step, time(), $account['totp_pending']]);
            if ($st->rowCount() !== 1) throw new AiwsHttpError(409, 'totp_not_started', 'The second factor was set up meanwhile. Load the page again.');
            aiws_json(200, ['recovery' => aiws_recovery_new()]);
        case 'DELETE totp':
            aiws_password_check($session, $body['password'] ?? null);
            aiws_db()->prepare('UPDATE account SET totp_secret = NULL, totp_pending = NULL, totp_last_step = 0, updated = ? WHERE id = 1')->execute([time()]);
            aiws_db()->query('DELETE FROM recovery_codes');
            aiws_mark_reauth($session);
            aiws_json(200, ['ok' => true]);
        case 'POST signout-all':
            foreach (aiws_db()->query('SELECT id FROM sessions')->fetchAll(PDO::FETCH_COLUMN) as $id) aiws_session_end((string) $id, 'signed out everywhere');
            aiws_device_revoke_all();
            aiws_device_set($account);
            aiws_cookie(AIWS_SESSION_COOKIE, '', 0);
            aiws_json(200, ['next' => '/']);
    }
    throw new AiwsHttpError(404, 'not_found', 'Not found.');
}
