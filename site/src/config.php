<?php
declare(strict_types=1);

/**
 * Settings. They live in /etc/aiws/site.php on the server (root:www-data 0640); the tests point
 * AIWS_SITE_CONFIG at their own file. Nothing here names a real place: site_url must be set, and
 * single sign-on needs its issuer, client id and secret.
 */

const AIWS_SESSION_COOKIE = '__Host-aiws';
const AIWS_LOGIN_COOKIE = '__Host-aiws_login';
const AIWS_DEVICE_COOKIE = '__Host-aiws_device';  // a browser that signed in before: its own share of the sign-in rate
const AIWS_SETUP_COOKIE = '__Host-aiws_setup';    // the setup token, moved out of the address after the first GET
const AIWS_FORM_COOKIE = '__Host-aiws_form';      // the pre-session CSRF token of the sign-in and setup forms
const AIWS_MAX_UPLOAD = 52428800; // 50 MB, the runner's limit
const AIWS_MAX_JSON = 1048576;
const AIWS_PRODUCT = 'AI DevHub';

function aiws_config(): array
{
    static $config = null;
    // Unit tests only (the CLI test runner sets it; php-fpm never does): settings for one test.
    if (PHP_SAPI === 'cli' && isset($GLOBALS['aiws_test_config'])) return $GLOBALS['aiws_test_config'];
    if ($config !== null) return $config;
    $path = (string) ($_SERVER['AIWS_SITE_CONFIG'] ?? getenv('AIWS_SITE_CONFIG') ?: '/etc/aiws/site.php');
    $local = is_file($path) ? require $path : [];
    $local = is_array($local) ? $local : [];
    $password = ($local['auth'] ?? 'password') !== 'oidc';
    $config = array_merge([
        'auth'            => 'password',                  // 'password' (one owner account) or 'oidc' (single sign-on)
        'site_url'        => '',                          // exactly as the browser sees it, e.g. https://ai.example.com
        'issuer'          => '',                          // oidc: the provider's issuer URL
        'client_id'       => '',
        'client_secret'   => '',
        'scope'           => 'openid profile',
        'trusted_proxy'   => '',                          // the only address whose X-Forwarded-* headers count; '' = none
        'state_dir'       => '/var/lib/aiws/site',
        'runner_socket'   => '/run/aiws/%s/http.sock',
        'tabs_file'       => '/etc/aiws/tabs.json',       // the tab registry, written only by the root helper
        'tabs_socket'     => '/run/aiws-tabs.sock',       // the root helper (aiws-tabd)
        'ops_socket'      => '/run/aiws-ops.sock',        // the root helper for the Server page (aiws-opsd)
        'recheck_seconds' => 240,                         // oidc: userinfo at most this often per session
        'unreachable_seconds' => 600,                     // oidc: no answer from the provider this long after the last good one: the session ends
        'session_idle'    => $password ? 24 * 3600 : 8 * 3600,
        'session_max'     => $password ? 30 * 86400 : 12 * 3600,
        'reauth_seconds'  => 600,                         // password: how long a fresh password counts for sensitive changes
        // password: password checks per minute for the account, from all addresses together, first come
        // first served; a browser that signed in before (device cookie) has its own share on top.
        'signin_per_minute'        => 25,
        'signin_per_minute_device' => 5,
        'hash_slots'      => 3,                           // password checks running at once, for the whole site
        'hash_wait'       => 3,                           // seconds a check waits for a free slot before it is refused
        'login_ttl'       => 600,
        'http_timeout'    => 10,
        'insecure_issuer' => false,                       // tests only: allows an http:// provider
    ], $local);
    if (!in_array($config['auth'], ['password', 'oidc'], true)) $config['auth'] = 'password';
    return $config;
}

function aiws_auth_mode(): string
{
    return aiws_config()['auth'];
}

/** Why the site cannot run with these settings, or null. Checked before every request. */
function aiws_config_problem(): ?string
{
    $c = aiws_config();
    $url = (string) $c['site_url'];
    if ($url === '' || !preg_match('#^https?://[^/?\#\s]+$#D', rtrim($url, '/'))) {
        return 'site_url is not set in /etc/aiws/site.php (for example https://ai.example.com).';
    }
    if ($c['auth'] === 'oidc' && (string) $c['issuer'] === '') return 'auth is oidc, but issuer is not set in /etc/aiws/site.php.';
    return null;
}

/** oidc only: are the client id and secret set? */
function aiws_configured(): bool
{
    $c = aiws_config();
    return $c['client_id'] !== '' && $c['client_secret'] !== '';
}
