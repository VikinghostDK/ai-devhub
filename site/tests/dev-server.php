<?php
declare(strict_types=1);

/**
 * The integration harness left running, for trying the site (the design in public/app/) in a browser:
 *   AIWS_TEST_PORT=18080 AIWS_TEST_OIDC_PORT=18081 php site/tests/dev-server.php
 *   ssh -L 18080:127.0.0.1:18080 -L 18081:127.0.0.1:18081 …   then open http://127.0.0.1:18080/
 * Mock provider and mock runners as in the tests. Ctrl+C stops it.
 */

$_SERVER['AIWS_SITE_CONFIG'] = '/nonexistent';
require __DIR__ . '/../src/bootstrap.php';
require __DIR__ . '/lib.php';
require __DIR__ . '/harness.php';
h();
echo 'site ' . h()['url'] . "\nprovider " . h()['issuer'] . "\nfolder " . h()['dir'] . "\n";
pcntl_async_signals(true);
foreach ([SIGINT, SIGTERM] as $sig) pcntl_signal($sig, function () { harness_stop(); exit(0); });
while (true) sleep(3600);
