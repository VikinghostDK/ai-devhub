<?php
declare(strict_types=1);

/** A very small test runner: test('name', fn) registers, run_tests() runs and prints a summary. */

$GLOBALS['aiws_tests'] = [];
$GLOBALS['aiws_results'] = ['pass' => 0, 'fail' => 0, 'failures' => []];

final class AssertionFailed extends RuntimeException {}

function test(string $name, callable $fn): void
{
    $GLOBALS['aiws_tests'][] = [$GLOBALS['aiws_suite'] ?? '', $name, $fn];
}

function suite(string $name): void
{
    $GLOBALS['aiws_suite'] = $name;
}

function ok(mixed $cond, string $msg = 'expected true'): void
{
    if ($cond !== true) throw new AssertionFailed($msg);
}

function eq(mixed $expected, mixed $actual, string $msg = ''): void
{
    if ($expected !== $actual) {
        throw new AssertionFailed(($msg ? $msg . ': ' : '') . 'expected ' . var_export($expected, true) . ', got ' . var_export($actual, true));
    }
}

function contains(string $needle, string $haystack, string $msg = ''): void
{
    if (!str_contains($haystack, $needle)) {
        throw new AssertionFailed(($msg ? $msg . ': ' : '') . 'expected to find ' . var_export($needle, true) . ' in ' . var_export(substr($haystack, 0, 600), true));
    }
}

function throws(callable $fn, string $class, ?string $message = null): void
{
    try {
        $fn();
    } catch (Throwable $e) {
        if (!$e instanceof $class) throw new AssertionFailed("expected $class, got " . get_class($e) . ': ' . $e->getMessage());
        if ($message !== null && $e->getMessage() !== $message) {
            throw new AssertionFailed("expected message '$message', got '" . $e->getMessage() . "'");
        }
        return;
    }
    throw new AssertionFailed("expected $class to be thrown");
}

function run_tests(?string $filter = null): int
{
    foreach ($GLOBALS['aiws_tests'] as [$suite, $name, $fn]) {
        $full = ($suite !== '' ? $suite . ' > ' : '') . $name;
        if ($filter !== null && !str_contains($full, $filter)) continue;
        $t = microtime(true);
        try {
            $fn();
            $GLOBALS['aiws_results']['pass']++;
            printf("  ok    %s (%d ms)\n", $full, (int) ((microtime(true) - $t) * 1000));
        } catch (Throwable $e) {
            $GLOBALS['aiws_results']['fail']++;
            $GLOBALS['aiws_results']['failures'][] = $full;
            printf("  FAIL  %s\n        %s: %s\n        at %s:%d\n", $full, get_class($e), $e->getMessage(), basename($e->getFile()), $e->getLine());
        }
    }
    $r = $GLOBALS['aiws_results'];
    foreach ($GLOBALS['aiws_skips'] ?? [] as $why) printf("  skip  %s\n", $why);
    printf("\nphp tests: %d passed, %d failed%s\n", $r['pass'], $r['fail'], empty($GLOBALS['aiws_skips']) ? '' : ', ' . count($GLOBALS['aiws_skips']) . ' checks skipped');
    return $r['fail'] === 0 ? 0 : 1;
}

/** A test RSA key pair and helpers to mint tokens with it (shared by the unit tests and the mock provider). */
function test_keypair(): array
{
    static $pair = null;
    if ($pair) return $pair;
    $res = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
    openssl_pkey_export($res, $pem);
    $d = openssl_pkey_get_details($res);
    $jwk = ['kty' => 'RSA', 'use' => 'sig', 'alg' => 'RS256', 'kid' => 'k1', 'n' => aiws_b64url($d['rsa']['n']), 'e' => aiws_b64url($d['rsa']['e'])];
    return $pair = ['private' => $pem, 'jwk' => $jwk];
}

function test_sign(array $header, array $claims, string $privatePem): string
{
    $input = aiws_b64url(json_encode($header)) . '.' . aiws_b64url(json_encode($claims));
    openssl_sign($input, $sig, $privatePem, OPENSSL_ALGO_SHA256);
    return $input . '.' . aiws_b64url($sig);
}
