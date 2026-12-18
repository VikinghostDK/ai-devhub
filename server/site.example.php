<?php
// /etc/aiws/site.php: root:www-data 0640, never in the repository. server/install.sh writes it on the first
// install from its options (site_url from --host, trusted_proxy from --behind-proxy); later runs change those
// two only when the options change, and never anything else.
return [
    'auth'          => 'password',   // one owner account, made on the first-run setup page; or 'oidc'
    'site_url'      => '',           // https://<host>, from install.sh --host
    'trusted_proxy' => '',           // the reverse proxy's address, from install.sh --behind-proxy; '' for none
    // Single sign-on ('auth' => 'oidc'): your OpenID Connect provider and this site's client there, with
    // the redirect URI <site_url>/auth/callback.
    'issuer'        => '',
    'client_id'     => '',
    'client_secret' => '',
    'scope'         => 'openid',
];
