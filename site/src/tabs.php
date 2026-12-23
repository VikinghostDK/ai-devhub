<?php
declare(strict_types=1);

/**
 * Tabs (in code: categories). The list is data: /etc/aiws/tabs.json, written only by the root helper
 * aiws-tabd. The site reads the file for every request that needs it and asks the helper, over its
 * socket, for every change. Only what the registry lists is a tab; anything else is 404.
 */

const AIWS_TAB_ID = '[a-z][a-z0-9-]{1,23}';
// Never a tab id, whatever the file says: the site's own routes. One list with the root helper
// (%RESERVED in server/bin/aiws-tabd); a test keeps the two the same.
const AIWS_TAB_RESERVED = ['account', 'activity', 'api', 'app', 'auth', 'js', 'live', 'login', 'logout', 'mcp', 'programs',
    'session', 'setup', 'signin', 'signout', 'static', 'tabs'];
const AIWS_TAB_ICON = '/^[a-z]{1,16}$/D';   // the root helper's rule (good_icon in aiws-tabd)

final class AiwsTabsError extends RuntimeException
{
    public function __construct(public readonly int $status, public readonly string $errorCode, string $message)
    {
        parent::__construct($message);
    }
}

function aiws_tab_title_ok(mixed $t): bool
{
    return is_string($t) && $t === trim($t) && mb_check_encoding($t, 'UTF-8')
        && mb_strlen($t) >= 1 && mb_strlen($t) <= 24 && !preg_match('/[\x00-\x1f\x7f\x{80}-\x{9f}\x{2028}\x{2029}]/u', $t);
}

/** The registry, checked, in the owner's order: [id => ['id','title','icon','order','n']]. Cached per request. */
function aiws_tabs(bool $fresh = false): array
{
    static $tabs = null;
    if ($tabs !== null && !$fresh) return $tabs;
    $raw = @file_get_contents(aiws_config()['tabs_file']);
    return $tabs = aiws_tabs_parse($raw === false ? null : $raw);
}

/** The registry file's text -> its valid tabs (bad, reserved, duplicate entries are left out), sorted. */
function aiws_tabs_parse(?string $raw): array
{
    $doc = $raw === null ? null : json_decode($raw, true);
    $out = [];
    foreach (is_array($doc) && is_array($doc['tabs'] ?? null) ? $doc['tabs'] : [] as $t) {
        if (!is_array($t) || !is_string($t['id'] ?? null) || !preg_match('/^' . AIWS_TAB_ID . '$/D', $t['id'])) continue;
        if (in_array($t['id'], AIWS_TAB_RESERVED, true) || isset($out[$t['id']]) || !aiws_tab_title_ok($t['title'] ?? null)) continue;
        $out[$t['id']] = ['id' => $t['id'], 'title' => $t['title'],
            'icon' => is_string($t['icon'] ?? null) && preg_match(AIWS_TAB_ICON, $t['icon']) ? $t['icon'] : 'folder',
            'order' => is_int($t['order'] ?? null) ? $t['order'] : 1000, 'n' => is_int($t['n'] ?? null) ? $t['n'] : 0];
        if (count($out) >= 12) break;
    }
    uasort($out, fn($a, $b) => [$a['order'], $a['id']] <=> [$b['order'], $b['id']]);
    return $out;
}

function aiws_is_category(string $c): bool
{
    return preg_match('/^' . AIWS_TAB_ID . '$/D', $c) === 1 && isset(aiws_tabs()[$c]);
}

function aiws_tab_title(string $id): string
{
    return aiws_tabs()[$id]['title'] ?? $id;
}

/** What the browser gets: [{id, title, icon, order}] (plus label, the same as title, for older pages). */
function aiws_tabs_public(): array
{
    $out = [];
    foreach (array_values(aiws_tabs()) as $i => $t) {
        $out[] = ['id' => $t['id'], 'title' => $t['title'], 'label' => $t['title'], 'icon' => $t['icon'], 'order' => $i];
    }
    return $out;
}

/**
 * One request to the root helper: one JSON line out, one JSON line back. Its failures become HTTP
 * errors with the helper's own plain sentence; a helper that is not there is 503.
 */
function aiws_tabd(array $request, int $timeout = 90): array
{
    $sock = @stream_socket_client('unix://' . aiws_config()['tabs_socket'], $errno, $errstr, 5);
    if ($sock === false) throw new AiwsHttpError(503, 'tabs_unavailable', 'Tabs cannot be changed right now: the tab helper is not running.');
    stream_set_timeout($sock, $timeout);
    fwrite($sock, json_encode($request, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n");
    $line = fgets($sock, 1048576);
    $meta = stream_get_meta_data($sock);
    fclose($sock);
    if ($line === false) {
        throw new AiwsHttpError($meta['timed_out'] ? 504 : 502, 'tabs_failed', $meta['timed_out'] ? 'The tab helper did not answer in time.' : 'The tab helper gave no answer.');
    }
    $answer = json_decode($line, true);
    if (!is_array($answer)) throw new AiwsHttpError(502, 'tabs_failed', 'The tab helper gave an unreadable answer.');
    aiws_tabs(true);
    if (($answer['ok'] ?? false) === true) return $answer;
    $code = is_string($answer['code'] ?? null) ? $answer['code'] : 'failed';
    $message = is_string($answer['message'] ?? null) ? mb_substr($answer['message'], 0, 300) : 'The tab could not be changed.';
    $status = match (true) {
        in_array($code, ['busy', 'limit', 'exists', 'conflict'], true) => 409,
        in_array($code, ['not_found', 'unknown'], true) => 404,
        in_array($code, ['invalid', 'bad_request', 'bad_title', 'bad_icon', 'bad_order'], true) => 400,
        default => 502,
    };
    throw new AiwsHttpError($status, $code, $message);
}

/** The tab as the browser sees it, from a helper answer. */
function aiws_tab_out(mixed $t): array
{
    if (!is_array($t) || !is_string($t['id'] ?? null)) throw new AiwsHttpError(502, 'tabs_failed', 'The tab helper gave an unexpected answer.');
    $pub = aiws_tabs_public();
    foreach ($pub as $p) if ($p['id'] === $t['id']) return $p;
    return ['id' => $t['id'], 'title' => (string) ($t['title'] ?? $t['id']), 'label' => (string) ($t['title'] ?? $t['id']),
        'icon' => (string) ($t['icon'] ?? 'folder'), 'order' => count($pub)];
}

/**
 * /api/tabs…: POST (add), PATCH /:id (rename), PUT /order, DELETE /:id (remove; needs the typed title
 * and, with password sign-in, a recent re-authentication).
 */
function aiws_api_tabs(string $rest): never
{
    $session = aiws_session_require();
    $method = aiws_method();
    if ($method !== 'GET') aiws_csrf_require($session);
    $body = in_array($method, ['POST', 'PATCH', 'PUT', 'DELETE'], true) ? aiws_json_body() : [];
    if ($rest === '' && $method === 'GET') aiws_json(200, ['tabs' => aiws_tabs_public()]);
    if ($rest === '' && $method === 'POST') {
        $title = $body['title'] ?? null;
        $icon = $body['icon'] ?? 'folder';
        if (!aiws_tab_title_ok($title)) throw new AiwsHttpError(400, 'bad_title', 'A title is 1 to 24 characters.');
        if (!is_string($icon) || !preg_match(AIWS_TAB_ICON, $icon)) throw new AiwsHttpError(400, 'bad_icon', 'That icon is not one of the set.');
        if (count(aiws_tabs()) >= 12) throw new AiwsHttpError(409, 'limit', 'There can be at most 12 tabs.');
        $a = aiws_tabd(['op' => 'add', 'title' => $title, 'icon' => $icon]);
        aiws_json(201, ['tab' => aiws_tab_out($a['tab'] ?? null)]);
    }
    if ($rest === 'order' && $method === 'PUT') {
        $ids = $body['ids'] ?? null;
        $known = array_keys(aiws_tabs());
        if (!is_array($ids) || !array_is_list($ids) || count($ids) !== count($known) || count(array_unique($ids, SORT_REGULAR)) !== count($ids)
            || array_diff($known, $ids) || array_filter($ids, fn($i) => !is_string($i))) {
            throw new AiwsHttpError(400, 'bad_order', 'The order must name every tab once.');
        }
        aiws_tabd(['op' => 'order', 'ids' => array_values($ids)]);
        aiws_json(200, ['tabs' => aiws_tabs_public()]);
    }
    if (!preg_match('/^' . AIWS_TAB_ID . '$/D', $rest) || !aiws_is_category($rest)) throw new AiwsHttpError(404, 'not_found', 'No such tab.');
    $tab = aiws_tabs()[$rest];
    if ($method === 'PATCH') {
        $req = ['op' => 'rename', 'id' => $rest, 'title' => $tab['title'], 'icon' => $tab['icon']];
        if (array_key_exists('title', $body)) {
            if (!aiws_tab_title_ok($body['title'])) throw new AiwsHttpError(400, 'bad_title', 'A title is 1 to 24 characters.');
            $req['title'] = $body['title'];
        }
        if (array_key_exists('icon', $body)) {
            if (!is_string($body['icon']) || !preg_match(AIWS_TAB_ICON, $body['icon'])) throw new AiwsHttpError(400, 'bad_icon', 'That icon is not one of the set.');
            $req['icon'] = $body['icon'];
        }
        $a = aiws_tabd($req);
        aiws_json(200, ['tab' => aiws_tab_out($a['tab'] ?? ['id' => $rest] + $req)]);
    }
    if ($method === 'DELETE') {
        if (!is_string($body['confirm'] ?? null) || !hash_equals($tab['title'], $body['confirm'])) {
            throw new AiwsHttpError(400, 'confirm', 'Type the tab\'s title to remove it.');
        }
        if (aiws_auth_mode() === 'password') aiws_reauth_require($session);
        aiws_tabd(['op' => 'remove', 'id' => $rest]);
        aiws_db()->prepare('DELETE FROM previews WHERE tab = ?')->execute([$rest]);   // a later tab may get the same id
        http_response_code(204);
        exit;
    }
    throw new AiwsHttpError(405, 'method', 'Method not allowed.');
}

/** A small JSON object body; refused unless it is one. */
function aiws_json_body(): array
{
    $raw = aiws_small_body();
    if ($raw === '') return [];
    if (!str_starts_with(strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? '')), 'application/json')) throw new AiwsHttpError(415, 'content_type', 'Send JSON.');
    $v = json_decode($raw, true);
    if (!is_array($v) || (array_is_list($v) && $v !== [])) throw new AiwsHttpError(400, 'bad_json', 'The request is not a JSON object.');
    return $v;
}
