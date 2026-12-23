<?php
declare(strict_types=1);

/**
 * The site's own small SQLite file: sessions, sign-ins in progress, cached provider documents.
 * It lives in state_dir (www-data, 0700). Cookie values and states are stored only as SHA-256.
 */

function aiws_db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    $dir = aiws_config()['state_dir'];
    $pdo = new PDO('sqlite:' . $dir . '/site.sqlite', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
    $pdo->query('PRAGMA busy_timeout = 5000');
    $pdo->query('PRAGMA journal_mode = WAL');
    $pdo->query('PRAGMA synchronous = NORMAL');
    aiws_db_migrate($pdo);
    return $pdo;
}

function aiws_db_migrate(PDO $pdo): void
{
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() >= 5) return;
    $pdo->query('BEGIN IMMEDIATE');
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 1) {
        $pdo->query('CREATE TABLE sessions (
            id TEXT PRIMARY KEY, sub TEXT NOT NULL, name TEXT NOT NULL,
            access_token TEXT NOT NULL, token_expires INTEGER NOT NULL, csrf TEXT NOT NULL,
            created INTEGER NOT NULL, seen INTEGER NOT NULL, checked INTEGER NOT NULL)');
        $pdo->query('CREATE TABLE logins (
            state TEXT PRIMARY KEY, browser TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
            return_to TEXT NOT NULL, created INTEGER NOT NULL)');
        $pdo->query('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
        $pdo->query('CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)');
        $pdo->query('PRAGMA user_version = 1');
    }
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 2) {
        // MCP OAuth sign-ins in progress: the state belongs to one session and one category.
        $pdo->query('CREATE TABLE mcp_logins (state TEXT PRIMARY KEY, session TEXT NOT NULL, category TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL)');
        $pdo->query('PRAGMA user_version = 2');
    }
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 3) {
        // Password sign-in: one owner account (id 1), its one-time recovery codes, setup tokens and the
        // throttle. Sessions say which kind of sign-in made them and when the password was last given.
        $pdo->query('CREATE TABLE account (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, hash TEXT NOT NULL,
            totp_secret TEXT, totp_pending TEXT, totp_last_step INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL)');
        $pdo->query('CREATE TABLE recovery_codes (hash TEXT PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0)');
        $pdo->query('CREATE TABLE setup_tokens (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
        $pdo->query('CREATE TABLE throttle (k TEXT PRIMARY KEY, fails INTEGER NOT NULL, first INTEGER NOT NULL, until INTEGER NOT NULL)');
        $pdo->query("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'oidc'");
        $pdo->query('ALTER TABLE sessions ADD COLUMN reauth INTEGER NOT NULL DEFAULT 0');
        $pdo->query('PRAGMA user_version = 3');
    }
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 4) {
        // Wrong passwords given inside a session (re-authentication): each session has its own count.
        $pdo->query('ALTER TABLE sessions ADD COLUMN reauth_fails INTEGER NOT NULL DEFAULT 0');
        $pdo->query('PRAGMA user_version = 4');
    }
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 5) {
        // Page previews (preview.php): id is the token's SHA-256. However a session goes, its previews go with it.
        $pdo->query('CREATE TABLE previews (id TEXT PRIMARY KEY, session TEXT NOT NULL, tab TEXT NOT NULL, path TEXT NOT NULL,
            internet INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL)');
        $pdo->query('CREATE TRIGGER previews_end AFTER DELETE ON sessions BEGIN DELETE FROM previews WHERE session = OLD.id; END');
        $pdo->query('PRAGMA user_version = 5');
    }
    $pdo->query('COMMIT');
}

function aiws_meta(string $k, ?string $default = null): ?string
{
    $st = aiws_db()->prepare('SELECT v FROM meta WHERE k = ?');
    $st->execute([$k]);
    $v = $st->fetchColumn();
    return $v === false ? $default : (string) $v;
}

function aiws_meta_set(string $k, string $v): void
{
    aiws_db()->prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')->execute([$k, $v]);
}

function aiws_cache_get(string $k, int $maxAge): ?string
{
    $st = aiws_db()->prepare('SELECT v, at FROM cache WHERE k = ?');
    $st->execute([$k]);
    $row = $st->fetch();
    return $row && time() - (int) $row['at'] < $maxAge ? (string) $row['v'] : null;
}

function aiws_cache_put(string $k, string $v): void
{
    aiws_db()->prepare('INSERT INTO cache (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at')
        ->execute([$k, $v, time()]);
}

function aiws_random(int $bytes = 32): string
{
    return aiws_b64url(random_bytes($bytes));
}

function aiws_hash(string $v): string
{
    return hash('sha256', $v);
}
