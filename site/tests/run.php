<?php
declare(strict_types=1);

/**
 * php site/tests/run.php [unit|integration|all] [filter]
 * Unit tests need only PHP. Integration tests start nginx, php-fpm, a mock OIDC provider and mock
 * runners from the same templates the installer uses; they run as root on the server.
 */

$what = $argv[1] ?? 'all';
$filter = $argv[2] ?? null;
$_SERVER['AIWS_SITE_CONFIG'] = '/nonexistent';

require __DIR__ . '/../src/bootstrap.php';
require __DIR__ . '/lib.php';

if ($what === 'unit' || $what === 'all') {
    foreach (glob(__DIR__ . '/unit/*_test.php') as $f) require $f;
}
if ($what === 'integration' || $what === 'all') {
    require __DIR__ . '/harness.php';
    foreach (glob(__DIR__ . '/integration/*_test.php') as $f) require $f;
}
$code = run_tests($filter);
if (function_exists('harness_stop')) harness_stop();
exit($code);
