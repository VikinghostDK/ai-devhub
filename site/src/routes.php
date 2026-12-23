<?php
declare(strict_types=1);

/**
 * The runner API routes the browser may use, from runner/src/contract.ts. Anything not listed
 * here never reaches a runner. Not here, because nginx serves them after asking PHP (auth_request):
 * the live stream, and POST /fs/upload (up to 2 GB, streamed straight to the runner).
 *
 * Kinds: json (passed through by PHP), upload (≤ 50 MB, copied by PHP in pieces),
 * preview-* (answered by the site itself), download (streamed by PHP), accel (PHP checks, then nginx streams it from the runner: Range, zips).
 */

const AIWS_ID = '[A-Za-z0-9_-]{1,64}';
const AIWS_MCP = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}';
const AIWS_MAX_TEXT = 8 * 1048576; // PUT /fs/text: 2 MB of text, escaped as JSON

/** [pattern, methods => kind, allowed query parameters] */
function aiws_routes(): array
{
    $id = AIWS_ID;
    $mcp = AIWS_MCP;
    return [
        ["state", ['GET' => 'json'], []],
        ["state/refresh", ['POST' => 'json'], []],
        // Signing the AIs in from the browser: the program's own login, relayed. The body of /input (a code
        // the owner types) passes straight through and is never logged by the site.
        ["signin/(claude|chatgpt|gemini)", ['POST' => 'json'], []],
        ["signin/$id", ['GET' => 'json', 'DELETE' => 'json'], []],
        ["signin/$id/input", ['POST' => 'json'], []],
        ["signout/(claude|chatgpt|gemini)", ['POST' => 'json'], []],
        ["mcp", ['GET' => 'json'], []],
        ["mcp/registry", ['GET' => 'json'], ['q']],
        ["mcp/import", ['POST' => 'json'], []],
        ["mcp/$mcp", ['PUT' => 'json', 'DELETE' => 'json'], []],
        ["mcp/$mcp/check", ['POST' => 'json'], []],
        ["mcp/$mcp/login", ['POST' => 'mcp-login'], []],           // finished only through /mcp/callback, never directly
        ["skills", ['GET' => 'json'], []],
        ["skills/import", ['POST' => 'import'], ['replace']],      // a zip as raw body, or JSON {url}; replace=a,b updates those
        ["skills/$mcp", ['GET' => 'json', 'PUT' => 'json', 'DELETE' => 'json'], []],
        ["skills/$mcp/file", ['GET' => 'json'], ['path']],          // one file of a skill, for review: {text|null, size}
        ["conversations", ['GET' => 'json', 'POST' => 'json'], ['q', 'archived']],
        ["conversations/$id", ['GET' => 'json', 'PATCH' => 'json', 'DELETE' => 'json'], []],
        ["conversations/$id/messages", ['POST' => 'json'], []],
        ["conversations/$id/stop", ['POST' => 'json'], []],
        ["conversations/$id/waiting/$id", ['DELETE' => 'json'], []],     // a message written while an AI answers
        ["conversations/$id/waiting/$id/send", ['POST' => 'json'], []],
        ["conversations/$id/resume", ['POST' => 'json'], []],             // a team goes on with its unfinished tasks
        ["conversations/$id/files", ['POST' => 'upload'], []],
        ["conversations/$id/changes", ['GET' => 'json'], []],            // what each answer changed in its folder
        ["conversations/$id/changes/$id", ['GET' => 'json'], ['path']],  // one file of one answer; path is relative to the folder
        ["conversations/$id/changes/$id/undo", ['POST' => 'json'], []],
        ["files/$id", ['GET' => 'download'], []],
        ["approvals/$id", ['POST' => 'json'], []],
        ["projects", ['GET' => 'json', 'POST' => 'json'], []],
        // A project name is one folder name: at most 255 bytes, so 765 characters when every byte is encoded.
        ["projects/[A-Za-z0-9%._~!$&'()*+,;=@-]{1,765}", ['PATCH' => 'json', 'DELETE' => 'json'], []],
        ["projects/[A-Za-z0-9%._~!$&'()*+,;=@-]{1,765}/memory", ['GET' => 'json', 'PUT' => 'json'], []],
        ["projects/[A-Za-z0-9%._~!$&'()*+,;=@-]{1,765}/git", ['GET' => 'json'], []],
        ["projects/[A-Za-z0-9%._~!$&'()*+,;=@-]{1,765}/git/diff", ['GET' => 'json'], ['path']],   // path is relative to the project
        ["projects/[A-Za-z0-9%._~!$&'()*+,;=@-]{1,765}/git/(?:branch|commit|push|pull|pull-request)", ['POST' => 'json'], []],
        // The person's GitHub connection. The token in PUT passes straight through and is never logged by the site.
        ["github", ['GET' => 'json', 'PUT' => 'json', 'DELETE' => 'json'], []],
        ["github/clone", ['POST' => 'json'], []],
        ["github/jobs/$id", ['GET' => 'json'], []],
        ["fs", ['GET' => 'json'], ['path']],
        ["fs/file", ['GET' => 'accel'], ['path', 'download']],
        ["fs/text", ['GET' => 'json', 'PUT' => 'json'], ['path']],
        ["fs/folder", ['POST' => 'json'], []],
        ["fs/move", ['POST' => 'json'], []],
        ["fs/copy", ['POST' => 'json'], []],
        ["fs/trash", ['GET' => 'json', 'POST' => 'json', 'DELETE' => 'json'], []],
        ["fs/restore", ['POST' => 'json'], []],
        ["fs/zip", ['GET' => 'accel'], ['path']],
        ["fs/upload/start", ['POST' => 'json'], []],              // the pieces themselves (PUT) go through nginx
        ["fs/upload/$id/finish", ['POST' => 'json'], []],
        ["fs/upload/$id", ['DELETE' => 'json'], []],
        ["fs/search", ['GET' => 'json'], ['q', 'path']],
        ["preview", ['POST' => 'preview-start'], []],                 // a page preview (preview.php): the site's own, not passed on
        ["preview/" . AIWS_PREVIEW_TOKEN, ['DELETE' => 'preview-end'], []],
        ["roles", ['GET' => 'json', 'POST' => 'json'], []],              // team mode: roles and saved teams, ids the runner's own
        ["roles/$id", ['PATCH' => 'json', 'DELETE' => 'json'], []],
        ["teams", ['GET' => 'json', 'POST' => 'json'], []],
        ["teams/$id", ['PATCH' => 'json', 'DELETE' => 'json'], []],
        ["servers", ['GET' => 'json', 'POST' => 'json'], []],
        ["servers/[a-z0-9-]{1,32}", ['PATCH' => 'json', 'DELETE' => 'json'], []],
        ["servers/[a-z0-9-]{1,32}/check", ['POST' => 'json'], []],
    ];
}

/** ['kind', 'path', 'query' => allowed names] or ['error' => 404|405]. $rest is the raw path after /api/<category>/. */
function aiws_route(string $method, string $rest): array
{
    foreach (aiws_routes() as [$pattern, $methods, $query]) {
        if (!preg_match('#^' . $pattern . '$#D', $rest)) continue;
        if (!isset($methods[$method])) return ['error' => 405, 'allow' => implode(', ', array_keys($methods))];
        if (preg_match('#^projects/([^/]+)(/.+)?$#D', $rest, $m)) {
            // One project name, URI-encoded once: decoded it must be a single plain path part.
            $name = rawurldecode($m[1]);
            if (strlen($name) > 255 || !aiws_fs_path_ok($name, false) || str_contains($name, '/') || preg_match('/%[0-9A-Fa-f]{2}/', $name)) return ['error' => 404];
            $rest = 'projects/' . rawurlencode($name) . ($m[2] ?? '');
        }
        return ['kind' => $methods[$method], 'path' => '/' . $rest, 'query' => $query];
    }
    return ['error' => 404];
}

/**
 * A file path as the contract has it: relative, "/" between parts, no empty, "." or ".." part, no control
 * characters (NUL included), valid UTF-8. "" is the top. The runner checks again after resolving links.
 */
function aiws_fs_path_ok(mixed $p, bool $allowTop = true): bool
{
    if (!is_string($p) || strlen($p) > 4096 || !mb_check_encoding($p, 'UTF-8')) return false;
    if ($p === '') return $allowTop;
    if (preg_match('/[\x00-\x1f\x7f\\\\]/', $p)) return false;
    foreach (explode('/', $p) as $part) {
        if ($part === '' || $part === '.' || $part === '..') return false;
    }
    return true;
}

/**
 * The query string passed on, rebuilt from the allowed parameters only. Throws 400 for a bad value,
 * so nothing doubtful is ever forwarded.
 */
function aiws_route_query(string $runnerPath, array $get, ?array $allowed = null): string
{
    if ($allowed === null) {
        foreach (aiws_routes() as [$pattern, , $query]) if (preg_match('#^' . $pattern . '$#D', ltrim($runnerPath, '/'))) { $allowed = $query; break; }
    }
    $out = [];
    foreach ($allowed ?? [] as $name) {
        if (!array_key_exists($name, $get)) continue;
        $v = $get[$name];
        $bad = fn() => throw new AiwsHttpError(400, 'bad_' . $name, "The $name parameter is not acceptable.");
        switch ($name) {
            case 'q':
                if (!is_string($v)) { if ($runnerPath === '/conversations') continue 2; $bad(); }
                if (preg_match('/[\x00-\x1f\x7f]/', $v) || !mb_check_encoding($v, 'UTF-8')) $bad();
                if ($v !== '') $out['q'] = mb_substr($v, 0, 200);
                break;
            case 'archived':
                if ($v === '0' || $v === '1') $out['archived'] = $v;
                break;
            case 'download':
                if ($v !== '0' && $v !== '1') $bad();
                $out['download'] = $v;
                break;
            case 'replace':
                // Skills a zip may update: comma-separated skill names, nothing else.
                $names = is_string($v) && strlen($v) <= 2000 ? explode(',', $v) : [];
                if (!$names || count($names) > 50) $bad();
                foreach ($names as $n) if (!preg_match('/^[a-z0-9][a-z0-9._-]{0,63}$/D', $n)) $bad();
                $out['replace'] = implode(',', $names);
                break;
            case 'path':
                if (!aiws_fs_path_ok($v)) throw new AiwsHttpError(400, 'bad_path', 'That path is not allowed.');
                $out['path'] = $v;
                break;
        }
    }
    return http_build_query($out);
}
