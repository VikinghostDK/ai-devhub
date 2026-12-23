<?php
declare(strict_types=1);

/**
 * Integration harness. Starts, in a fresh /tmp folder:
 *   nginx and php-fpm, from server/nginx/aiws.conf.in and server/php/aiws-pool.conf.in (as installed),
 *   the mock OIDC provider (php -S), and mock runners for personal, work and studio (archive stays down).
 * Must run as root on the server: nginx workers and the pool run as www-data, as in production.
 */

const H_SITE = __DIR__ . '/..';
const H_SERVER = __DIR__ . '/../../server';

$GLOBALS['h'] = null;

function h(): array
{
    if ($GLOBALS['h'] === null) {
        try {
            harness_start();
        } catch (Throwable $e) {
            echo "harness failed to start: " . $e->getMessage() . "\n";
            harness_stop();
            exit(2);
        }
    }
    return $GLOBALS['h'];
}

function h_run(array $cmd, ?array $env = null): array
{
    $p = proc_open($cmd, [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, $env);
    $out = stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    $code = proc_close($p);
    return ['code' => $code, 'out' => $out, 'err' => $err];
}

function h_spawn(string $name, array $cmd, array $env = []): void
{
    $dir = $GLOBALS['h']['dir'];
    $p = proc_open($cmd, [0 => ['file', '/dev/null', 'r'], 1 => ['file', "$dir/$name.out", 'a'], 2 => ['file', "$dir/$name.out", 'a']], $pipes, null, $env + getenv());
    if (!$p) throw new RuntimeException("could not start $name");
    $GLOBALS['h']['procs'][$name] = $p;
}

function h_render(string $template, array $vars): string
{
    $out = strtr((string) file_get_contents($template), $vars);
    if (preg_match('/@[A-Z_]+@/', $out, $m)) throw new RuntimeException("unrendered placeholder {$m[0]} in $template");
    return $out;
}

function h_free_port(): int
{
    $s = stream_socket_server('tcp://127.0.0.1:0');
    $port = (int) substr(strrchr(stream_socket_get_name($s, false), ':'), 1);
    fclose($s);
    return $port;
}

function h_wait(callable $ready, string $what, float $seconds = 10): void
{
    $end = microtime(true) + $seconds;
    while (microtime(true) < $end) {
        if ($ready()) return;
        usleep(50000);
    }
    throw new RuntimeException("$what did not start; see " . $GLOBALS['h']['dir']);
}

function harness_start(): void
{
    if (posix_geteuid() !== 0) throw new RuntimeException('integration tests run as root on the server');
    $dir = '/tmp/aiws-test-' . bin2hex(random_bytes(4));
    foreach (['', '/state', '/run', '/oidc', '/nginx', '/log'] as $d) mkdir($dir . $d, 0755, true);
    // A copy of the site where www-data can read it (the checkout may sit in /root).
    mkdir("$dir/src", 0755);
    h_run(['cp', '-r', realpath(H_SITE), "$dir/src/site"]);
    h_run(['chmod', '-R', 'a+rX', "$dir/src"]);
    $site = "$dir/src/site";
    $port = (int) (getenv('AIWS_TEST_PORT') ?: h_free_port());
    $oidcPort = (int) (getenv('AIWS_TEST_OIDC_PORT') ?: h_free_port());
    $GLOBALS['h'] = ['dir' => $dir, 'site' => $site, 'procs' => [], 'port' => $port, 'oidc_port' => $oidcPort];
    $h = &$GLOBALS['h'];
    $h['url'] = 'http://127.0.0.1:' . $h['port'];
    $h['issuer'] = 'http://127.0.0.1:' . $h['oidc_port'];

    // Mock provider.
    $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
    openssl_pkey_export($key, $pem);
    file_put_contents("$dir/oidc/key.pem", $pem);
    file_put_contents("$dir/oidc/control.json", '{}');
    h_spawn('oidc', ['php', '-S', '127.0.0.1:' . $h['oidc_port'], "$site/tests/mock-oidc.php"],
        ['MOCK_OIDC_DIR' => "$dir/oidc", 'MOCK_ISSUER' => $h['issuer'], 'MOCK_REDIRECT' => $h['url'] . '/auth/callback']);

    // Mock runners; archive has none, to show a stopped runner.
    $real = getenv('AIWS_TEST_REAL_RUNNER');   // e.g. /opt/aiws/runner: the real runner with its fake adapters
    $GLOBALS['h']['real'] = (bool) $real;
    foreach (['personal', 'work', 'studio'] as $cat) {
        if ($real) {
            // As in production: the category's user, its own home, socket folder ai-<cat>:www-data 2750.
            mkdir("$dir/run/$cat", 02750);
            chown("$dir/run/$cat", "ai-$cat"); chgrp("$dir/run/$cat", 'www-data'); chmod("$dir/run/$cat", 02750);
            @mkdir("$dir/home", 0755);
            mkdir("$dir/home/$cat", 0700);
            chown("$dir/home/$cat", "ai-$cat");
            h_spawn("runner-$cat", ['runuser', '-u', "ai-$cat", '--', 'env', '-i', "HOME=$dir/home/$cat", 'PATH=/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8',
                "AIWS_CATEGORY=$cat", "AIWS_HOME=$dir/home/$cat", "AIWS_SOCKET=$dir/run/$cat/http.sock", 'AIWS_FAKE=1', 'node', "$real/src/main.ts"]);
            continue;
        }
        mkdir("$dir/run/$cat", 0755);
        mkdir("$dir/fs/$cat", 0755, true);
        h_spawn("runner-$cat", ['node', "$site/tests/mock-runner.mjs", "$dir/run/$cat/http.sock", $cat, "$dir/log/runner-$cat.jsonl"], ['MOCK_KEEPALIVE_MS' => '1000', 'MOCK_FS_ROOT' => "$dir/fs/$cat", 'MOCK_MCP_AUTH' => $h['issuer']]);
    }

    // The tab registry and a stand-in for its root helper (aiws-tabd). archive is registered, with no runner.
    mkdir("$dir/tabs", 0755);
    file_put_contents("$dir/tabs/tabs.json", json_encode(['version' => 1, 'tabs' => [
        ['id' => 'work', 'title' => 'Work', 'icon' => 'briefcase', 'n' => 1, 'order' => 0, 'created' => 1797550000],
        ['id' => 'personal', 'title' => 'Personal', 'icon' => 'user', 'n' => 2, 'order' => 1, 'created' => 1797550000],
        ['id' => 'studio', 'title' => 'Studio', 'icon' => 'palette', 'n' => 3, 'order' => 2, 'created' => 1797550000],
        ['id' => 'archive', 'title' => 'Archive', 'icon' => 'archive', 'n' => 4, 'order' => 3, 'created' => 1797550000],
    ]]));
    h_spawn('tabd', ['node', "$site/tests/mock-tabd.mjs", "$dir/tabs/tabd.sock", "$dir/tabs/tabs.json", "$dir/tabs/requests.jsonl", "$dir/tabs/control.json"]);
    // And one for the Server page's root helper (aiws-opsd).
    h_spawn('opsd', ['node', "$site/tests/mock-opsd.mjs", "$dir/tabs/opsd.sock", "$dir/tabs/tabs.json", "$dir/tabs/ops-requests.jsonl", "$dir/tabs/ops-control.json"]);

    // Site config, as /etc/aiws/site.php would be. Existing suites run with single sign-on; the password
    // suites switch with h_config() (the test pool has opcache off, so a new file counts at once).
    $GLOBALS['h']['config'] = [
        'auth' => 'oidc', 'site_url' => $h['url'], 'issuer' => $h['issuer'], 'client_id' => 'aiws-test', 'client_secret' => 's3cret &=+ with spaces',
        'state_dir' => "$dir/state", 'runner_socket' => "$dir/run/%s/http.sock", 'insecure_issuer' => true, 'trusted_proxy' => '10.20.30.251',
        'cli_status' => "$dir/state/cli-status.json", 'tabs_file' => "$dir/tabs/tabs.json", 'tabs_socket' => "$dir/tabs/tabd.sock", 'ops_socket' => "$dir/tabs/opsd.sock",
    ];
    h_config([]);
    file_put_contents("$dir/state/cli-status.json", json_encode(['claude' => ['result' => 'switched', 'current' => '2.1.351', 'candidate' => '2.1.351', 'previous' => null, 'message' => 'switched after passing its check', 'at' => '2026-12-17T14:07:18Z'], 'agy' => ['result' => 'failed', 'current' => '1.5.32', 'candidate' => '1.5.40', 'previous' => '1.5.30', 'message' => 'check failed', 'at' => '2026-12-17T14:07:30Z']]));
    chown("$dir/state/cli-status.json", 'www-data');
    chown("$dir/state", 'www-data');
    chmod("$dir/state", 0700);

    // php-fpm and nginx from the installer's templates.
    $vars = ['@USER@' => 'www-data', '@NGINX_USER@' => 'www-data', '@FPM@' => "$dir/fpm.sock", '@LOG@' => "$dir/state/php.log",
        '@MEMORY@' => '16M', '@BASEDIR@' => "$site:$dir/state:$dir/site.php:$dir/run:$dir/tabs", '@STATE@' => "$dir/state"];
    file_put_contents("$dir/fpm.conf", "[global]\npid = $dir/fpm.pid\nerror_log = $dir/fpm.log\ndaemonize = no\n\n"
        . h_render(H_SERVER . '/php/aiws-pool.conf.in', $vars) . "\nphp_admin_flag[opcache.enable] = off\n");
    $site_conf = h_render(H_SERVER . '/nginx/aiws.conf.in', ['@LISTEN@' => '127.0.0.1:' . $h['port'], '@ROOT@' => "$site/public",
        '@FPM@' => "$dir/fpm.sock", '@RUNDIR@' => "$dir/run", '@CONFIG@' => "$dir/site.php", '@LOGIN_RATE@' => '60000r/m', '@ACCESS_LOG@' => "$dir/nginx/access.log"]);
    // Until the template carries the tab-id pattern itself, a fixed list of names in a named group
    // ("(?<aiws_cat>one|two)") becomes that pattern here.
    $site_conf = preg_replace('/\(\?<(aiws_[a-z0-9]+)>[a-z]+(?:\|[a-z]+)+\)/', '(?<$1>[a-z][a-z0-9-]{1,23})', $site_conf);
    // The tests talk plain HTTP to 127.0.0.1, standing in for nginx's TLS: PHP is told HTTPS=on, as nginx
    // does for a TLS listener, unless a request asks to be seen as plain HTTP (X-Test-Plain-Http: 1).
    $site_conf = str_replace('include /etc/nginx/fastcgi_params;', "include /etc/nginx/fastcgi_params;\n        fastcgi_param HTTPS \$aiws_test_https;", $site_conf);
    $site_conf = "map \$http_x_test_plain_http \$aiws_test_https { default on; \"1\" \"\"; }\n" . $site_conf;
    file_put_contents("$dir/nginx/site.conf", $site_conf);
    foreach (['body', 'proxy', 'fastcgi'] as $t) { mkdir("$dir/nginx/$t"); chown("$dir/nginx/$t", 'www-data'); }
    file_put_contents("$dir/nginx/nginx.conf", "user www-data;\nworker_processes 1;\npid $dir/nginx/nginx.pid;\nerror_log $dir/nginx/error.log;\n"
        . "worker_shutdown_timeout 3s;\nevents { worker_connections 256; }\nhttp {\n include /etc/nginx/mime.types;\n default_type application/octet-stream;\n"
        . " access_log $dir/nginx/access.log;\n client_body_temp_path $dir/nginx/body;\n proxy_temp_path $dir/nginx/proxy;\n fastcgi_temp_path $dir/nginx/fastcgi;\n"
        . " uwsgi_temp_path $dir/nginx/body;\n scgi_temp_path $dir/nginx/body;\n include $dir/nginx/site.conf;\n}\n");
    // Where PHP logs: whatever the rendered pool says (the template decides the path, not the tests).
    $GLOBALS['h']['php_log'] = preg_match('/^php_admin_value\[error_log\]\s*=\s*(\S+)/m', (string) file_get_contents("$dir/fpm.conf"), $lm) ? $lm[1] : "$dir/fpm.log";
    h_spawn('fpm', ['/usr/sbin/php-fpm8.4', '-F', '-y', "$dir/fpm.conf"]);
    $test = h_run(['nginx', '-t', '-c', "$dir/nginx/nginx.conf"]);
    if ($test['code'] !== 0) throw new RuntimeException("nginx -t failed:\n" . $test['err']);
    h_spawn('nginx', ['nginx', '-c', "$dir/nginx/nginx.conf", '-g', 'daemon off;']);

    h_wait(fn() => file_exists("$dir/fpm.sock"), 'php-fpm');
    foreach (['personal', 'work', 'studio'] as $cat) h_wait(fn() => file_exists("$dir/run/$cat/http.sock"), "runner $cat", 20);
    h_wait(fn() => @fsockopen('127.0.0.1', $h['port']) !== false, 'nginx');
    h_wait(fn() => @fsockopen('127.0.0.1', $h['oidc_port']) !== false, 'mock provider');
    h_wait(fn() => file_exists("$dir/tabs/tabd.sock") && file_exists("$dir/tabs/opsd.sock"), 'the root helpers');
}

/** What PHP has logged so far (the pool's error_log, wherever the template puts it). */
function h_php_log(): string
{
    return (string) @file_get_contents(h()['php_log']);
}

/** Rewrites the site's settings: the harness defaults with these changes ([] puts the defaults back). */
function h_config(array $changes): void
{
    if ($GLOBALS['h'] === null) h();
    $dir = $GLOBALS['h']['dir'];
    file_put_contents("$dir/site.php.new", '<?php return ' . var_export(array_merge($GLOBALS['h']['config'], $changes), true) . ';');
    rename("$dir/site.php.new", "$dir/site.php");
}

/** What the tab helper stand-in received, oldest first; and its control file (busy ids, down). */
function h_tabd_log(): array
{
    $f = h()['dir'] . '/tabs/requests.jsonl';
    return is_file($f) ? array_map(fn($l) => json_decode($l, true), file($f, FILE_IGNORE_NEW_LINES)) : [];
}

function h_tabd_control(array $c): void
{
    file_put_contents(h()['dir'] . '/tabs/control.json', json_encode($c));
}

/** The same for the Server page's helper stand-in; its control file picks the answer (see mock-opsd.mjs). */
function h_opsd_log(): array
{
    $f = h()['dir'] . '/tabs/ops-requests.jsonl';
    return is_file($f) ? array_map(fn($l) => json_decode($l, true), file($f, FILE_IGNORE_NEW_LINES)) : [];
}

function h_opsd_control(array $c): void
{
    file_put_contents(h()['dir'] . '/tabs/ops-control.json', json_encode($c));
}

function harness_stop(): void
{
    $h = $GLOBALS['h'];
    if (!$h) return;
    foreach ($h['procs'] as $p) {
        $s = proc_get_status($p);
        if ($s['running']) posix_kill($s['pid'], SIGTERM);
    }
    foreach ($h['procs'] as $p) proc_close($p);
    if (getenv('AIWS_KEEP_TEST_DIR')) {
        echo "test folder kept: {$h['dir']}\n";
        return;
    }
    h_run(['rm', '-rf', $h['dir']]);
}

/** True when the tests run against the real runner (AIWS_TEST_REAL_RUNNER). */
function h_real(): bool
{
    return (bool) h()['real'];
}

/** A check that only the mock runner can answer (its request log, its scripted shortcuts). */
function mock_only(string $why): bool
{
    if (!h_real()) return true;
    $GLOBALS['aiws_skips'][] = "real runner: $why";
    return false;
}

/** A valid 1x1 PNG. */
function h_png(): string
{
    return base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
}

/** Changes how the mock provider behaves. */
function h_control(array $c): void
{
    file_put_contents(h()['dir'] . '/oidc/control.json', json_encode($c));
}

function h_oidc_state(): array
{
    return json_decode((string) file_get_contents(h()['dir'] . '/oidc/state.json'), true) ?: [];
}

/** SQL against the site's state, as www-data (so WAL files keep the right owner). */
function h_sql(string $sql): string
{
    $r = h_run(['runuser', '-u', 'www-data', '--', 'sqlite3', h()['dir'] . '/state/site.sqlite', $sql]);
    if ($r['code'] !== 0) throw new RuntimeException('sqlite: ' . $r['err']);
    return trim($r['out']);
}

/** What a mock runner received, oldest first. */
function h_runner_log(string $cat): array
{
    $f = h()['dir'] . "/log/runner-$cat.jsonl";
    return is_file($f) ? array_map(fn($l) => json_decode($l, true), file($f, FILE_IGNORE_NEW_LINES)) : [];
}

/** The recheck job exactly as the timer runs it: www-data, the CLI script. Returns its exit code. */
function h_recheck(string ...$args): int
{
    $r = h_run(array_merge(['runuser', '-u', 'www-data', '--', 'env', 'AIWS_SITE_CONFIG=' . h()['dir'] . '/site.php', 'php', h()['site'] . '/bin/recheck.php'], $args));
    $GLOBALS['h_recheck_out'] = trim($r['out']);
    return $r['code'];
}

function h_nginx_reload(): void
{
    $r = h_run(['nginx', '-c', h()['dir'] . '/nginx/nginx.conf', '-s', 'reload']);
    if ($r['code'] !== 0) throw new RuntimeException('reload: ' . $r['err']);
}

function h_cookie_header(Browser $b): array
{
    return $b->cookies ? ['Cookie: ' . implode('; ', array_map(fn($k, $v) => "$k=$v", array_keys($b->cookies), $b->cookies))] : [];
}

/** A browser with its own cookie jar. Secure cookies are kept even over the test's plain http. */
final class Browser
{
    public array $cookies = [];
    public array $setCookies = [];

    public function request(string $method, string $url, array $opt = []): array
    {
        if (str_starts_with($url, '/')) $url = h()['url'] . $url;
        $ch = curl_init($url);
        $own = str_starts_with($url, h()['url']);
        $headers = array_merge($opt['headers'] ?? [], $own && empty($opt['no_cookies']) ? h_cookie_header($this) : [], ['Expect:']);
        $respHeaders = [];
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_HTTPHEADER => $headers, CURLOPT_TIMEOUT => $opt['timeout'] ?? 60, CURLOPT_PATH_AS_IS => true,
            CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$respHeaders) {
                $p = strpos($line, ':');
                if ($p !== false) $respHeaders[strtolower(trim(substr($line, 0, $p)))][] = trim(substr($line, $p + 1));
                return strlen($line);
            },
        ]);
        if (isset($opt['body'])) curl_setopt($ch, CURLOPT_POSTFIELDS, $opt['body']);
        if (isset($opt['file'])) {
            $fh = fopen($opt['file'], 'rb');
            curl_setopt_array($ch, [CURLOPT_UPLOAD => true, CURLOPT_INFILE => $fh, CURLOPT_INFILESIZE => filesize($opt['file'])]);
        }
        $body = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($own) {
            foreach ($respHeaders['set-cookie'] ?? [] as $sc) {
                $this->setCookies[] = $sc;
                [$pair] = explode(';', $sc, 2);
                [$k, $v] = explode('=', $pair, 2) + [1 => ''];
                $expired = preg_match('/expires=([^;]+)/i', $sc, $m) && strtotime($m[1]) < time();
                if ($v === '' || $v === 'deleted' || $expired) unset($this->cookies[$k]); else $this->cookies[$k] = $v;
            }
        }
        return ['status' => $status, 'headers' => $respHeaders, 'body' => (string) $body, 'location' => $respHeaders['location'][0] ?? null];
    }

    public function get(string $url, array $opt = []): array { return $this->request('GET', $url, $opt); }

    /** Signs in through the mock provider. Returns the callback response. */
    public function signIn(string $return = '/chat'): array
    {
        $start = $this->get('/login?return=' . rawurlencode($return));
        eq(302, $start['status'], 'login start');
        $auth = $this->get($start['location']);
        eq(302, $auth['status'], 'provider authorize: ' . $auth['body']);
        return $this->get($auth['location']);
    }

    public function csrf(): string
    {
        $s = $this->get('/api/session');
        eq(200, $s['status'], 'session');
        return json_decode($s['body'], true)['csrf'];
    }

    /** A JSON write with the CSRF token, as client.js sends it. */
    public function write(string $method, string $path, array|object $body = [], ?string $csrf = null): array
    {
        return $this->request($method, $path, ['body' => json_encode($body), 'headers' => [
            'Content-Type: application/json', 'X-CSRF-Token: ' . ($csrf ?? $this->csrf()), 'Origin: ' . h()['url'], 'Sec-Fetch-Site: same-origin',
        ]]);
    }
}

/** Reads an SSE stream for at most $seconds. $onEvent may return false to stop. */
function h_stream(Browser $b, string $path, float $seconds, ?callable $onEvent = null, array $headers = []): array
{
    $start = microtime(true);
    $events = [];
    $buf = '';
    $ch = curl_init(h()['url'] . $path);
    curl_setopt_array($ch, [CURLOPT_HTTPHEADER => array_merge($headers, h_cookie_header($b)), CURLOPT_PATH_AS_IS => true, CURLOPT_TIMEOUT_MS => (int) ($seconds * 1000),
        CURLOPT_WRITEFUNCTION => function ($ch, $data) use (&$buf, &$events, $start, $onEvent) {
            $buf .= $data;
            while (($p = strpos($buf, "\n\n")) !== false) {
                $block = substr($buf, 0, $p);
                $buf = substr($buf, $p + 2);
                $e = ['t' => microtime(true) - $start, 'raw' => $block];
                foreach (explode("\n", $block) as $line) {
                    if (preg_match('/^(id|event|data): ?(.*)$/', $line, $m)) $e[$m[1]] = $m[2];
                }
                $events[] = $e;
                if ($onEvent && $onEvent($e, $events) === false) return 0;
            }
            return strlen($data);
        }]);
    curl_exec($ch);
    return ['events' => $events, 'status' => (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), 'errno' => curl_errno($ch),
        'elapsed' => microtime(true) - $start, 'type' => (string) curl_getinfo($ch, CURLINFO_CONTENT_TYPE)];
}
