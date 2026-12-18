<?php
declare(strict_types=1);

/**
 * ID token verification: RS256 only, key chosen by kid from the provider's JWKS.
 * Every check names itself in the exception, so the tests can tell which one fired.
 */

final class AiwsTokenError extends RuntimeException {}

function aiws_b64url(string $bin): string
{
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

/** Strict base64url; null for anything else. */
function aiws_b64url_decode(string $s): ?string
{
    if ($s === '' || !preg_match('/^[A-Za-z0-9_-]+$/', $s)) return null;
    $bin = base64_decode(strtr($s, '-_', '+/') . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
    return $bin === false ? null : $bin;
}

function aiws_der_len(int $n): string
{
    if ($n < 0x80) return chr($n);
    $out = '';
    while ($n > 0) { $out = chr($n & 0xff) . $out; $n >>= 8; }
    return chr(0x80 | strlen($out)) . $out;
}

function aiws_der(int $tag, string $content): string
{
    return chr($tag) . aiws_der_len(strlen($content)) . $content;
}

function aiws_der_uint(string $bytes): string
{
    $bytes = ltrim($bytes, "\0");
    if ($bytes === '' || ord($bytes[0]) & 0x80) $bytes = "\0" . $bytes;
    return aiws_der(0x02, $bytes);
}

/** PEM public key for an RSA JWK (n, e), or null when the JWK is not a usable RS256 signing key. */
function aiws_jwk_to_pem(array $jwk): ?string
{
    if (($jwk['kty'] ?? null) !== 'RSA') return null;
    if (isset($jwk['use']) && $jwk['use'] !== 'sig') return null;
    if (isset($jwk['alg']) && $jwk['alg'] !== 'RS256') return null;
    $n = is_string($jwk['n'] ?? null) ? aiws_b64url_decode($jwk['n']) : null;
    $e = is_string($jwk['e'] ?? null) ? aiws_b64url_decode($jwk['e']) : null;
    if ($n === null || $e === null) return null;
    if (strlen(ltrim($n, "\0")) < 256) return null; // under 2048 bits
    $rsa = aiws_der(0x30, aiws_der_uint($n) . aiws_der_uint($e));
    $algo = aiws_der(0x30, aiws_der(0x06, "\x2a\x86\x48\x86\xf7\x0d\x01\x01\x01") . "\x05\x00");
    $spki = aiws_der(0x30, $algo . aiws_der(0x03, "\0" . $rsa));
    return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($spki), 64, "\n") . "-----END PUBLIC KEY-----\n";
}

/** The kid named in a token's header, or null. Used to decide whether the JWKS needs fetching again. */
function aiws_jwt_kid(string $jwt): ?string
{
    $h = aiws_b64url_decode(explode('.', $jwt)[0] ?? '');
    $header = $h === null ? null : json_decode($h, true);
    $kid = is_array($header) ? ($header['kid'] ?? null) : null;
    return is_string($kid) && $kid !== '' ? $kid : null;
}

/**
 * Verifies an ID token and returns its claims.
 * $expect: issuer, audience, nonce, now (optional), leeway (optional), max_age (optional, seconds since iat).
 */
function aiws_jwt_verify(string $jwt, array $jwks, array $expect): array
{
    $parts = explode('.', $jwt);
    if (count($parts) !== 3) throw new AiwsTokenError('malformed token');
    [$h64, $p64, $s64] = $parts;
    $hraw = aiws_b64url_decode($h64);
    $praw = aiws_b64url_decode($p64);
    $sig = aiws_b64url_decode($s64);
    $header = $hraw === null ? null : json_decode($hraw, true);
    $claims = $praw === null ? null : json_decode($praw, true);
    if (!is_array($header) || !is_array($claims)) throw new AiwsTokenError('malformed token');
    if (($header['alg'] ?? null) !== 'RS256') throw new AiwsTokenError('unexpected algorithm');
    if (isset($header['crit'])) throw new AiwsTokenError('unsupported critical header');
    if ($sig === null) throw new AiwsTokenError('missing signature');
    $kid = $header['kid'] ?? null;
    if (!is_string($kid) || $kid === '') throw new AiwsTokenError('missing key id');

    $pem = null;
    foreach ($jwks['keys'] ?? [] as $jwk) {
        if (is_array($jwk) && ($jwk['kid'] ?? null) === $kid) { $pem = aiws_jwk_to_pem($jwk); break; }
    }
    if ($pem === null) throw new AiwsTokenError('unknown key id');
    $pub = openssl_pkey_get_public($pem);
    if ($pub === false || openssl_verify($h64 . '.' . $p64, $sig, $pub, OPENSSL_ALGO_SHA256) !== 1) {
        throw new AiwsTokenError('bad signature');
    }

    $now = (int) ($expect['now'] ?? time());
    $leeway = (int) ($expect['leeway'] ?? 60);
    if (($claims['iss'] ?? null) !== $expect['issuer']) throw new AiwsTokenError('wrong issuer');
    $aud = $claims['aud'] ?? null;
    $auds = is_array($aud) ? $aud : [$aud];
    if (!in_array($expect['audience'], $auds, true)) throw new AiwsTokenError('wrong audience');
    if ((count($auds) > 1 || isset($claims['azp'])) && ($claims['azp'] ?? null) !== $expect['audience']) {
        throw new AiwsTokenError('wrong authorized party');
    }
    if (!is_int($claims['exp'] ?? null) || $claims['exp'] <= $now - $leeway) throw new AiwsTokenError('expired');
    if (!is_int($claims['iat'] ?? null) || $claims['iat'] > $now + $leeway) throw new AiwsTokenError('issued in the future');
    $maxAge = (int) ($expect['max_age'] ?? 600);
    if ($claims['iat'] < $now - $maxAge) throw new AiwsTokenError('issued too long ago');
    $nonce = (string) ($expect['nonce'] ?? '');
    if ($nonce === '' || !is_string($claims['nonce'] ?? null) || !hash_equals($nonce, $claims['nonce'])) {
        throw new AiwsTokenError('nonce mismatch');
    }
    if (!is_string($claims['sub'] ?? null) || $claims['sub'] === '' || strlen($claims['sub']) > 255) {
        throw new AiwsTokenError('missing subject');
    }
    return $claims;
}
