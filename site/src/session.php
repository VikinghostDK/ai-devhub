<?php
declare(strict_types=1);

/**
 * Sessions: a random cookie (__Host-, Secure, HttpOnly, SameSite=Lax) whose SHA-256 is the row id.
 * kind 'password': the install's own account; idle and maximum age only.
 * kind 'oidc': bound to one single sign-on account (sub) and its access token, which is used to ask
 * userinfo again at most every recheck_seconds. A 401/403 there ends the session; trouble reaching
 * the provider refuses the request but keeps the session for the next try.
 * A session of the other kind than the settings' auth ends at once.
 */

function aiws_cookie(string $name, string $value, int $maxAge): void
{
    setcookie($name, $value, [
        'expires' => $maxAge > 0 ? time() + $maxAge : 1, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Lax',
    ]);
}

/** ['verdict' => ok|checked|end, 'reason' => …]; throws AiwsHttpError 503 when the provider cannot be asked. */
function aiws_session_evaluate(array $row, int $now, callable $userinfo): array
{
    $c = aiws_config();
    $kind = (string) ($row['kind'] ?? 'oidc');
    if ($kind !== $c['auth']) return ['verdict' => 'end', 'reason' => 'the sign-in method changed'];
    if ($now - (int) $row['created'] > $c['session_max']) return ['verdict' => 'end', 'reason' => 'too old'];
    if ($now - (int) $row['seen'] > $c['session_idle']) return ['verdict' => 'end', 'reason' => 'idle'];
    if ($kind === 'password') return ['verdict' => 'ok', 'reason' => ''];
    if ((int) $row['token_expires'] <= $now) return ['verdict' => 'end', 'reason' => 'access token expired'];
    if ($now - (int) $row['checked'] < $c['recheck_seconds']) return ['verdict' => 'ok', 'reason' => ''];
    $r = $userinfo((string) $row['access_token']);
    if ($r['status'] === 401 || $r['status'] === 403) return ['verdict' => 'end', 'reason' => 'permission withdrawn'];
    if ($r['status'] !== 200 || !is_array($r['claims'])) {
        // Refused for now (no new request, no new stream: streams end every 60 s); ended for good once the
        // sign-on service has not confirmed this session for unreachable_seconds.
        if ($now - (int) $row['checked'] >= $c['unreachable_seconds']) return ['verdict' => 'end', 'reason' => 'sign-on service unreachable too long'];
        throw new AiwsHttpError(503, 'provider_unavailable', 'The single sign-on service could not confirm your access just now. Try again in a moment.');
    }
    if (($r['claims']['sub'] ?? null) !== $row['sub']) return ['verdict' => 'end', 'reason' => 'another account'];
    return ['verdict' => 'checked', 'reason' => ''];
}

function aiws_session_lookup(): ?array
{
    $token = $_COOKIE[AIWS_SESSION_COOKIE] ?? null;
    if (!is_string($token) || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $token)) return null;
    $st = aiws_db()->prepare('SELECT * FROM sessions WHERE id = ?');
    $st->execute([aiws_hash($token)]);
    return $st->fetch() ?: null;
}

/** The checked session, or AiwsHttpError 401 (signed_out) / 503. */
function aiws_session_require(): array
{
    $row = aiws_session_lookup();
    if (!$row) throw new AiwsHttpError(401, 'signed_out', 'Sign in first.');
    $now = time();
    $v = aiws_session_evaluate($row, $now, 'aiws_userinfo');
    if ($v['verdict'] === 'end') {
        aiws_session_end((string) $row['id'], $v['reason']);
        aiws_cookie(AIWS_SESSION_COOKIE, '', 0);
        throw new AiwsHttpError(401, 'signed_out', 'Your session has ended. Sign in again.');
    }
    $set = [];
    if ($v['verdict'] === 'checked') $set['checked'] = $now;
    if ($now - (int) $row['seen'] >= 60) $set['seen'] = $now;
    if ($set) {
        $cols = implode(', ', array_map(fn($k) => "$k = :$k", array_keys($set)));
        aiws_db()->prepare("UPDATE sessions SET $cols WHERE id = :id")->execute($set + ['id' => $row['id']]);
    }
    return array_merge($row, $set);
}

function aiws_session_create(string $sub, string $name, string $accessToken, int $expiresIn, ?string $csrf = null, string $kind = 'oidc'): void
{
    $token = aiws_random(32);
    $now = time();
    aiws_db()->prepare('INSERT INTO sessions (id, sub, name, access_token, token_expires, csrf, created, seen, checked, kind, reauth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        ->execute([aiws_hash($token), $sub, $name, $accessToken, $now + $expiresIn, $csrf ?? aiws_random(32), $now, $now, $now, $kind,
            $kind === 'password' ? $now : 0]);
    $_COOKIE[AIWS_SESSION_COOKIE] = $token;
    aiws_cookie(AIWS_SESSION_COOKIE, $token, aiws_config()['session_max']);
}

/** Ends a session and counts it, so the recheck job knows open live streams must be cut. */
function aiws_session_end(string $id, string $reason): void
{
    $db = aiws_db();
    $del = $db->prepare('DELETE FROM sessions WHERE id = ?');
    $del->execute([$id]);
    if ($del->rowCount() > 0) {
        $db->prepare("INSERT INTO meta (k, v) VALUES ('ended', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1")->execute();
        error_log('aiws: session ended: ' . $reason);
    }
}

/** Every write carries the session's CSRF token in X-CSRF-Token, and comes from this site. */
function aiws_csrf_require(array $session): void
{
    $sent = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if (!is_string($sent) || $sent === '' || !hash_equals((string) $session['csrf'], $sent)) {
        throw new AiwsHttpError(403, 'csrf', 'The request was refused: missing or wrong CSRF token.');
    }
    if (!aiws_same_origin($_SERVER, aiws_config()['site_url'])) {
        throw new AiwsHttpError(403, 'csrf', 'The request was refused: it came from another site.');
    }
}

/**
 * The recheck job (bin/recheck.php, every 30 s): asks userinfo for every session that is due, ends
 * the ones that fail. Returns the end counter when sessions ended that nginx has not yet been reloaded
 * for (so their open streams are cut), or null. It is acknowledged only by aiws_recheck_ack(), after
 * the reload really worked: a failed reload is tried again next time.
 */
function aiws_recheck_all(): ?string
{
    $db = aiws_db();
    $now = time();
    foreach ($db->query('SELECT * FROM sessions')->fetchAll() as $row) {
        try {
            $v = aiws_session_evaluate($row, $now, 'aiws_userinfo');
        } catch (AiwsHttpError) {
            continue;
        }
        if ($v['verdict'] === 'end') aiws_session_end((string) $row['id'], $v['reason']);
        if ($v['verdict'] === 'checked') $db->prepare('UPDATE sessions SET checked = ? WHERE id = ?')->execute([$now, $row['id']]);
    }
    $db->prepare('DELETE FROM logins WHERE created < ?')->execute([$now - aiws_config()['login_ttl']]);
    aiws_preview_prune();
    $ended = (string) aiws_meta('ended', '0');
    return $ended === aiws_meta('ended_seen', '0') ? null : $ended;
}

/** nginx was reloaded for every session ended up to $counter. */
function aiws_recheck_ack(string $counter): void
{
    if (!ctype_digit($counter)) return;
    if ((int) $counter > (int) aiws_meta('ended_seen', '0')) aiws_meta_set('ended_seen', $counter);
}
