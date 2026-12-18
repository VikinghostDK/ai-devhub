<?php
declare(strict_types=1);

/**
 * A stand-in for an OpenID Connect provider, run with `php -S` by the harness.
 * Same endpoints and rules as the real one where the site depends on them: exact redirect URI,
 * S256 PKCE, single-use 60 s codes, client_secret_basic (form-decoded), RS256 ID tokens with kid,
 * bearer userinfo that fails once the permission is withdrawn.
 * control.json in MOCK_OIDC_DIR decides how it misbehaves: mode (see mock_id_token), revoked, deny.
 */

require __DIR__ . '/../src/jwt.php';

$dir = getenv('MOCK_OIDC_DIR');
$issuer = getenv('MOCK_ISSUER');
const CLIENT_ID = 'aiws-test';
const CLIENT_SECRET = 's3cret &=+ with spaces';

function mock_json(int $status, array $body): never
{
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($body, JSON_UNESCAPED_SLASHES);
    exit;
}

/** Reads and updates state.json under a lock. */
function mock_state(string $dir, ?callable $change = null): array
{
    $fh = fopen("$dir/state.json", 'c+');
    flock($fh, LOCK_EX);
    $state = json_decode(stream_get_contents($fh) ?: '{}', true) ?: [];
    $state += ['codes' => [], 'tokens' => [], 'userinfo_calls' => 0, 'token_calls' => 0];
    if ($change) {
        $state = $change($state);
        ftruncate($fh, 0);
        rewind($fh);
        fwrite($fh, json_encode($state));
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $state;
}

function mock_control(string $dir): array
{
    return (json_decode((string) @file_get_contents("$dir/control.json"), true) ?: []) + ['mode' => 'ok', 'revoked' => false, 'deny' => false, 'no_silent' => false, 'sub' => '7', 'name' => 'personal', 'expires_in' => 3600];
}

function mock_key(string $dir): array
{
    $pem = file_get_contents("$dir/key.pem");
    $d = openssl_pkey_get_details(openssl_pkey_get_private($pem));
    return ['pem' => $pem, 'jwk' => ['kty' => 'RSA', 'use' => 'sig', 'alg' => 'RS256', 'kid' => 'mock-1', 'n' => aiws_b64url($d['rsa']['n']), 'e' => aiws_b64url($d['rsa']['e'])]];
}

function mock_sign(array $header, array $claims, string $pem): string
{
    $input = aiws_b64url(json_encode($header)) . '.' . aiws_b64url(json_encode($claims));
    openssl_sign($input, $sig, $pem, OPENSSL_ALGO_SHA256);
    return $input . '.' . aiws_b64url($sig);
}

/** The ID token, honest or broken as control.json's mode says. */
function mock_id_token(array $code, array $ctl, string $dir, string $issuer): string
{
    $now = time();
    $claims = ['iss' => $issuer, 'sub' => $ctl['sub'], 'aud' => CLIENT_ID, 'iat' => $now, 'exp' => $now + 3600,
        'name' => $ctl['name'], 'preferred_username' => $ctl['name'], 'nonce' => $code['nonce']];
    $header = ['alg' => 'RS256', 'typ' => 'JWT', 'kid' => 'mock-1'];
    $pem = mock_key($dir)['pem'];
    switch ($ctl['mode']) {
        case 'wrong_aud': $claims['aud'] = 'some-other-app'; break;
        case 'wrong_iss': $claims['iss'] = 'https://evil.example'; break;
        case 'expired': $claims['iat'] = $now - 7200; $claims['exp'] = $now - 3600; break;
        case 'wrong_nonce': $claims['nonce'] = 'not-the-nonce'; break;
        case 'no_nonce': unset($claims['nonce']); break;
        case 'unknown_kid': $header['kid'] = 'mock-9'; break;
        case 'bad_sig':
            [$h, $p, $s] = explode('.', mock_sign($header, $claims, $pem));
            $sig = aiws_b64url_decode($s);
            $sig[5] = chr(ord($sig[5]) ^ 0x40);
            return "$h.$p." . aiws_b64url($sig);
        case 'other_key':
            $k = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
            openssl_pkey_export($k, $otherPem);
            return mock_sign($header, $claims, $otherPem);
        case 'alg_none':
            return aiws_b64url(json_encode(['alg' => 'none', 'typ' => 'JWT'])) . '.' . aiws_b64url(json_encode($claims)) . '.';
        case 'hs256':
            $header['alg'] = 'HS256';
            $input = aiws_b64url(json_encode($header)) . '.' . aiws_b64url(json_encode($claims));
            return $input . '.' . aiws_b64url(hash_hmac('sha256', $input, json_encode(mock_key($dir)['jwk']), true));
    }
    return mock_sign($header, $claims, $pem);
}

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$ctl = mock_control($dir);

if ($path === '/.well-known/openid-configuration') {
    mock_json(200, [
        'issuer' => $issuer, 'authorization_endpoint' => "$issuer/oauth/authorize.php", 'token_endpoint' => "$issuer/oauth/token.php",
        'userinfo_endpoint' => "$issuer/oauth/userinfo.php", 'jwks_uri' => "$issuer/oauth/jwks.php",
        'response_types_supported' => ['code'], 'id_token_signing_alg_values_supported' => ['RS256'],
        'code_challenge_methods_supported' => ['S256'], 'token_endpoint_auth_methods_supported' => ['client_secret_basic', 'client_secret_post'],
    ]);
}

// The MCP OAuth stand-in: sends the browser straight back with the state and a code made from it.
if ($path === '/mcp-authorize') {
    http_response_code(302);
    header('Location: ' . $_GET['redirect_uri'] . '?' . http_build_query(['state' => $_GET['state'], 'code' => 'mcp-code-' . $_GET['state'], 'iss' => 'https://auth.example']));
    exit;
}

if ($path === '/oauth/jwks.php') mock_json(200, ['keys' => [mock_key($dir)['jwk']]]);

if ($path === '/oauth/authorize.php') {
    $q = $_GET;
    $expected = getenv('MOCK_REDIRECT');
    if (($q['client_id'] ?? '') !== CLIENT_ID) mock_json(400, ['error' => 'unknown client']);
    if (($q['redirect_uri'] ?? '') !== $expected) mock_json(400, ['error' => 'unregistered redirect_uri']);
    $back = function (array $p) use ($expected): never {
        http_response_code(302);
        header('Location: ' . $expected . '?' . http_build_query($p));
        exit;
    };
    $fail = fn(string $e) => $back(['error' => $e, 'state' => $q['state'] ?? '']);
    if (($q['response_type'] ?? '') !== 'code') $fail('unsupported_response_type');
    if (($q['code_challenge_method'] ?? '') !== 'S256' || !preg_match('/^[A-Za-z0-9_-]{43}$/', $q['code_challenge'] ?? '')) $fail('invalid_request');
    if (!in_array('openid', explode(' ', $q['scope'] ?? ''), true)) $fail('invalid_scope');
    if ($ctl['deny']) $fail('access_denied');
    if (($q['prompt'] ?? '') === 'none' && !empty($ctl['no_silent'])) $fail('login_required');
    $code = bin2hex(random_bytes(32));
    mock_state($dir, function ($s) use ($code, $q) {
        $s['codes'][hash('sha256', $code)] = ['redirect_uri' => $q['redirect_uri'], 'nonce' => $q['nonce'] ?? '', 'challenge' => $q['code_challenge'], 'exp' => time() + 60, 'used' => false];
        return $s;
    });
    $back(['code' => $code, 'state' => $q['state'] ?? '']);
}

if ($path === '/oauth/token.php') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') mock_json(405, ['error' => 'invalid_request']);
    $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    $pair = preg_match('/^Basic\s+(\S+)$/', $auth, $m) ? (string) base64_decode($m[1], true) : '';
    [$id, $secret] = array_map('urldecode', explode(':', $pair, 2) + [1 => '']);
    if ($id !== CLIENT_ID || $secret !== CLIENT_SECRET) mock_json(401, ['error' => 'invalid_client']);
    parse_str(file_get_contents('php://input'), $in);
    if (($in['grant_type'] ?? '') !== 'authorization_code') mock_json(400, ['error' => 'unsupported_grant_type']);
    $hash = hash('sha256', (string) ($in['code'] ?? ''));
    $result = null;
    mock_state($dir, function ($s) use ($hash, $in, &$result) {
        $s['token_calls']++;
        $c = $s['codes'][$hash] ?? null;
        if (!$c) { $result = 'invalid_grant: unknown code'; return $s; }
        if ($c['used']) { $result = 'invalid_grant: code already used'; return $s; }
        $s['codes'][$hash]['used'] = true;
        if ($c['exp'] < time()) { $result = 'invalid_grant: expired'; return $s; }
        if (($in['redirect_uri'] ?? '') !== $c['redirect_uri']) { $result = 'invalid_grant: redirect_uri'; return $s; }
        $verifier = (string) ($in['code_verifier'] ?? '');
        if (!preg_match('/^[A-Za-z0-9\-._~]{43,128}$/', $verifier) || !hash_equals($c['challenge'], aiws_b64url(hash('sha256', $verifier, true)))) {
            $result = 'invalid_grant: pkce'; return $s;
        }
        $result = $c;
        return $s;
    });
    if (!is_array($result)) mock_json(400, ['error' => 'invalid_grant', 'error_description' => $result]);
    $access = bin2hex(random_bytes(32));
    mock_state($dir, function ($s) use ($access, $ctl) {
        $s['tokens'][hash('sha256', $access)] = ['sub' => $ctl['sub'], 'exp' => time() + $ctl['expires_in']];
        return $s;
    });
    mock_json(200, ['access_token' => $access, 'token_type' => 'Bearer', 'expires_in' => $ctl['expires_in'], 'scope' => 'openid profile',
        'id_token' => mock_id_token($result, $ctl, $dir, $issuer)]);
}

if ($path === '/oauth/userinfo.php') {
    $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    $token = preg_match('/^Bearer\s+([A-Za-z0-9\-._~+\/]+=*)$/', $auth, $m) ? $m[1] : '';
    $s = mock_state($dir, function ($s) { $s['userinfo_calls']++; return $s; });
    $t = $s['tokens'][hash('sha256', $token)] ?? null;
    if ($ctl['mode'] === 'userinfo_down') mock_json(502, ['error' => 'server_error']);
    if (!$t || $t['exp'] < time() || $ctl['revoked']) {
        header('WWW-Authenticate: Bearer error="invalid_token"');
        mock_json(401, ['error' => 'invalid_token', 'error_description' => 'The account no longer has access to this application.']);
    }
    mock_json(200, ['sub' => $t['sub'], 'name' => $ctl['name'], 'preferred_username' => $ctl['name'], 'groups' => [], 'roles' => []]);
}

mock_json(404, ['error' => 'not found']);
