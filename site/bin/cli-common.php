<?php
declare(strict_types=1);

/**
 * Shared by the root commands in this folder. They run as root, then take the identity of the owner of
 * the site's state folder (www-data) before touching its database, so no file there ever belongs to
 * root. Settings from AIWS_SITE_CONFIG or /etc/aiws/site.php, as the site reads them.
 */

if (PHP_SAPI !== 'cli') exit(1);
require dirname(__DIR__) . '/src/bootstrap.php';

function cli_fail(string $message, int $code = 1): never
{
    fwrite(STDERR, basename($_SERVER['argv'][0] ?? 'aiws') . ': ' . $message . "\n");
    exit($code);
}

function cli_become_site(): void
{
    $dir = aiws_config()['state_dir'];
    // The folder itself, not where a link points: www-data must not be able to pick whose identity root takes.
    clearstatcache();
    if (is_link($dir)) cli_fail("the site's state folder $dir is a symbolic link; it must be a real folder");
    $st = @lstat($dir);
    if ($st === false || ($st['mode'] & 0170000) !== 0040000) cli_fail("the site's state folder $dir does not exist; run the installer first");
    $uid = $st['uid'];
    if (posix_geteuid() !== 0) {
        if (posix_geteuid() !== $uid) cli_fail('run this as root');
        return;
    }
    if ($uid === 0) cli_fail("the site's state folder $dir belongs to root; it should belong to the web server's user");
    $pw = posix_getpwuid($uid);
    if (!is_array($pw)) cli_fail("the owner of $dir is not a known user");
    $gid = (int) $pw['gid'];                                // that user's own group, never the folder's (which could be root's)
    if ($gid === 0) cli_fail("the owner of $dir has root's group");
    // Supplementary groups first (root's own would stay otherwise), then the group, then the user.
    if (!posix_initgroups($pw['name'], $gid) || !posix_setgid($gid) || !posix_setuid($uid)) cli_fail('could not take the identity of the state folder\'s owner');
    if (posix_getuid() !== $uid || posix_geteuid() !== $uid || posix_getgid() !== $gid || posix_getegid() !== $gid || in_array(0, posix_getgroups(), true)) {
        cli_fail('could not drop root completely');
    }
}

/** Reads one line without echo when it is a terminal; from stdin as it is otherwise. */
function cli_secret(string $prompt): string
{
    $tty = function_exists('posix_isatty') && posix_isatty(STDIN);
    if ($tty) {
        fwrite(STDERR, $prompt);
        $p = proc_open(['stty', '-echo'], [0 => STDIN], $pipes);
        if (is_resource($p)) proc_close($p);
    }
    $line = fgets(STDIN);
    if ($tty) {
        $p = proc_open(['stty', 'echo'], [0 => STDIN], $pipes);
        if (is_resource($p)) proc_close($p);
        fwrite(STDERR, "\n");
    }
    return $line === false ? '' : rtrim($line, "\r\n");
}
