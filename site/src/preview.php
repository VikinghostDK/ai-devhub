<?php
declare(strict_types=1);

/**
 * Page previews: a folder of a project or conversation, shown as a web page at /preview/<token>/. What is in
 * it was written by an AI and is not trusted, and it lives on the workspace's own host. So the answers carry a
 * Content-Security-Policy whose sandbox gives the page an origin of its own (no cookies, no storage, no way to
 * read or steer the workspace), and nothing here looks at a cookie: the token is the only key, and it opens
 * nothing but that folder. nginx adds the headers to every answer (server/nginx/aiws.conf.in); the policy itself
 * is made here and handed to nginx in X-Aiws-Preview-Csp. The runner decides what lies in the folder.
 *
 * A token ends with its session, its tab, DELETE, or time. Only its SHA-256 is stored, and it is never logged.
 */

const AIWS_PREVIEW_TOKEN = '[A-Za-z0-9_-]{43}';
const AIWS_PREVIEW_IDLE = 2 * 3600;      // since it was last used
const AIWS_PREVIEW_MAX = 12 * 3600;      // since it was made
const AIWS_PREVIEW_PER_SESSION = 20;
const AIWS_PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';

/** The address of a preview as the browser sees it. From the settings, never from the request's Host. */
function aiws_preview_base(string $token): string
{
    return rtrim((string) aiws_config()['site_url'], '/') . '/preview/' . $token . '/';
}

/** The policy of a preview's own answers. */
function aiws_preview_csp(string $token, bool $internet): string
{
    $b = aiws_preview_base($token);
    $net = $internet ? ' https:' : '';
    return implode('; ', [
        'sandbox ' . AIWS_PREVIEW_SANDBOX,
        "default-src $b data: blob:$net",
        "script-src $b 'unsafe-inline' 'unsafe-eval' blob: data:$net",
        "style-src $b 'unsafe-inline' data:$net",
        "connect-src $b data: blob:$net" . ($internet ? ' wss:' : ''),
        "form-action 'none'",
        "base-uri $b",
        'frame-ancestors ' . rtrim((string) aiws_config()['site_url'], '/'),
    ]);
}

/** POST /api/<tab>/preview {path, internet} */
function aiws_api_preview_start(string $category, array $session): never
{
    $body = aiws_json_body();
    $path = $body['path'] ?? null;
    $internet = $body['internet'] ?? false;
    if (!aiws_fs_path_ok($path, false) || !preg_match('#^(projects|conversations)/.#s', $path)) throw new AiwsHttpError(400, 'bad_path', 'Choose a folder of a project or conversation.');
    if (!is_bool($internet)) throw new AiwsHttpError(400, 'bad_internet', 'internet must be true or false.');
    $r = aiws_runner_call($category, 'POST', '/fs/preview', json_encode(['path' => $path], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    if ($r['status'] !== 200) aiws_pass_json($r);
    $token = aiws_random(32);
    $now = time();
    $expires = $now + AIWS_PREVIEW_IDLE;
    $db = aiws_db();
    aiws_preview_prune();
    $db->prepare('INSERT INTO previews (id, session, tab, path, internet, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
        ->execute([aiws_hash($token), $session['id'], $category, $path, (int) $internet, $now, $expires]);
    // The session may have ended between its check and now; its previews went then, and this one must not stay.
    $db->prepare('DELETE FROM previews WHERE session = :s AND (NOT EXISTS (SELECT 1 FROM sessions WHERE id = :s)
        OR rowid NOT IN (SELECT rowid FROM previews WHERE session = :s ORDER BY rowid DESC LIMIT ' . AIWS_PREVIEW_PER_SESSION . '))')->execute(['s' => $session['id']]);
    aiws_json(200, ['url' => "/preview/$token/", 'expiresAt' => $expires * 1000]);
}

/** DELETE /api/<tab>/preview/<token>: only this session's own. Nothing to end is fine too. */
function aiws_api_preview_end(string $category, string $token, array $session): never
{
    aiws_db()->prepare('DELETE FROM previews WHERE id = ? AND session = ? AND tab = ?')->execute([aiws_hash($token), $session['id'], $category]);
    http_response_code(204);
    exit;
}

/** Previews past their time, and those of tabs that are gone (the recheck job, and before each new one). */
function aiws_preview_prune(): void
{
    aiws_db()->prepare('DELETE FROM previews WHERE expires <= ?')->execute([time()]);
    foreach (aiws_db()->query('SELECT DISTINCT tab FROM previews')->fetchAll(PDO::FETCH_COLUMN) as $tab) {
        if (!aiws_is_category((string) $tab)) aiws_db()->prepare('DELETE FROM previews WHERE tab = ?')->execute([$tab]);
    }
}

/** The live preview behind a token, its time renewed, or null. Its session must still be good: a preview does not keep one alive. */
function aiws_preview_lookup(string $token): ?array
{
    $db = aiws_db();
    $now = time();
    $id = aiws_hash($token);
    $st = $db->prepare('SELECT * FROM previews WHERE id = ?');
    $st->execute([$id]);
    $row = $st->fetchAll()[0] ?? null;
    if (!$row || (int) $row['expires'] <= $now || (int) $row['created'] + AIWS_PREVIEW_MAX <= $now) return null;
    if (!aiws_is_category((string) $row['tab'])) {
        $db->prepare('DELETE FROM previews WHERE id = ?')->execute([$id]);
        return null;
    }
    $st = $db->prepare('SELECT * FROM sessions WHERE id = ?');
    $st->execute([$row['session']]);
    $session = $st->fetchAll()[0] ?? null;
    if (!$session) return null;
    $v = aiws_session_evaluate($session, $now, 'aiws_userinfo');
    if ($v['verdict'] === 'end') {
        aiws_session_end((string) $session['id'], $v['reason']);
        return null;
    }
    if ($v['verdict'] === 'checked') $db->prepare('UPDATE sessions SET checked = ? WHERE id = ?')->execute([$now, $session['id']]);
    $expires = min($now + AIWS_PREVIEW_IDLE, (int) $row['created'] + AIWS_PREVIEW_MAX);
    if ($expires - (int) $row['expires'] >= 60) $db->prepare('UPDATE previews SET expires = ? WHERE id = ?')->execute([$expires, $id]);
    return $row;
}

/**
 * The raw path after /preview/<token>/ as a file path in the folder, decoded once; null when it is not
 * plainly one: "." and "..", empty parts, a coded slash, a backslash, control characters, a second layer of coding.
 */
function aiws_preview_path(string $raw): ?string
{
    if ($raw === '') return '';
    if (strlen($raw) > 12288) return null;
    $folder = str_ends_with($raw, '/');
    $parts = [];
    foreach (explode('/', $folder ? substr($raw, 0, -1) : $raw) as $p) {
        $name = rawurldecode($p);
        if (str_contains($name, '/') || preg_match('/%[0-9A-Fa-f]{2}/', $name) || !aiws_fs_path_ok($name, false)) return null;
        $parts[] = $name;
    }
    $path = implode('/', $parts);
    return strlen($path) > 4095 ? null : $path . ($folder ? '/' : '');
}

/** A short plain answer. The headers around it are nginx's. */
function aiws_preview_text(int $status, string $text): never
{
    http_response_code($status);
    header('Content-Type: text/plain; charset=utf-8');
    echo $text, "\n";
    exit;
}

/** nginx's /preview/ location (AIWS_ROUTE preview). No session, no cookie; every refusal looks the same. */
function aiws_preview_serve(): never
{
    ini_set('default_charset', '');   // or nginx carries PHP's "charset=UTF-8" over to the file's own type (WebAssembly refuses that)
    try {
        if (aiws_config_problem() !== null) aiws_preview_text(503, 'Not available.');
        if (!aiws_request_is_https($_SERVER, (string) aiws_config()['trusted_proxy'])) aiws_preview_text(421, 'HTTPS is required.');
        if (!in_array(aiws_method(), ['GET', 'HEAD'], true)) aiws_preview_text(405, 'Method not allowed.');
        $uri = (string) ($_SERVER['REQUEST_URI'] ?? '');
        if (!preg_match('#^/preview/(' . AIWS_PREVIEW_TOKEN . ')/([^?]*)(\?.*)?$#sD', $uri, $m)) aiws_preview_text(404, 'Not found.');
        [, $token, $raw] = $m;
        $row = aiws_preview_lookup($token);
        if (!$row) aiws_preview_text(404, 'Not found.');
        header('X-Aiws-Preview-Csp: ' . aiws_preview_csp($token, (bool) $row['internet']));
        $path = aiws_preview_path($raw);
        if ($path === null) aiws_preview_text(404, 'Not found.');
        if (($_SERVER['HTTP_SEC_FETCH_DEST'] ?? '') === 'document') aiws_preview_window($token, $path, $m[3] ?? '');
        header('X-Aiws-Preview-Tab: ' . $row['tab']);
        header('X-Aiws-Preview-File: ' . http_build_query(['root' => $row['path'], 'path' => $path]));
        header('X-Accel-Redirect: @aiws_preview');
        exit;
    } catch (AiwsHttpError $e) {
        aiws_preview_text($e->status, 'Not available just now.');
    } catch (Throwable $e) {
        error_log('aiws: preview: ' . get_class($e) . ' at ' . basename($e->getFile()) . ':' . $e->getLine());
        aiws_preview_text(500, 'Something went wrong.');
    }
}

/**
 * A preview opened in its own window. A policy cannot stop a page from sending its own window to another
 * address, with whatever it wants to tell in it: "no internet" would not be true. So the window shows a frame
 * around the page, as the workspace does, and the frame's policy lets it go nowhere but this preview.
 * Nothing runs in the outer page, and nothing of the visitor's is in it; the frame's own sandbox is the page's.
 */
function aiws_preview_window(string $token, string $path, string $query): never
{
    $style = 'html,body{margin:0;height:100%;background:#fff}iframe{display:block;width:100%;height:100%;border:0}';
    header('X-Aiws-Preview-Csp: ' . implode('; ', [
        "default-src 'none'", 'frame-src ' . aiws_preview_base($token),
        "style-src 'sha256-" . base64_encode(hash('sha256', $style, true)) . "'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'",
    ]));
    header('Cross-Origin-Opener-Policy: same-origin');
    header('Content-Type: text/html; charset=utf-8');
    $src = "/preview/$token/" . implode('/', array_map('rawurlencode', explode('/', $path))) . $query;
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview</title><style>',
        $style, '</style></head><body><iframe title="Preview" sandbox="', AIWS_PREVIEW_SANDBOX, '" referrerpolicy="no-referrer" allow="" src="', aiws_e($src), '"></iframe></body></html>';
    exit;
}
