<?php
declare(strict_types=1);

/** Request facts and response helpers. Nothing here trusts a header that the proxy did not set. */

final class AiwsHttpError extends RuntimeException
{
    public function __construct(public readonly int $status, public readonly string $errorCode, string $message)
    {
        parent::__construct($message);
    }
}

/** An IP address in binary form, IPv4-mapped IPv6 as IPv4; null when it is not an address. */
function aiws_ip_bin(string $ip): ?string
{
    if (!filter_var($ip, FILTER_VALIDATE_IP)) return null;
    $b = inet_pton($ip);
    if ($b === false) return null;
    if (strlen($b) === 16 && str_starts_with($b, str_repeat("\0", 10) . "\xff\xff")) $b = substr($b, 12);
    return $b;
}

/** The same address however it is written (2001:db8::1 = 2001:db8:0:0:0:0:0:1, ::ffff:10.0.0.1 = 10.0.0.1). */
function aiws_same_ip(string $a, string $b): bool
{
    $x = aiws_ip_bin($a);
    return $x !== null && $x === aiws_ip_bin($b);
}

/**
 * The address that opened the connection to nginx. When nginx's real_ip takes the visitor's address
 * from the trusted proxy, REMOTE_ADDR is the visitor already and nginx passes the connection's own
 * address as AIWS_PEER_ADDR ($realip_remote_addr; a fastcgi_param, which no request header can set).
 * Without real_ip both are the same.
 */
function aiws_peer_addr(array $server): string
{
    $p = $server['AIWS_PEER_ADDR'] ?? null;
    return is_string($p) && aiws_ip_bin($p) !== null ? $p : (string) ($server['REMOTE_ADDR'] ?? '');
}

function aiws_from_proxy(array $server, string $trustedProxy): bool
{
    return $trustedProxy !== '' && aiws_same_ip(aiws_peer_addr($server), $trustedProxy);
}

/**
 * The visitor's address. From anyone but the proxy: the connection's own address, whatever the headers
 * or nginx say. From the proxy: the address nginx's real_ip already took (REMOTE_ADDR differs from the
 * peer), never a second time; else the proxy's rightmost X-Forwarded-For entry; else the proxy itself.
 */
function aiws_client_ip(array $server, string $trustedProxy): string
{
    $peer = aiws_peer_addr($server);
    if (!aiws_from_proxy($server, $trustedProxy)) return $peer;
    $remote = (string) ($server['REMOTE_ADDR'] ?? '');
    if (aiws_ip_bin($remote) !== null && !aiws_same_ip($remote, $peer)) return $remote;
    $list = array_map('trim', explode(',', (string) ($server['HTTP_X_FORWARDED_FOR'] ?? '')));
    $last = end($list);
    return is_string($last) && aiws_ip_bin($last) !== null ? $last : $peer;
}

function aiws_request_is_https(array $server, string $trustedProxy): bool
{
    if (aiws_from_proxy($server, $trustedProxy) && isset($server['HTTP_X_FORWARDED_PROTO'])) {
        return strtolower(trim((string) $server['HTTP_X_FORWARDED_PROTO'])) === 'https';
    }
    return strtolower((string) ($server['HTTPS'] ?? '')) === 'on';
}

/** Where to go after signing in. Only the chat page with a plain query; anything else becomes /chat. */
function aiws_safe_return(mixed $r): string
{
    if (!is_string($r) || strlen($r) > 300) return '/chat';
    return preg_match('#^/(chat|files|signed-in)(\?[A-Za-z0-9_=&%.-]{0,250})?$#D', $r) ? $r : '/chat';
}

function aiws_origin_of(string $url): string
{
    $p = parse_url($url);
    $port = isset($p['port']) ? ':' . $p['port'] : '';
    return strtolower(($p['scheme'] ?? '') . '://' . ($p['host'] ?? '')) . $port;
}

/** Second line behind the CSRF token: a browser that says where a write came from must say "here". */
function aiws_same_origin(array $server, string $siteUrl): bool
{
    if (isset($server['HTTP_ORIGIN']) && $server['HTTP_ORIGIN'] !== aiws_origin_of($siteUrl)) return false;
    if (isset($server['HTTP_SEC_FETCH_SITE']) && !in_array($server['HTTP_SEC_FETCH_SITE'], ['same-origin', 'none'], true)) return false;
    return true;
}

function aiws_security_headers(): void
{
    $c = aiws_config();
    header('Content-Security-Policy: ' . implode('; ', [
        "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:", "media-src 'self' blob:",
        "connect-src 'self'", "frame-src 'self'", "object-src 'none'", "font-src 'self'", "manifest-src 'self'", "form-action 'self'", "frame-ancestors 'none'",
        "base-uri 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
    ]));
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: DENY');
    header('Referrer-Policy: no-referrer');
    header('Cross-Origin-Opener-Policy: same-origin');
    header('Cross-Origin-Resource-Policy: same-origin');
    header('Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    header('X-Robots-Tag: noindex, nofollow');
    header('Cache-Control: no-store');
    if (aiws_request_is_https($_SERVER, $c['trusted_proxy'])) header('Strict-Transport-Security: max-age=31536000');
}

function aiws_json(int $status, array|object $body): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function aiws_json_error(int $status, string $code, string $message): never
{
    aiws_json($status, ['error' => ['code' => $code, 'message' => $message]]);
}

/** Redirects to a path on this site, or to an absolute URL the code built itself (the provider). */
function aiws_redirect(string $location, int $status = 302): never
{
    http_response_code($status);
    header('Location: ' . $location);
    exit;
}

function aiws_path(): string
{
    $uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
    $q = strpos($uri, '?');
    return $q === false ? $uri : substr($uri, 0, $q);
}

function aiws_method(): string
{
    return strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
}

/** A small request body (JSON or a form), read from php://input. Larger bodies are refused. */
function aiws_small_body(int $max = AIWS_MAX_JSON): string
{
    $len = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
    if ($len > $max) throw new AiwsHttpError(413, 'too_large', 'The request is too large.');
    $in = fopen('php://input', 'rb');
    $body = stream_get_contents($in, $max + 1);
    fclose($in);
    if ($body === false || strlen($body) > $max) throw new AiwsHttpError(413, 'too_large', 'The request is too large.');
    return $body;
}

function aiws_e(string $s): string
{
    return htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
