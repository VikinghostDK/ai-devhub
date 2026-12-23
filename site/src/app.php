<?php
declare(strict_types=1);

/** Request dispatch and the handlers. public/index.php calls aiws_main(). */

const AIWS_HTTPS_REQUIRED = AIWS_PRODUCT . ' works only over HTTPS: its sign-in cookies are marked Secure, and browsers do not keep '
    . 'those over plain HTTP, so signing in here cannot work. Open the site\'s https:// address. If this server has no HTTPS yet, '
    . 'its administrator runs the installer again with one of two options: --tls certbot (nginx gets a certificate from '
    . 'Let\'s Encrypt itself; ports 80 and 443 must be reachable from the internet), or --behind-proxy ADDRESS (a reverse '
    . 'proxy at ADDRESS ends HTTPS and passes the requests on to this server).';

const AIWS_RASTER = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'];

function aiws_main(): void
{
    // Its own world: other headers, no session, no pages. nginx alone decides that a request is one.
    if (($_SERVER['AIWS_ROUTE'] ?? '') === 'preview') aiws_preview_serve();
    $path = aiws_path();
    $method = aiws_method();
    $api = str_starts_with($path, '/api/') || $path === '/logout';
    $password = aiws_auth_mode() === 'password';
    try {
        aiws_security_headers();
        $problem = aiws_config_problem();
        if ($problem !== null) {
            error_log('aiws: ' . $problem);
            if (in_array($_SERVER['AIWS_ROUTE'] ?? '', ['live-auth', 'upload-auth'], true)) { http_response_code(503); exit; }
            throw new AiwsHttpError(503, 'not_configured', AIWS_PRODUCT . ' is not configured yet: ' . $problem);
        }
        if (!aiws_request_is_https($_SERVER, (string) aiws_config()['trusted_proxy'])) {
            // Every cookie of the site is Secure (most are __Host-): over plain HTTP a browser keeps none,
            // so a sign-in could only fail without saying why. One clear answer instead, on every page.
            if (in_array($_SERVER['AIWS_ROUTE'] ?? '', ['live-auth', 'upload-auth'], true)) { http_response_code(403); exit; }
            throw new AiwsHttpError(421, 'https_required', AIWS_HTTPS_REQUIRED);   // 421: this server answers this address over HTTPS only
        }
        if (($_SERVER['AIWS_ROUTE'] ?? '') === 'live-auth') aiws_live_auth();
        if (($_SERVER['AIWS_ROUTE'] ?? '') === 'upload-auth') aiws_upload_auth();
        if ($path === '/' && $method === 'GET') {
            if (aiws_session_lookup()) aiws_redirect('/chat');
            if ($password) aiws_password_login_page('/chat');
            aiws_page_landing('', 'Sign in', '', 200, 'oidc');
        }
        if ($path === '/login' && $method === 'GET') {
            $return = aiws_safe_return($_GET['return'] ?? '/chat');
            $silent = ($_GET['prompt'] ?? '') === 'none';
            if ($password) {
                if (aiws_session_lookup()) aiws_redirect($return);
                aiws_password_login_page($return);
            }
            if (!$silent && aiws_session_lookup()) aiws_redirect($return);
            aiws_login_start($return, $silent);
        }
        if ($path === '/login' && $method === 'POST' && $password) aiws_password_login_post(aiws_safe_return($_GET['return'] ?? '/chat'));
        if ($path === '/setup' && $password && $method === 'GET') aiws_setup_get();
        if ($path === '/setup' && $password && $method === 'POST') aiws_setup_post();
        if ($path === '/setup' || ($path === '/auth/callback' && $password)) aiws_not_found();
        if ($path === '/auth/callback' && $method === 'GET') {
            try {
                aiws_redirect(aiws_login_finish($_GET));
            } catch (AiwsLoginRetry $e) {
                aiws_redirect('/login?return=' . rawurlencode($e->getMessage())); // silent renewal not possible: ask
            } catch (AiwsLoginError $e) {
                error_log('aiws: sign-in refused: ' . $e->getMessage() . ' from ' . aiws_client_ip($_SERVER, aiws_config()['trusted_proxy']));
                aiws_page_problem(400, 'Sign-in did not complete', 'Start again from the first page.');
            }
        }
        if ($path === '/logout' && $method === 'POST') aiws_logout();
        if ($path === '/chat' && $method === 'GET') {
            try {
                aiws_session_require();
            } catch (AiwsHttpError $e) {
                if ($e->status !== 401) throw $e;
                aiws_redirect('/login?return=' . rawurlencode(aiws_safe_return($_SERVER['REQUEST_URI'] ?? '/chat')));
            }
            aiws_page_chat();
        }
        if ($path === '/files' && $method === 'GET') {
            try {
                aiws_session_require();
            } catch (AiwsHttpError $e) {
                if ($e->status !== 401) throw $e;
                aiws_redirect('/login?return=' . rawurlencode(aiws_safe_return($_SERVER['REQUEST_URI'] ?? '/files')));
            }
            aiws_page_files();
        }
        if ($path === '/mcp/callback' && $method === 'GET') aiws_mcp_callback();
        if ($path === '/signed-in' && $method === 'GET') aiws_page_problem(200, 'Signed in', 'You are signed in again. You can close this window.');
        if ($path === '/api/session' && $method === 'GET') aiws_api_session();
        if ($path === '/api/programs' && $method === 'GET') aiws_api_programs();
        if ($path === '/api/activity' && $method === 'GET') aiws_api_activity();
        if ($path === '/api/tabs' || str_starts_with($path, '/api/tabs/')) aiws_api_tabs(substr($path, 10));
        if ($path === '/api/account/server' || str_starts_with($path, '/api/account/server/')) aiws_api_server(substr($path, 19));
        if ($path === '/api/account' || str_starts_with($path, '/api/account/')) aiws_api_account(substr($path, 13));
        if (preg_match('#^/api/(' . AIWS_TAB_ID . ')/(.*)$#sD', $path, $m) && !in_array($m[1], AIWS_TAB_RESERVED, true)) aiws_api($m[1], $m[2]);
        if (in_array($path, ['/', '/login', '/auth/callback', '/logout', '/chat', '/files', '/api/session', '/api/activity', '/api/programs'], true)) {
            throw new AiwsHttpError(405, 'method', 'Method not allowed.');
        }
        throw new AiwsHttpError(404, 'not_found', 'Not found.');
    } catch (AiwsHttpError $e) {
        if ($api) aiws_json_error($e->status, $e->errorCode, $e->getMessage());
        aiws_page_problem($e->status, $e->status === 404 ? 'Not found' : 'Something is in the way', $e->getMessage());
    } catch (Throwable $e) {
        error_log('aiws: ' . get_class($e) . ': ' . $e->getMessage() . ' at ' . basename($e->getFile()) . ':' . $e->getLine());
        if ($api) aiws_json_error(500, 'server_error', 'Something went wrong on the server.');
        aiws_page_problem(500, 'Something went wrong', 'Try again in a moment.');
    }
}

/** nginx auth_request for /live/<category>/conversations/<id>/events: 204 or 401, nothing else to say. */
function aiws_live_auth(): never
{
    // The session first: a signed-out visitor gets 401 for every tab id, whether it exists or not.
    try {
        aiws_session_require();
    } catch (AiwsHttpError $e) {
        http_response_code($e->status === 401 ? 401 : 503);
        exit;
    }
    $uri = (string) ($_SERVER['AIWS_ORIGINAL_URI'] ?? '');
    $ok = preg_match('#^/live/(' . AIWS_TAB_ID . ')/conversations/' . AIWS_ID . '/events(\?after=[0-9]{0,18})?$#D', $uri, $m) && aiws_is_category($m[1]);
    http_response_code($ok ? 204 : 403);
    exit;
}

function aiws_logout(): never
{
    $row = aiws_session_lookup();
    if ($row) {
        aiws_csrf_require($row);
        aiws_session_end((string) $row['id'], 'signed out');
    }
    aiws_cookie(AIWS_SESSION_COOKIE, '', 0);
    aiws_json(200, ['next' => '/']);
}

function aiws_api_session(): never
{
    $s = aiws_session_require();
    $c = aiws_config();
    // When this session ends at the latest, in milliseconds: the page renews before then, at a quiet moment.
    $ends = min((int) $s['token_expires'], (int) $s['created'] + $c['session_max'], (int) $s['seen'] + $c['session_idle']);
    aiws_json(200, ['user' => ['sub' => $s['sub'], 'name' => $s['name']], 'auth' => $c['auth'], 'csrf' => $s['csrf'],
        'categories' => aiws_tabs_public(), 'expiresAt' => $ends * 1000]);
}

function aiws_api(string $category, string $rest): never
{
    $session = aiws_session_require();
    if (!aiws_is_category($category)) throw new AiwsHttpError(404, 'not_found', 'No such tab.');
    $method = aiws_method();
    $route = aiws_route($method, $rest);
    if (isset($route['error'])) {
        if ($route['error'] === 405) header('Allow: ' . $route['allow']);
        throw new AiwsHttpError($route['error'], $route['error'] === 405 ? 'method' : 'not_found', $route['error'] === 405 ? 'Method not allowed.' : 'Not found.');
    }
    if ($method !== 'GET') aiws_csrf_require($session);
    $query = aiws_route_query($route['path'], $_GET, $route['query']);
    $path = $route['path'] . ($query !== '' ? '?' . $query : '');
    match ($route['kind']) {
        'json' => aiws_api_json($category, $method, $path, $route['path'] === '/fs/text' ? AIWS_MAX_TEXT : AIWS_MAX_JSON),
        'upload' => aiws_api_upload($category, $path),
        'download' => aiws_api_download($category, $path),
        'accel' => aiws_api_accel($category, $path),
        'preview-start' => aiws_api_preview_start($category, $session),
        'preview-end' => aiws_api_preview_end($category, explode('/', $path)[2], $session),
        'mcp-login' => aiws_api_mcp_login($category, $path, $session),
        'import' => str_starts_with(strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? '')), 'application/json')
            ? aiws_api_json($category, $method, $path) : aiws_api_upload($category, $path, false),
    };
}

function aiws_api_json(string $category, string $method, string $path, int $max = AIWS_MAX_JSON): never
{
    $json = null;
    if (in_array($method, ['POST', 'PUT', 'PATCH'], true)) {
        $json = aiws_small_body($max);
        if ($json === '') {
            $json = '{}';
        } else {
            if (!str_starts_with(strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? '')), 'application/json')) {
                throw new AiwsHttpError(415, 'content_type', 'Send JSON.');
            }
            if (!is_array(json_decode($json, true))) throw new AiwsHttpError(400, 'bad_json', 'The request is not valid JSON.');
        }
    }
    aiws_pass_json(aiws_runner_call($category, $method, $path, $json));
}

function aiws_pass_json(array $r): never
{
    http_response_code($r['status']);
    if ($r['status'] === 204 || $r['body'] === '') exit;
    if (!str_starts_with(strtolower($r['headers']['content-type'] ?? ''), 'application/json')) {
        aiws_json_error(502, 'runner_error', 'The workspace gave an unexpected answer.');
    }
    header('Content-Type: application/json; charset=utf-8');
    echo $r['body'];
    exit;
}

/** Raw upload: copied from php://input to the runner in pieces. nginx caps the size first. */
function aiws_api_upload(string $category, string $path, bool $named = true): never
{
    $len = (string) ($_SERVER['CONTENT_LENGTH'] ?? '');
    if (!ctype_digit($len)) throw new AiwsHttpError(411, 'length_required', 'The upload needs a length.');
    if ((int) $len > AIWS_MAX_UPLOAD) throw new AiwsHttpError(413, 'too_large', 'Files can be at most 50 MB.');
    $name = (string) ($_SERVER['HTTP_X_FILENAME'] ?? ($named ? '' : 'upload'));
    if ($name === '' || strlen($name) > 1024 || !preg_match("#^[A-Za-z0-9%._~!$&'()*+,;=@-]+$#D", $name)) {
        throw new AiwsHttpError(400, 'filename', 'X-Filename must be the URI-encoded file name.');
    }
    $type = strtolower(trim(explode(';', (string) ($_SERVER['CONTENT_TYPE'] ?? ''))[0]));
    if (!preg_match('#^[a-z0-9!\#$&^_.+-]{1,64}/[a-z0-9!\#$&^_.+-]{1,64}$#D', $type)) $type = 'application/octet-stream';
    $in = fopen('php://input', 'rb');
    $sock = aiws_runner_open($category, 'POST', $path, ['Content-Type' => $type] + ($named ? ['X-Filename' => $name] : []), (int) $len, 600);
    aiws_copy_body($in, $sock, (int) $len);
    fclose($in);
    $head = aiws_runner_head($sock);
    $body = '';
    foreach (aiws_runner_body($sock, $head['headers']) as $piece) $body .= $piece;
    fclose($sock);
    aiws_pass_json($head + ['body' => $body]);
}

/** A file: streamed through. Only raster images may show inline; everything else downloads. */
function aiws_api_download(string $category, string $path): never
{
    $sock = aiws_runner_open($category, 'GET', $path, [], 0, 600);
    $head = aiws_runner_head($sock);
    $h = $head['headers'];
    if ($head['status'] !== 200) {
        $body = '';
        foreach (aiws_runner_body($sock, $h) as $piece) $body .= $piece;
        aiws_pass_json($head + ['body' => $body]);
    }
    $type = strtolower(trim(explode(';', $h['content-type'] ?? '')[0]));
    if (!preg_match('#^[a-z0-9!\#$&^_.+-]{1,64}/[a-z0-9!\#$&^_.+-]{1,64}$#D', $type)) $type = 'application/octet-stream';
    $disposition = $h['content-disposition'] ?? 'attachment';
    if (!in_array($type, AIWS_RASTER, true) || !preg_match('/^[\x20-\x7e]{1,600}$/D', $disposition)) {
        $disposition = preg_replace('/^\s*inline/i', 'attachment', preg_match('/^[\x20-\x7e]{1,600}$/D', $disposition) ? $disposition : 'attachment');
    }
    http_response_code(200);
    header('Content-Type: ' . $type);
    header('Content-Disposition: ' . $disposition);
    if (isset($h['content-length']) && ctype_digit($h['content-length'])) header('Content-Length: ' . $h['content-length']);
    header("Content-Security-Policy: default-src 'none'; sandbox");
    header('Cache-Control: private, no-store');   // never reused from the browser's cache after sign-out
    while (ob_get_level() > 0) ob_end_flush();
    foreach (aiws_runner_body($sock, $h) as $piece) {
        echo $piece;
        flush();
    }
    fclose($sock);
    exit;
}

/**
 * Files from the project folders (Range requests, zips): the checks are done, nginx streams the answer
 * straight from this category's runner through the internal location /_runner/<category>/…, which
 * also decides inline or download and sends the file with a sandboxing CSP.
 */
function aiws_api_accel(string $category, string $path): never
{
    header('X-Accel-Redirect: /_runner/' . $category . $path);
    header('Cache-Control: no-store');
    exit;
}

/**
 * nginx auth_request for POST /api/<category>/fs/upload, before a single byte of the body is read:
 * a live session, the CSRF token, this site as the origin, exactly one valid ?path= and a valid
 * X-Filename. 204 lets nginx stream the body to the runner; 401 or 403 refuses it.
 */
function aiws_upload_auth(): never
{
    $uri = (string) ($_SERVER['AIWS_ORIGINAL_URI'] ?? '');
    try {
        $session = aiws_session_require();
        aiws_csrf_require($session);
    } catch (AiwsHttpError $e) {
        http_response_code($e->status === 401 ? 401 : ($e->status === 503 ? 503 : 403));
        exit;
    }
    $whole = preg_match('#^/api/(' . AIWS_TAB_ID . ')/fs/upload\?path=([^&]*)$#D', $uri, $m) && aiws_is_category($m[1])
        && aiws_fs_path_ok(rawurldecode($m[2]), false) && aiws_upload_name_ok((string) ($_SERVER['HTTP_X_FILENAME'] ?? ''));
    // One piece of a chunked upload: PUT /api/<category>/fs/upload/<id>?offset=<n>, nothing else in the query.
    $piece = preg_match('#^/api/(' . AIWS_TAB_ID . ')/fs/upload/' . AIWS_ID . '\?offset=(0|[1-9][0-9]{0,11})$#D', $uri, $m2) && aiws_is_category($m2[1]);
    $ok = $whole || $piece;
    http_response_code($ok ? 204 : 403);
    exit;
}

/** X-Filename for /fs/upload: URI-encoded; decoded it is a relative path (a folder upload may carry "/"). */
function aiws_upload_name_ok(string $raw): bool
{
    if ($raw === '' || strlen($raw) > 4096 || !preg_match("#^[A-Za-z0-9%._~!$&'()*+,;=@-]+$#D", $raw)) return false;
    $name = rawurldecode($raw);
    return aiws_fs_path_ok($name, false) && !preg_match('/%[0-9A-Fa-f]{2}/', $name); // no second layer of encoding
}


/**
 * MCP OAuth, step 1: the runner makes the provider's sign-in URL. The return address is always this
 * site's /mcp/callback (the browser's returnUrl is ignored), and the URL's state is remembered for this
 * session and this category only.
 */
function aiws_api_mcp_login(string $category, string $path, array $session): never
{
    aiws_small_body();
    $r = aiws_runner_call($category, 'POST', $path, json_encode(['returnUrl' => rtrim(aiws_config()['site_url'], '/') . '/mcp/callback']));
    if ($r['status'] !== 200) aiws_pass_json($r);
    $url = json_decode($r['body'], true)['url'] ?? null;
    $scheme = is_string($url) ? strtolower((string) parse_url($url, PHP_URL_SCHEME)) : '';
    parse_str((string) (is_string($url) ? parse_url($url, PHP_URL_QUERY) : ''), $q);
    $state = $q['state'] ?? null;
    if (!in_array($scheme, ['https', 'http'], true) || !is_string($state) || strlen($state) < 16 || strlen($state) > 512) {
        throw new AiwsHttpError(502, 'runner_error', 'The workspace gave no usable sign-in address.');
    }
    $db = aiws_db();
    $db->prepare('DELETE FROM mcp_logins WHERE created < ?')->execute([time() - 900]);
    $db->prepare('INSERT OR REPLACE INTO mcp_logins (state, session, category, name, created) VALUES (?, ?, ?, ?, ?)')
        ->execute([aiws_hash($state), $session['id'], $category, rawurldecode(explode('/', $path)[2]), time()]);
    aiws_json(200, ['url' => $url]);
}

/** MCP OAuth, step 2: the provider sends the browser back here. Only the session that started it, once. */
function aiws_mcp_callback(): never
{
    try {
        $session = aiws_session_require();
    } catch (AiwsHttpError $e) {
        if ($e->status !== 401) throw $e;
        aiws_page_problem(401, 'Not signed in', 'Sign in to the workspace first, then start the MCP sign-in again.');
    }
    $state = $_GET['state'] ?? null;
    $row = null;
    if (is_string($state) && $state !== '' && strlen($state) <= 512) {
        $db = aiws_db();
        // Taken in one statement, so no read stays open while the row is removed, and two callbacks
        // cannot both use it.
        $st = $db->prepare('DELETE FROM mcp_logins WHERE state = ? RETURNING *');
        $st->execute([aiws_hash($state)]);
        $row = $st->fetchAll()[0] ?? null;
        $st = null;
    }
    if (!$row || !hash_equals((string) $row['session'], (string) $session['id']) || time() - (int) $row['created'] > 900) {
        error_log('aiws: MCP sign-in refused: unknown, used, old or foreign state');
        aiws_page_problem(400, 'Sign-in did not complete', 'This sign-in was not started from this browser session, or it was already used. Start it again from the workspace.');
    }
    if (isset($_GET['error'])) aiws_page_problem(400, 'Sign-in cancelled', 'The service did not sign you in. You can close this window.');
    $code = $_GET['code'] ?? null;
    if (!is_string($code) || $code === '' || strlen($code) > 2048) aiws_page_problem(400, 'Sign-in did not complete', 'The service sent no code back.');
    $finish = ['state' => $state, 'code' => $code];
    $iss = $_GET['iss'] ?? null;   // RFC 9207: the runner checks it against the provider it started with
    if (is_string($iss) && $iss !== '' && strlen($iss) <= 512) $finish['iss'] = $iss;
    $r = aiws_runner_call((string) $row['category'], 'POST', '/mcp/login/finish', json_encode($finish));
    if ($r['status'] !== 200) {
        $msg = json_decode($r['body'], true)['error']['message'] ?? 'The workspace could not finish the sign-in.';
        aiws_page_problem(502, 'Sign-in did not complete', is_string($msg) ? $msg : 'The workspace could not finish the sign-in.');
    }
    aiws_page_problem(200, 'Signed in', 'The MCP server ' . $row['name'] . ' is signed in for ' . aiws_tab_title((string) $row['category']) . '. You can close this window.');
}

/**
 * The vendor programs' versions from the nightly update (server/update-cli.sh writes the file, 0644, for
 * the whole server). Same for every category, so the site serves it, not a runner.
 */
function aiws_api_programs(): never
{
    aiws_session_require();
    $file = (string) (aiws_config()['cli_status'] ?? '/var/lib/aiws/cli-status.json');
    $raw = is_readable($file) ? json_decode((string) file_get_contents($file), true) : null;
    $out = [];
    foreach (['claude' => 'claude', 'chatgpt' => 'codex', 'gemini' => 'agy'] as $provider => $program) {
        $e = is_array($raw) && is_array($raw[$program] ?? null) ? $raw[$program] : null;
        $str = fn($k) => $e !== null && is_string($e[$k] ?? null) ? mb_substr($e[$k], 0, 300) : null;
        $out[] = ['provider' => $provider, 'program' => $program, 'current' => $str('current'), 'previous' => $str('previous'),
            'candidate' => $str('candidate'), 'result' => $str('result'), 'message' => $str('message'),
            'checkedAt' => $e !== null && is_string($e['at'] ?? null) && ($t = strtotime($e['at'])) ? $t * 1000 : null];
    }
    aiws_json(200, ['programs' => $out]);
}

/**
 * What is going on in every category, for the signed-in owner: each runner's GET /activity, asked at
 * once. A runner that is down or slower than the deadline gives an empty list; the others are unaffected.
 * Only checked, plain values are passed on.
 */
function aiws_api_activity(): never
{
    aiws_session_require();
    $raw = aiws_runner_get_all(array_keys(aiws_tabs()), '/activity', 1.5);
    $out = [];
    foreach (aiws_tabs() as $category => $_) {
        $list = [];
        $data = $raw[$category] !== null ? json_decode($raw[$category], true) : null;
        foreach (is_array($data) && is_array($data['conversations'] ?? null) ? $data['conversations'] : [] as $a) {
            if (count($list) >= 200) break;
            if (!is_array($a) || !is_string($a['id'] ?? null) || !preg_match('/^' . AIWS_ID . '$/D', $a['id'])) continue;
            if (!in_array($a['state'] ?? null, ['working', 'waiting'], true)) continue;
            $providers = array_values(array_unique(array_filter((array) ($a['providers'] ?? []), fn($p) => in_array($p, ['claude', 'chatgpt', 'gemini'], true))));
            // Team mode: the names of the members working (at most 8, plain short strings).
            $members = array_values(array_slice(array_map(fn($m) => mb_substr($m, 0, 60), array_filter((array) ($a['members'] ?? []), 'is_string')), 0, 8));
            $list[] = ['id' => $a['id'], 'title' => is_string($a['title'] ?? null) ? mb_substr($a['title'], 0, 200) : '',
                'state' => $a['state'], 'providers' => $providers, 'members' => $members, 'since' => is_int($a['since'] ?? null) || is_float($a['since'] ?? null) ? (int) $a['since'] : null];
        }
        $out[$category] = $list;
    }
    aiws_json(200, ['activity' => $out]);
}

