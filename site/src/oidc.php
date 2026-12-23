<?php
declare(strict_types=1);

/**
 * Single sign-on ('auth' => 'oidc'): an OpenID Connect client for any provider (settings issuer,
 * client_id, client_secret, scope). Authorization code flow with PKCE (S256), state bound to this
 * browser by a cookie, nonce, RS256 ID token checked against the JWKS, client_secret_basic at the
 * token endpoint, bearer token at userinfo.
 */

final class AiwsLoginError extends RuntimeException {}
/** A silent renewal (prompt=none) the provider could not do without asking: start an ordinary sign-in. */
final class AiwsLoginRetry extends RuntimeException {}

/** ['status' => int (0 = no answer), 'body' => string] */
function aiws_http_request(string $method, string $url, array $headers = [], ?string $body = null): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_TIMEOUT => aiws_config()['http_timeout'], CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_PROTOCOLS => CURLPROTO_HTTPS | CURLPROTO_HTTP, CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_HTTPHEADER => array_merge(['Accept: application/json', 'User-Agent: aiws-site'], $headers),
    ]);
    if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    $out = curl_exec($ch);
    $status = $out === false ? 0 : (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    return ['status' => $status, 'body' => $out === false ? '' : (string) $out];
}

function aiws_endpoint_ok(string $url, string $issuer): bool
{
    $insecure = aiws_config()['insecure_issuer'];
    if (!str_starts_with($url, 'https://') && !($insecure && str_starts_with($url, 'http://'))) return false;
    return aiws_origin_of($url) === aiws_origin_of($issuer);
}

/** The provider's discovery document, checked and cached for an hour. */
function aiws_discovery(): array
{
    $issuer = aiws_config()['issuer'];
    $raw = aiws_cache_get('discovery', 3600);
    if ($raw === null) {
        $r = aiws_http_request('GET', $issuer . '/.well-known/openid-configuration');
        if ($r['status'] !== 200) throw new AiwsHttpError(503, 'provider_unavailable', 'The single sign-on service is not answering. Try again in a moment.');
        $raw = $r['body'];
        $doc = json_decode($raw, true);
        if (!is_array($doc) || ($doc['issuer'] ?? null) !== $issuer) throw new AiwsLoginError('discovery: wrong issuer');
        foreach (['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri'] as $k) {
            if (!is_string($doc[$k] ?? null) || !aiws_endpoint_ok($doc[$k], $issuer)) throw new AiwsLoginError("discovery: bad $k");
        }
        aiws_cache_put('discovery', $raw);
    }
    return json_decode($raw, true);
}

/** The provider's signing keys; fetched again (at most once a minute) when a token names an unknown kid. */
function aiws_provider_jwks(?string $kid = null): array
{
    $raw = aiws_cache_get('jwks', 3600);
    $set = $raw === null ? null : json_decode($raw, true);
    $known = is_array($set) && in_array($kid, array_column($set['keys'] ?? [], 'kid'), true);
    if ($set === null || ($kid !== null && !$known && aiws_cache_get('jwks_refetch', 60) === null)) {
        aiws_cache_put('jwks_refetch', '1');
        $r = aiws_http_request('GET', aiws_discovery()['jwks_uri']);
        $fresh = $r['status'] === 200 ? json_decode($r['body'], true) : null;
        if (is_array($fresh) && is_array($fresh['keys'] ?? null)) {
            aiws_cache_put('jwks', $r['body']);
            $set = $fresh;
        }
    }
    return is_array($set) ? $set : ['keys' => []];
}

function aiws_redirect_uri(): string
{
    return rtrim(aiws_config()['site_url'], '/') . '/auth/callback';
}

/** Starts a sign-in: remembers state, nonce and PKCE verifier for this browser, then goes to the provider. */
function aiws_login_start(string $return, bool $silent = false): never
{
    if (!aiws_configured()) throw new AiwsHttpError(503, 'not_configured', 'Single sign-on is not set up on this server yet.');
    $c = aiws_config();
    $disc = aiws_discovery();
    // Several tabs of one browser may start a sign-in at the same moment (each renews its session): they share
    // one browser secret, so that one attempt's cookie does not replace another's. Each has its own state.
    $browser = $_COOKIE[AIWS_LOGIN_COOKIE] ?? '';
    if (!is_string($browser) || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $browser)) $browser = aiws_random(32);
    $state = aiws_random(32);
    $nonce = aiws_random(32);
    $verifier = aiws_random(48);
    $db = aiws_db();
    $now = time();
    $db->prepare('DELETE FROM logins WHERE created < ?')->execute([$now - $c['login_ttl']]);
    if ((int) $db->query('SELECT COUNT(*) FROM logins')->fetchColumn() >= 500) {
        $db->query('DELETE FROM logins WHERE state IN (SELECT state FROM logins ORDER BY created LIMIT 100)');
    }
    $db->prepare('INSERT INTO logins (state, browser, verifier, nonce, return_to, created) VALUES (?, ?, ?, ?, ?, ?)')
        ->execute([aiws_hash($state), aiws_hash($browser), $verifier, $nonce, aiws_safe_return($return), $now]);
    aiws_cookie(AIWS_LOGIN_COOKIE, $browser, $c['login_ttl']);
    $query = http_build_query([
        'response_type' => 'code', 'client_id' => $c['client_id'], 'redirect_uri' => aiws_redirect_uri(),
        'scope' => $c['scope'], 'state' => $state, 'nonce' => $nonce,
        'code_challenge' => aiws_b64url(hash('sha256', $verifier, true)), 'code_challenge_method' => 'S256',
    ] + ($silent ? ['prompt' => 'none'] : []), '', '&', PHP_QUERY_RFC3986);
    header('Cache-Control: no-store');
    aiws_redirect($disc['authorization_endpoint'] . (str_contains($disc['authorization_endpoint'], '?') ? '&' : '?') . $query);
}

/**
 * The callback. The sign-in in progress is looked up by state, must belong to this browser, and is
 * used up whatever happens next. Returns where to send the visitor; throws AiwsLoginError.
 */
function aiws_login_finish(array $get): string
{
    $c = aiws_config();
    $state = $get['state'] ?? null;
    if (!is_string($state) || $state === '' || strlen($state) > 128) throw new AiwsLoginError('no state');
    $db = aiws_db();
    // One statement takes the attempt and uses it up: two callbacks cannot both have it, and no read is left
    // open before a write (that made SQLite answer "database is locked" when two tabs renewed together).
    $st = $db->prepare('DELETE FROM logins WHERE state = ? RETURNING *');
    $st->execute([aiws_hash($state)]);
    $login = $st->fetchAll()[0] ?? null;
    unset($st);
    if (!$login) throw new AiwsLoginError('unknown state');
    $browser = $_COOKIE[AIWS_LOGIN_COOKIE] ?? '';
    // The browser secret goes when no other attempt of this browser is still on its way.
    $left = $db->prepare('SELECT COUNT(*) FROM logins WHERE browser = ?');
    $left->execute([$login['browser']]);
    $others = (int) $left->fetchAll(PDO::FETCH_COLUMN)[0];
    unset($left);
    if ($others === 0) aiws_cookie(AIWS_LOGIN_COOKIE, '', 0);
    if (!is_string($browser) || !hash_equals((string) $login['browser'], aiws_hash($browser))) throw new AiwsLoginError('state belongs to another browser');
    if (time() - (int) $login['created'] > $c['login_ttl']) throw new AiwsLoginError('sign-in took too long');
    if (isset($get['error'])) {
        if (in_array($get['error'], ['login_required', 'consent_required', 'interaction_required'], true)) throw new AiwsLoginRetry((string) $login['return_to']);
        throw new AiwsLoginError('provider said: ' . (is_string($get['error']) ? substr($get['error'], 0, 40) : 'error'));
    }
    $code = $get['code'] ?? null;
    if (!is_string($code) || $code === '' || strlen($code) > 256) throw new AiwsLoginError('no code');

    $disc = aiws_discovery();
    $r = aiws_http_request('POST', $disc['token_endpoint'], [
        'Content-Type: application/x-www-form-urlencoded',
        'Authorization: Basic ' . base64_encode(urlencode($c['client_id']) . ':' . urlencode($c['client_secret'])),
    ], http_build_query(['grant_type' => 'authorization_code', 'code' => $code, 'redirect_uri' => aiws_redirect_uri(), 'code_verifier' => $login['verifier']]));
    $tok = json_decode($r['body'], true);
    if ($r['status'] !== 200 || !is_array($tok)) throw new AiwsLoginError('token endpoint said ' . $r['status'] . ' ' . (is_array($tok) ? (string) ($tok['error'] ?? '') : ''));
    $access = $tok['access_token'] ?? null;
    $idToken = $tok['id_token'] ?? null;
    if (!is_string($access) || $access === '' || !is_string($idToken) || strcasecmp((string) ($tok['token_type'] ?? ''), 'Bearer') !== 0) {
        throw new AiwsLoginError('token response incomplete');
    }
    $expiresIn = is_int($tok['expires_in'] ?? null) ? max(60, min($tok['expires_in'], 86400)) : 3600;

    try {
        $claims = aiws_jwt_verify($idToken, aiws_provider_jwks(aiws_jwt_kid($idToken)), [
            'issuer' => $c['issuer'], 'audience' => $c['client_id'], 'nonce' => (string) $login['nonce'],
        ]);
    } catch (AiwsTokenError $e) {
        throw new AiwsLoginError('id token: ' . $e->getMessage());
    }
    $info = aiws_userinfo($access);
    if ($info['status'] !== 200 || ($info['claims']['sub'] ?? null) !== $claims['sub']) throw new AiwsLoginError('userinfo refused or disagrees');
    $name = $info['claims']['preferred_username'] ?? $claims['preferred_username'] ?? $claims['sub'];
    $previous = aiws_session_lookup();
    // A renewal by the same account keeps the CSRF token: the browser's other open tabs still hold it, and
    // would have every write refused until they were reloaded.
    $keep = $previous && $previous['sub'] === $claims['sub'] ? (string) $previous['csrf'] : null;
    aiws_session_create($claims['sub'], is_string($name) ? mb_substr($name, 0, 80) : $claims['sub'], $access, $expiresIn, $keep);
    // A renewal replaces the old session of this browser. Same account, so its open streams and previews may stay.
    if ($previous && $previous['sub'] === $claims['sub']) {
        aiws_db()->prepare('UPDATE previews SET session = ? WHERE session = ?')->execute([aiws_hash((string) $_COOKIE[AIWS_SESSION_COOKIE]), $previous['id']]);
        aiws_db()->prepare('DELETE FROM sessions WHERE id = ?')->execute([$previous['id']]);
    } elseif ($previous) aiws_session_end((string) $previous['id'], 'another account signed in');
    return (string) $login['return_to'];
}

/** ['status' => int, 'claims' => ?array]. Status 0 when the provider could not be reached. */
function aiws_userinfo(string $accessToken): array
{
    try {
        $url = aiws_discovery()['userinfo_endpoint'];
    } catch (Throwable) {
        return ['status' => 0, 'claims' => null];
    }
    $r = aiws_http_request('GET', $url, ['Authorization: Bearer ' . $accessToken]);
    $claims = $r['status'] === 200 ? json_decode($r['body'], true) : null;
    return ['status' => $r['status'], 'claims' => is_array($claims) ? $claims : null];
}
