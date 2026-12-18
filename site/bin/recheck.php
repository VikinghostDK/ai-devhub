<?php
declare(strict_types=1);

/**
 * Run every 30 s by aiws-recheck.service as www-data.
 *   recheck.php          asks the single sign-on service about every session that is due and ends the refused ones.
 *                        Exit 3 and the end counter on stdout: sessions ended that nginx has not been
 *                        reloaded for yet. The caller reloads nginx, then confirms with --ack.
 *   recheck.php --ack N  nginx was reloaded for everything up to N.
 */

if (PHP_SAPI !== 'cli') exit(1);
require dirname(__DIR__) . '/src/bootstrap.php';
if (($argv[1] ?? '') === '--ack') {
    aiws_recheck_ack((string) ($argv[2] ?? ''));
    exit(0);
}
$pending = aiws_recheck_all();
if ($pending === null) exit(0);
echo $pending, "\n";
exit(3);
