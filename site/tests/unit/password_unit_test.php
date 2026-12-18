<?php
declare(strict_types=1);

suite('password sign-in: pieces');

test('TOTP matches the RFC 6238 test vectors (SHA-1, last 6 digits)', function () {
    $secret = aiws_b32_encode('12345678901234567890');
    eq('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', $secret);
    foreach ([59 => '287082', 1111111109 => '081804', 1111111111 => '050471', 1234567890 => '005924', 2000000000 => '279037', 20000000000 => '353130'] as $t => $code) {
        eq($code, aiws_totp_code($secret, intdiv($t, 30)), "t=$t");
    }
});

test('base32 goes both ways, and refuses what is not base32', function () {
    foreach (['', 'a', 'ab', 'abc', 'abcd', 'abcde', random_bytes(20)] as $bin) if ($bin !== '') eq($bin, aiws_b32_decode(aiws_b32_encode($bin)));
    eq(null, aiws_b32_decode('not base32!'));
    eq(null, aiws_b32_decode('1'));
});

test('a TOTP code: this step or one either side, never one already used, never anything but six digits', function () {
    $s = aiws_b32_encode(random_bytes(20));
    $now = 1_800_000_000;
    $step = intdiv($now, 30);
    eq($step, aiws_totp_match($s, aiws_totp_code($s, $step), $now, 0));
    eq($step - 1, aiws_totp_match($s, aiws_totp_code($s, $step - 1), $now, 0));
    eq($step + 1, aiws_totp_match($s, aiws_totp_code($s, $step + 1), $now, 0));
    eq(null, aiws_totp_match($s, aiws_totp_code($s, $step - 2), $now, 0), 'two steps old');
    eq(null, aiws_totp_match($s, aiws_totp_code($s, $step), $now, $step), 'replay of a used step');
    eq(null, aiws_totp_match($s, aiws_totp_code($s, $step - 1), $now, $step), 'an older step after a newer one was used');
    foreach (['', '12345', '1234567', 'abcdef', ' 123456', '123 456'] as $bad) eq(null, aiws_totp_match($s, $bad, $now, 0), json_encode($bad));
});

test('passwords: at least 12, not the user name, not a common one', function () {
    eq(null, aiws_pw_policy('owner', 'a long and fine password'));
    ok(aiws_pw_policy('owner', 'short') !== null, 'short');
    ok(aiws_pw_policy('averylongname', 'AveryLongName') !== null, 'the user name');
    ok(aiws_pw_policy('owner', 'password1234') !== null, 'common');
    ok(aiws_pw_policy('owner', 'aaaaaaaaaaaaaaaa') !== null, 'one character');
    ok(aiws_pw_policy('owner', str_repeat('x', 1025) . 'y') !== null, 'too long');
});

test('user names: 3 to 32 of a-z 0-9 . _ -', function () {
    foreach (['owner', 'a.b_c-d', str_repeat('a', 32)] as $ok) eq(true, aiws_username_ok($ok));
    foreach (['ab', 'Owner', 'a b', 'a/b', str_repeat('a', 33), "a\nb", ['x'], null] as $bad) eq(false, aiws_username_ok($bad));
});

test('a password hash is Argon2id where PHP has it', function () {
    $h = aiws_pw_hash('a long and fine password');
    ok(str_starts_with($h, defined('PASSWORD_ARGON2ID') ? '$argon2id$' : '$2y$12$'), $h);
    ok(password_verify('a long and fine password', $h));
});

test('settings: site_url must be set; nothing names a real place by default', function () {
    $c = aiws_config();
    eq('password', $c['auth']);
    eq('', $c['site_url']);
    eq('', $c['issuer']);
    eq('', $c['trusted_proxy']);
    contains('site_url is not set', (string) aiws_config_problem());
});
