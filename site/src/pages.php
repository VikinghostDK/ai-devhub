<?php
declare(strict_types=1);

/**
 * HTML pages: the landing page (also used for sign-in results and problems) and the workspace.
 * No inline script or style anywhere: the CSP allows only files from this site, and Trusted Types
 * forbid HTML strings in the browser, so all markup that is not built here is built as DOM nodes.
 * Looks and texts come from the chosen design.
 */

function aiws_asset(string $path): string
{
    $file = dirname(__DIR__) . '/public' . $path;
    return $path . (is_file($file) ? '?v=' . substr(md5((string) filemtime($file)), 0, 8) : '');
}

/** One version for all browser modules, so a release never mixes old and new files. */
function aiws_modules_version(): string
{
    $mtimes = '';
    foreach (['/js', '/app/js'] as $dir) {
        foreach (glob(dirname(__DIR__) . '/public' . $dir . '/*.js') ?: [] as $f) $mtimes .= basename($f) . filemtime($f) . ';';
    }
    return substr(md5($mtimes), 0, 8);
}

/**
 * $attrs: attributes for <body>, already safe names; values are escaped here.
 * $referrer: the page's referrer policy. The access pages use same-origin: under no-referrer a browser
 * sends "Origin: null" with a form POST, and the site's Origin check would refuse every real sign-in.
 */
function aiws_page(int $status, string $title, string $body, array $scripts = [], array $styles = [], array $attrs = [], string $referrer = 'no-referrer'): never
{
    http_response_code($status);
    aiws_security_headers();
    if ($referrer !== 'no-referrer') header('Referrer-Policy: ' . $referrer);
    header('Content-Type: text/html; charset=utf-8');
    $tags = '';
    foreach ($styles as $s) $tags .= '<link rel="stylesheet" href="' . aiws_e(aiws_asset($s)) . '">';
    // Our modules carry one version for all of them: they import each other with the same query.
    foreach ($scripts as $s) $tags .= '<script type="module" src="' . aiws_e(str_starts_with($s, '/app/js/') ? $s . '?v=' . aiws_modules_version() : aiws_asset($s)) . '"></script>';
    $bodyAttrs = '';
    foreach ($attrs as $k => $v) $bodyAttrs .= ' ' . $k . '="' . aiws_e((string) $v) . '"';
    echo '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<meta name="color-scheme" content="dark">'
        . '<meta http-equiv="x-dns-prefetch-control" content="off">'
        . '<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="' . aiws_e($referrer) . '">'
        . '<title>' . aiws_e($title) . '</title>'
        . $tags . '</head><body' . $bodyAttrs . '>' . $body . '</body></html>';
    exit;
}

/** The router supplies the installation mode, CSRF token and retry interval in seconds.
 * When the second factor requirement is unknown, allow a code on the first attempt.
 * $return: where a password sign-in goes afterwards (already made safe by the caller).
 */
function aiws_page_landing(string $state = '', string $heading = 'Sign in', string $detail = '', int $status = 200,
    string $auth = 'password', string $csrf = '', ?bool $totp = null, int $retryAfter = 0, string $return = '/chat'): never
{
    if ($auth === 'oidc') {
        $detail = match ($state) {
            'no-access' => 'This account does not have access. Try another account.',
            'two-factor' => 'Enable two-factor sign-in on your account and try again.',
            'error' => 'Sign-in failed. Please try again.',
            default => $detail,
        };
        $controls = '<a class="action" href="/login" id="signin"><span>Continue with single sign-on</span>' . aiws_arrow() . '</a>'
            . '<div class="action" id="pending" hidden role="status">Signing in…</div>';
    } else {
        if ($retryAfter > 0) {
            $detail = 'Too many attempts. Try again in ' . $retryAfter . ($retryAfter === 1 ? ' second.' : ' seconds.');
        } elseif ($status >= 400 || $state === 'error') {
            $detail = 'Sign-in failed. Check your details and try again.';
        }
        $controls = '<form method="post" action="' . aiws_e('/login' . ($return !== '/chat' ? '?return=' . rawurlencode($return) : '')) . '">'
            . '<input type="hidden" name="csrf" value="' . aiws_e($csrf) . '">'
            . '<label>User name<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>'
            . '<label>Password<input type="password" name="password" autocomplete="current-password" required></label>'
            . ($totp === false ? '' : '<label>Authenticator or recovery code'
                . '<small>Enter the 6-digit code from your app or a recovery code.' . ($totp ? '' : ' Leave blank if two-factor sign-in is off.') . '</small>'
                . '<input name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false"' . ($totp ? ' required' : '') . '></label>')
            . '<button class="action" type="submit">Sign in' . aiws_arrow() . '</button></form>';
    }
    if ($state === 'signed-out') $heading = 'You’re signed out';
    aiws_access_page($status, $heading, $detail, $controls, $auth);
}

/** Password installations only. The setup route validates the token again on POST. */
function aiws_page_setup(string $token, string $csrf, string $error = '', int $status = 200): never
{
    $controls = '<form action="/setup" method="post">'
        . '<input type="hidden" name="token" value="' . aiws_e($token) . '">'
        . '<input type="hidden" name="csrf" value="' . aiws_e($csrf) . '">'
        . '<label>User name<small>Use 3 to 32 lowercase letters (a–z), digits, dots, underscores or hyphens.</small>'
        . '<input name="username" pattern="[a-z0-9._\-]{3,32}" minlength="3" maxlength="32" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>'
        . '<label>Password<small>Use at least 12 characters.</small>'
        . '<input type="password" name="password" minlength="12" autocomplete="new-password" required></label>'
        . '<label>Repeat password<input type="password" name="password2" minlength="12" autocomplete="new-password" required></label>'
        . '<button class="action" type="submit">Create account' . aiws_arrow() . '</button></form>';
    aiws_access_page($status, 'Create your owner account', $error, $controls, 'setup');
}

function aiws_arrow(): string
{
    return '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>';
}

function aiws_access_page(int $status, string $heading, string $detail, string $controls, string $mode): never
{
    $body = <<<'HTML'
<main>
  <header>
    <div class="identity">
      <svg class="lock" aria-hidden="true" width="17" height="19" viewBox="0 0 18 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
        <rect x="2" y="8" width="14" height="10.5" rx="2.5"/>
        <path d="M5 8V5.5a4 4 0 1 1 8 0V8M9 12v2.5"/>
      </svg>
      Private AI workspace
      <svg class="models" aria-hidden="true" width="71" height="19" viewBox="0 0 71 19" fill="currentColor">
        <defs>
          <pattern id="stripes" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 0h2v4H0z"/></pattern>
        </defs>
        <g fill="url(#stripes)">
          <circle cx="9" cy="9.5" r="9" transform="rotate(40 9 9.5)"/>
          <rect x="27" y="1" width="17" height="17" rx="3"/>
          <path d="M0 0 18 9 0 18Z" transform="translate(53 19) rotate(-90)"/>
        </g>
      </svg>
    </div>
    <h1 aria-label="AI DevHub">
      <svg aria-hidden="true" viewBox="0 0 902 150" fill="currentColor" fill-rule="evenodd">
        <path id="initials" fill="var(--orange)" d="M0 139 48 5H86L134 139H101L93 113H40L32 139ZM48 87H85L67 31ZM142 5H173V139H142Z"/>
        <path id="letters" d="M222 5H275C365 5 365 139 275 139H222ZM253 32V112H274C321 112 321 32 274 32ZM450 99H381C384 121 410 125 422 110L447 117C434 153 352 154 352 90C352 22 456 17 450 99ZM381 80H422C420 55 384 55 381 80ZM448 41H479L500 109L521 41H551L515 139H484ZM558 5H589V57H640V5H671V139H640V85H589V139H558ZM684 41H713V96C713 125 750 123 750 94V41H779V139H751V127C732 153 684 146 684 104ZM792 5H821V51C831 40 845 38 855 38C914 38 914 142 855 142Q831 142 820 128V139H792ZM843 63C813 63 813 117 843 117S873 63 843 63Z"/>
      </svg>
      <canvas hidden aria-hidden="true"></canvas>
    </h1>
    <div class="credit">by Johan L. Vikinghost</div>
  </header>
  <div class="seam" aria-hidden="true"><hr></div>
  <section aria-labelledby="heading">
    <h2 id="heading">@HEADING@</h2>
    <p id="detail" role="status">@DETAIL@</p>
    @CONTROLS@
  </section>
</main>
HTML;
    $body = strtr($body, ['@HEADING@' => aiws_e($heading), '@DETAIL@' => aiws_e($detail), '@CONTROLS@' => $controls]);
    aiws_page($status, $heading . ' — AI DevHub', $body, ['/app/js/landing.js'], ['/app/css/landing.css'], ['data-auth' => $mode], 'same-origin');
}

function aiws_page_problem(int $status, string $title, string $text): never
{
    if (aiws_path() === '/auth/callback') {
        $state = ($_GET['error'] ?? '') === 'access_denied' ? 'no-access' : 'error';
        $why = is_string($_GET['error_description'] ?? null) ? strtolower($_GET['error_description']) : '';
        if ($state === 'no-access' && str_contains($why, 'two-factor') && !str_contains($why, 'permission')) {
            $state = 'two-factor';
        }
        aiws_page_landing($state, 'Sign in', '', $status, 'oidc');
    }
    if (aiws_path() === '/login' && in_array($status, [400, 401, 403], true)) {
        $title = 'Sign-in failed';
        $text = 'Check your details and try again.';
    }
    aiws_access_page($status, $title, $text, '<a class="action" href="/">Back to AI DevHub' . aiws_arrow() . '</a>', 'notice');
}

/** The workspace. $view: chat or files (the same page, opened on the files). */
function aiws_page_chat(string $view = 'chat'): never
{
    $body = <<<'HTML'
<section id="noTabs" hidden aria-labelledby="emptyTitle">
  <h1 id="emptyTitle">AI DevHub</h1>
  <p>Add a tab to start a conversation or work with files.</p>
  <div class="row"><button id="emptyAdd" class="primary" aria-haspopup="dialog">Add tab</button>
    <button id="emptyAccount" class="secondary" aria-haspopup="dialog">Account</button></div>
  <small>by Johan L. Vikinghost</small>
</section>
<div id="drawer">
<div class="dock">
<div class="stamp" aria-hidden="true">AI</div>
<nav id="rooms" aria-label="Workspace tabs"></nav>
<button id="manageTabs" aria-haspopup="dialog">Tabs</button>
<button id="account" aria-haspopup="dialog">Account</button></div><aside id="library" aria-label="Conversation library">
<div class="sidehead"><h2 class="cut" id="roomName"></h2>
<button id="close" class="icon mobile" title="Close library" aria-label="Close library"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5l14 14M19 5 5 19"/></svg></button></div>
<div id="switcher"><button id="chatsTab" aria-current="true">Conversations</button><button id="filesTab" aria-current="false">Files</button></div><div id="projects" hidden></div>
<button id="new"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v16M4 12h16"/></svg>New conversation</button><label class="search"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0"/></svg><input type="search" aria-label="Search conversations" placeholder="Search conversations"></label>
<div id="list"></div><section class="usage"><div class="planHeading"><button id="connections" aria-haspopup="dialog">AI connections</button><button id="manageModels" aria-haspopup="dialog">Models</button></div>
</section><section class="mcp">
<button id="skillsOpen" aria-haspopup="dialog"></button>
<button id="mcpOpen" aria-haspopup="dialog"></button>
<button id="updates" aria-haspopup="dialog" hidden></button>
</section>
<div class="product"><strong>AI DevHub</strong> <span>by Johan L. Vikinghost</span></div>
</aside></div>
<button id="veil" aria-label="Dismiss library" tabindex="-1" hidden></button><main id="chat"><header>
<button id="menu" class="icon mobile" title="Conversations and tabs" aria-label="Conversations and tabs"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M3 12h13M3 18h18"/></svg></button><div class="context"><h1 class="cut"></h1><button id="location" aria-label="Open project files"></button></div>
<div class="space"></div><span class="headstatus"></span><button id="servers" aria-haspopup="dialog" aria-label="Servers"></button><button id="bypass" role="switch" aria-label="Bypass" aria-checked="false">Bypass<i></i></button></header>
<div id="scroll" tabindex="0" aria-label="Conversation">
<div id="thread"></div></div><footer>
<div id="routes"></div>
<section id="waiting" aria-label="Messages that wait" hidden><ul></ul></section>
<p id="waitingSays" class="visuallyHidden" role="status"></p>
<div class="composer">
<div id="skillMenu" hidden></div>
<div id="extras" role="status"></div><textarea rows="1" aria-label="Message" placeholder="Message the group…"></textarea>
<div class="bar"><input type="file" id="file" multiple hidden>
<button class="icon" id="slash" aria-label="Use a skill" aria-expanded="false" aria-controls="skillMenu" title="Use a skill (/)"></button>
<button id="attach" class="icon " title="Attach files" aria-label="Attach files"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 13l6-6a2 2 0 0 1 3 3l-8 8a4 4 0 0 1-6-6l9-9a6 6 0 0 1 8 9L10 23"/></svg></button>
<button id="image" class="icon " title="Make an image" aria-label="Make an image"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M16 8h.1v.1H16z"/></svg></button>
<button id="pick" aria-haspopup="dialog"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 20a7 6 0 0 1 14 0m0-16q6 4 0 8m1 3q4 1 4 5"/></svg><span></span><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></button><label class="mode"><select aria-label="Conversation mode"><option value="solo">Solo</option><option value="round" selected>Round table</option><option value="compare" disabled>Compare · soon</option><option value="lead" disabled>Lead · soon</option></select><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></label>
<div class="space"></div>
<button id="stop" class="icon " title="Stop" aria-label="Stop"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6h12v12H6z"/></svg></button>
<button id="send" class="icon " title="Send message" aria-label="Send message"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20V4m-7 7 7-7 7 7"/></svg></button></div></div></footer></main><main id="storage" hidden>
<header>
<button id="projectMenu" class="icon mobile" aria-label="Projects and tabs"></button>
<div class="paneTitle"></div><div class="space"></div>
<button id="linked" class="plain" title="Project conversations"></button>
<button id="backChat" class="secondary" title="Back to conversation"></button>
</header>
<div id="fileSpace"><div id="explorer">
<div id="writing" role="status"></div>
<div id="browserPane">
<div class="trail"></div>
<div class="tools">
<label class="search"><input id="findFile" type="search" placeholder="Search files" aria-label="Search files by name"></label>
<button id="create" class="secondary"></button><button id="upload" class="primary"></button>
</div>
<div id="results"></div>
</div>
<div id="inspect" hidden></div>
</div></div>
<input hidden id="uploadFiles" type="file" multiple>
<input hidden id="uploadFolder" type="file" webkitdirectory multiple>
</main>
<dialog id="settings" aria-labelledby="settingsTitle"></dialog>
<dialog id="prompt" aria-labelledby="promptTitle"></dialog>
<div id="toast" role="status" hidden></div><dialog id="participants" aria-labelledby="pickTitle">
<button class="dismiss" aria-label="Close participants"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
<div class="pickbody"><h2 id="pickTitle">Participants &amp; models</h2>
<p id="hint"></p><div id="agentList"></div>
<div class="row pickFoot"><button id="versions" class="plain">Models &amp; updates</button><button class="done">Done</button></div></div>
<div id="modelList" hidden></div>
</dialog><dialog id="lightbox">
<button class="dismiss" aria-label="Close image"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
<div></div></dialog>
<noscript><p>This page needs JavaScript.</p></noscript>
HTML;
    aiws_page(200, 'AI DevHub', $body, ['/app/js/app.js'], ['/app/css/app.css'],
        ['data-view' => $view === 'files' ? 'files' : 'chat', 'data-v' => aiws_modules_version()]);
}

function aiws_page_files(): never
{
    aiws_page_chat('files');
}
