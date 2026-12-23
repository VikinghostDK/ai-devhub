<?php
declare(strict_types=1);

suite('request helpers');

test('X-Forwarded-For and -Proto are ignored from anyone but the proxy', function () {
    $s = ['REMOTE_ADDR' => '10.20.30.50', 'HTTP_X_FORWARDED_FOR' => '1.2.3.4', 'HTTP_X_FORWARDED_PROTO' => 'https'];
    eq('10.20.30.50', aiws_client_ip($s, '10.20.30.251'));
    eq(false, aiws_request_is_https($s, '10.20.30.251'));
});

test('X-Forwarded-For and -Proto are trusted from the proxy, rightmost address only', function () {
    $s = ['REMOTE_ADDR' => '10.20.30.251', 'HTTP_X_FORWARDED_FOR' => '6.6.6.6, 1.2.3.4', 'HTTP_X_FORWARDED_PROTO' => 'https'];
    eq('1.2.3.4', aiws_client_ip($s, '10.20.30.251'));
    eq(true, aiws_request_is_https($s, '10.20.30.251'));
    eq('10.20.30.251', aiws_client_ip(['REMOTE_ADDR' => '10.20.30.251', 'HTTP_X_FORWARDED_FOR' => 'not-an-ip'], '10.20.30.251'));
});

test('the proxy is recognised however its IPv6 address is written', function () {
    $s = ['REMOTE_ADDR' => '2001:db8::1', 'HTTP_X_FORWARDED_FOR' => '198.51.100.7', 'HTTP_X_FORWARDED_PROTO' => 'https'];
    eq('198.51.100.7', aiws_client_ip($s, '2001:db8:0:0:0:0:0:1'));
    eq(true, aiws_request_is_https($s, '2001:DB8::0:1'));
    eq('198.51.100.7', aiws_client_ip(['REMOTE_ADDR' => '::ffff:10.20.30.251', 'HTTP_X_FORWARDED_FOR' => '198.51.100.7'], '10.20.30.251'), 'IPv4-mapped');
    eq('2001:db8::2', aiws_client_ip(['REMOTE_ADDR' => '2001:db8::2', 'HTTP_X_FORWARDED_FOR' => '198.51.100.7'], '2001:db8::1'), 'another address: no header');
    eq(false, aiws_from_proxy(['REMOTE_ADDR' => ''], '::'), 'an empty peer is nobody');
});

test('with nginx real_ip: the visitor taken once, the proxy known by the connection, headers from others ignored', function () {
    // real_ip took the visitor from the proxy's header: REMOTE_ADDR is the visitor, AIWS_PEER_ADDR the proxy.
    $s = ['REMOTE_ADDR' => '198.51.100.7', 'AIWS_PEER_ADDR' => '10.20.30.251', 'HTTP_X_FORWARDED_FOR' => '203.0.113.1, 198.51.100.7', 'HTTP_X_FORWARDED_PROTO' => 'https'];
    eq('198.51.100.7', aiws_client_ip($s, '10.20.30.251'), 'not applied a second time');
    eq(true, aiws_request_is_https($s, '10.20.30.251'), 'the proxy says https');
    // From anyone else the connection's own address counts, never what nginx or a header made of it.
    $s = ['REMOTE_ADDR' => '198.51.100.7', 'AIWS_PEER_ADDR' => '203.0.113.5', 'HTTP_X_FORWARDED_FOR' => '198.51.100.7', 'HTTP_X_FORWARDED_PROTO' => 'https'];
    eq('203.0.113.5', aiws_client_ip($s, '10.20.30.251'));
    eq(false, aiws_request_is_https($s, '10.20.30.251'));
    // real_ip found nothing to take: REMOTE_ADDR is still the proxy, the header decides as before.
    $s = ['REMOTE_ADDR' => '10.20.30.251', 'AIWS_PEER_ADDR' => '10.20.30.251', 'HTTP_X_FORWARDED_FOR' => 'junk'];
    eq('10.20.30.251', aiws_client_ip($s, '10.20.30.251'));
    // A peer value that is not an address is not used.
    eq('10.20.30.50', aiws_client_ip(['REMOTE_ADDR' => '10.20.30.50', 'AIWS_PEER_ADDR' => 'x', 'HTTP_X_FORWARDED_FOR' => '1.2.3.4'], '10.20.30.251'));
});

test('icon names follow the root helper: 1 to 16 letters a-z', function () {
    foreach (['users', 'a', 'abcdefghijklmnop'] as $ok) ok(preg_match(AIWS_TAB_ICON, $ok) === 1, $ok);
    foreach (['users2', 'my-icon', 'abcdefghijklmnopq', 'Users', '', "users\n"] as $bad) ok(preg_match(AIWS_TAB_ICON, $bad) !== 1, json_encode($bad));
});

test('the throttle counts an IPv6 /64 as one visitor, IPv4 per address', function () {
    eq('2001:db8:1:2::/64', aiws_throttle_net('2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
    eq('2001:db8:1:2::/64', aiws_throttle_net('2001:0db8:0001:0002::1'));
    eq('2001:db8:1:3::/64', aiws_throttle_net('2001:db8:1:3::1'));
    eq('198.51.100.7', aiws_throttle_net('198.51.100.7'));
    eq('198.51.100.7', aiws_throttle_net('::ffff:198.51.100.7'));
});

test('the reserved tab ids are the root helper\'s, word for word', function () {
    $tabd = (string) file_get_contents(dirname(__DIR__, 3) . '/server/bin/aiws-tabd');
    ok(preg_match('/%RESERVED\s*=\s*map\s*\{[^}]*\}\s*qw\(([^)]*)\)/', $tabd, $m) === 1, 'the helper has its list');
    $theirs = preg_split('/\s+/', trim($m[1]));
    $ours = AIWS_TAB_RESERVED;
    sort($theirs); sort($ours);
    eq($theirs, $ours);
});

test('return paths: only /chat with a plain query survives', function () {
    $cases = [
        '/chat' => '/chat',
        '/chat?c=work&id=abc_D-1' => '/chat?c=work&id=abc_D-1',
        '//evil.example' => '/chat',
        '/\\evil.example' => '/chat',
        'https://evil.example/chat' => '/chat',
        '/chat@evil.example' => '/chat',
        '/chat?next=//evil' => '/chat',
        "/chat\r\nSet-Cookie: x=1" => '/chat',
        '/%2F%2Fevil.example' => '/chat',
        '/login' => '/chat',
        '' => '/chat',
    ];
    foreach ($cases as $in => $want) eq($want, aiws_safe_return((string) $in), "return for " . json_encode($in));
    eq('/chat', aiws_safe_return(['/chat']));
    eq('/chat', aiws_safe_return(null));
});

test('same-origin check: Origin must match the site, Sec-Fetch-Site must be same-origin', function () {
    $site = 'https://ai.example.com';
    eq(true, aiws_same_origin([], $site));
    eq(true, aiws_same_origin(['HTTP_ORIGIN' => 'https://ai.example.com', 'HTTP_SEC_FETCH_SITE' => 'same-origin'], $site));
    eq(false, aiws_same_origin(['HTTP_ORIGIN' => 'https://evil.example'], $site));
    eq(false, aiws_same_origin(['HTTP_ORIGIN' => 'null'], $site));
    eq(false, aiws_same_origin(['HTTP_SEC_FETCH_SITE' => 'cross-site'], $site));
    eq(false, aiws_same_origin(['HTTP_SEC_FETCH_SITE' => 'same-site'], $site));
});

suite('route allowlist');

test('every contract route is allowed with its method, and nothing else', function () {
    $ok = [
        ['GET', 'state', 'json', '/state'],
        ['POST', 'state/refresh', 'json', '/state/refresh'],
        ['PUT', 'mcp/blender', 'json', '/mcp/blender'],
        ['DELETE', 'mcp/github', 'json', '/mcp/github'],
        ['GET', 'conversations', 'json', '/conversations'],
        ['POST', 'conversations', 'json', '/conversations'],
        ['GET', 'conversations/c_1', 'json', '/conversations/c_1'],
        ['PATCH', 'conversations/c_1', 'json', '/conversations/c_1'],
        ['DELETE', 'conversations/c_1', 'json', '/conversations/c_1'],
        ['POST', 'conversations/c_1/messages', 'json', '/conversations/c_1/messages'],
        ['POST', 'conversations/c_1/stop', 'json', '/conversations/c_1/stop'],
        ['POST', 'conversations/c_1/files', 'upload', '/conversations/c_1/files'],
        ['GET', 'files/f-9', 'download', '/files/f-9'],
        ['POST', 'approvals/a1', 'json', '/approvals/a1'],
        ['POST', 'preview', 'preview-start', '/preview'],
        ['DELETE', 'preview/' . str_repeat('A', 43), 'preview-end', '/preview/' . str_repeat('A', 43)],
    ];
    foreach ($ok as [$m, $p, $kind, $runner]) {
        $r = aiws_route($m, $p);
        eq($kind, $r['kind'] ?? null, "$m $p");
        eq($runner, $r['path'], "$m $p");
    }
    $refused = [
        ['GET', 'conversations/c_1/events', 404],
        ['GET', '__log', 404],
        ['GET', 'fs/preview', 404],
        ['POST', 'fs/preview', 404],
        ['DELETE', 'preview/short', 404],
        ['GET', 'conversations/../state', 404],
        ['GET', 'conversations/c%2F1', 404],
        ['GET', 'conversations/' . str_repeat('a', 65), 404],
        ['GET', 'mcp/.hidden', 404],
        ['PUT', 'state', 405],
        ['GET', 'conversations/c_1/messages', 405],
        ['TRACE', 'state', 405],
        ['GET', 'state/', 404],
        ['GET', '', 404],
    ];
    foreach ($refused as [$m, $p, $status]) eq($status, aiws_route($m, $p)['error'] ?? null, "$m $p");
});

test('only q and archived reach the runner, re-encoded', function () {
    eq('q=a+b&archived=1', aiws_route_query('/conversations', ['q' => 'a b', 'archived' => '1', 'x' => 'y']));
    eq('', aiws_route_query('/conversations', ['archived' => '7', 'q' => ['array']]));
    eq('', aiws_route_query('/state', ['q' => 'a']));
    eq('q=' . str_repeat('z', 200), aiws_route_query('/conversations', ['q' => str_repeat('z', 500)]));
});

test('tabs come from the registry; bad, reserved and doubled entries are left out', function () {
    $t = aiws_tabs_parse(json_encode(['version' => 1, 'tabs' => [
        ['id' => 'work', 'title' => 'Work', 'icon' => 'briefcase', 'n' => 1, 'order' => 2],
        ['id' => 'personal', 'title' => 'Personal', 'icon' => 'user', 'n' => 2, 'order' => 0],
        ['id' => '../etc', 'title' => 'Bad', 'n' => 3, 'order' => 1], ['id' => 'Work', 'title' => 'Upper', 'n' => 4, 'order' => 1],
        ['id' => 'w', 'title' => 'Short', 'n' => 5, 'order' => 1], ['id' => 'account', 'title' => 'Reserved', 'n' => 6, 'order' => 1],
        ['id' => 'work', 'title' => 'Again', 'n' => 7, 'order' => 1], ['id' => 'lab', 'title' => "Bad\ntitle", 'n' => 8, 'order' => 1],
        ['id' => 'ops', 'title' => str_repeat('x', 25), 'n' => 9, 'order' => 1], ['id' => 'tools', 'title' => 'Tools', 'icon' => '../x', 'n' => 10, 'order' => 1],
    ]]));
    eq(['personal', 'tools', 'work'], array_keys($t), 'in order, only valid ones');
    eq('folder', $t['tools']['icon'], 'a bad icon becomes the default');
    eq([], aiws_tabs_parse(null));
    eq([], aiws_tabs_parse('not json'));
    eq(12, count(aiws_tabs_parse(json_encode(['tabs' => array_map(fn($i) => ['id' => "tab$i", 'title' => "T$i", 'n' => $i, 'order' => $i], range(1, 20))]))), 'at most 12');
});

suite('file routes');

test('file paths: relative, no dot parts, no control characters, valid UTF-8', function () {
    foreach (['', 'projects', 'projects/a b/c.txt', 'conversations/c_1/ø.md', 'projects/a%2Fb', 'projects/..a/b..'] as $ok) eq(true, aiws_fs_path_ok($ok), var_export($ok, true));
    foreach (['..', 'projects/..', 'projects/../../etc', '/etc/passwd', 'projects//a', 'projects/./a', 'projects/a/', "projects/a\0b", "projects/a\nb",
              'projects\\..\\x', "projects/\xff", ['x'], null, str_repeat('a/', 3000)] as $bad) eq(false, aiws_fs_path_ok($bad), var_export($bad, true));
    eq(false, aiws_fs_path_ok('', false));
});

test('file routes are allowed with their methods and parameters only', function () {
    eq('accel', aiws_route('GET', 'fs/file')['kind']);
    eq('accel', aiws_route('GET', 'fs/zip')['kind']);
    eq('json', aiws_route('PUT', 'fs/text')['kind']);
    eq('json', aiws_route('DELETE', 'fs/trash')['kind']);
    eq(404, aiws_route('POST', 'fs/upload')['error'], 'uploads never go through PHP');
    eq(405, aiws_route('DELETE', 'fs/file')['error']);
    eq('path=projects%2Fa+b&download=1', aiws_route_query('/fs/file', ['path' => 'projects/a b', 'download' => '1', 'x' => 'y']));
    eq('q=x&path=projects', aiws_route_query('/fs/search', ['q' => 'x', 'path' => 'projects']));
    foreach ([['path' => '../etc'], ['path' => "a\0"], ['path' => ['a']], ['download' => 'yes']] as $bad) {
        throws(fn() => aiws_route_query('/fs/file', $bad), AiwsHttpError::class);
    }
});

test('project memory: GET and PUT under one encoded project name, nothing else', function () {
    foreach (['GET', 'PUT'] as $m) eq(['kind' => 'json', 'path' => '/projects/My%20site/memory', 'query' => []], aiws_route($m, 'projects/My%20site/memory'), $m);
    foreach (['POST', 'PATCH', 'DELETE'] as $m) eq(405, aiws_route($m, 'projects/site/memory')['error'] ?? null, $m);
    // A project that is itself called "memory" is still a project.
    eq('/projects/memory', aiws_route('PATCH', 'projects/memory')['path']);
    eq('/projects/memory/memory', aiws_route('GET', 'projects/memory/memory')['path']);
    foreach (['projects/../memory', 'projects/%2e%2e/memory', 'projects/a%2Fb/memory', 'projects/a%252Fb/memory', 'projects/a%00/memory',
              'projects//memory', 'projects/a/memory/', 'projects/a/memory/x', 'projects/a/other'] as $bad) eq(404, aiws_route('GET', $bad)['error'] ?? null, $bad);
});

test('project routes: a long Unicode name fits when encoded, up to one folder name of 255 bytes', function () {
    foreach ([str_repeat('ø', 64), str_repeat('語', 64), str_repeat('😀', 32), str_repeat('語', 64) . ' (2)', str_repeat('語', 85)] as $name) {
        $path = 'projects/' . rawurlencode($name);
        foreach (['GET', 'PUT'] as $m) eq(['kind' => 'json', 'path' => "/$path/memory", 'query' => []], aiws_route($m, "$path/memory"), "$m $name");
        foreach (['PATCH', 'DELETE'] as $m) eq("/$path", aiws_route($m, $path)['path'] ?? null, "$m $name");
        eq('', aiws_route_query("/$path/memory", ['x' => '1']), $name);
    }
    $long = rawurlencode(str_repeat('語', 60));
    foreach ([rawurlencode(str_repeat('語', 86)), str_repeat('a', 256), "$long%2Fb", "$long%252Fb", "$long%00", "$long%E8", "$long/b"] as $bad) {
        eq(404, aiws_route('GET', "projects/$bad/memory")['error'] ?? null, $bad);
        eq(404, aiws_route('PATCH', "projects/$bad")['error'] ?? null, $bad);
    }
});

test('git and GitHub: the contract\'s routes and nothing else', function () {
    $p = 'projects/My%20site/git';
    eq(['kind' => 'json', 'path' => "/$p", 'query' => []], aiws_route('GET', $p));
    eq(['kind' => 'json', 'path' => "/$p/diff", 'query' => ['path']], aiws_route('GET', "$p/diff"));
    foreach (['branch', 'commit', 'push', 'pull', 'pull-request'] as $a) {
        eq(['kind' => 'json', 'path' => "/$p/$a", 'query' => []], aiws_route('POST', "$p/$a"), $a);
        eq(405, aiws_route('GET', "$p/$a")['error'] ?? null, $a);
    }
    foreach (['GET', 'PUT', 'DELETE'] as $m) eq('/github', aiws_route($m, 'github')['path'] ?? null, $m);
    eq('/github/clone', aiws_route('POST', 'github/clone')['path']);
    eq('/github/jobs/a-1', aiws_route('GET', 'github/jobs/a-1')['path']);
    foreach ([['POST', $p], ['POST', "$p/diff"], ['POST', 'github'], ['GET', 'github/clone'], ['DELETE', 'github/jobs/a']] as [$m, $r]) eq(405, aiws_route($m, $r)['error'] ?? null, "$m $r");
    foreach (["$p/", "$p/reset", "$p/push/x", "$p/pushx", 'projects/../git', 'projects/%2e%2e/git', 'projects/a%2Fb/git/diff', 'projects/a%252Fb/git/push', 'projects/a%00/git',
              'github/', 'github/token', 'github/jobs', 'github/jobs/a%2Fb', 'github/jobs/' . str_repeat('a', 65)] as $bad) {
        foreach (['GET', 'POST'] as $m) ok(in_array(aiws_route($m, $bad)['error'] ?? null, [404, 405], true), "$m $bad");
    }
    // Projects called "git" and "github" are still projects.
    eq('/projects/git/git', aiws_route('GET', 'projects/git/git')['path']);
    eq('/projects/git', aiws_route('PATCH', 'projects/git')['path']);
    eq('path=src%2Fa+b.txt', aiws_route_query("/$p/diff", ['path' => 'src/a b.txt', 'x' => '1']));
    foreach (['../x', '/etc/passwd', "a\0b", 'a//b', ['a']] as $bad) throws(fn() => aiws_route_query("/$p/diff", ['path' => $bad]), AiwsHttpError::class);
    foreach (['branch', 'push'] as $a) eq('', aiws_route_query("/$p/$a", ['path' => 'a', 'force' => '1']), $a);
});

test('review changes: list, one file by relative path, undo; nothing else', function () {
    $base = 'conversations/c_1/changes';
    eq(['kind' => 'json', 'path' => "/$base", 'query' => []], aiws_route('GET', $base));
    eq(['kind' => 'json', 'path' => "/$base/m-1", 'query' => ['path']], aiws_route('GET', "$base/m-1"));
    eq(['kind' => 'json', 'path' => "/$base/m-1/undo", 'query' => []], aiws_route('POST', "$base/m-1/undo"));
    foreach ([['POST', $base], ['DELETE', $base], ['POST', "$base/m-1"], ['GET', "$base/m-1/undo"]] as [$m, $p]) eq(405, aiws_route($m, $p)['error'] ?? null, "$m $p");
    foreach (["$base/", "$base/a%2Fb", "$base/../x", "$base/m-1/other", "$base/m-1/undo/x", "$base/" . str_repeat('a', 65)] as $p) eq(404, aiws_route('GET', $p)['error'] ?? null, $p);
    eq('path=src%2Fa+b.txt', aiws_route_query("/$base/m-1", ['path' => 'src/a b.txt', 'x' => '1']));
    eq('', aiws_route_query("/$base/m-1/undo", ['path' => 'a']), 'undo takes its path from the body only');
    foreach (['../x', '/etc/passwd', "a\0b", 'a//b', ['a']] as $bad) throws(fn() => aiws_route_query("/$base/m-1", ['path' => $bad]), AiwsHttpError::class);
});

test('a skill file for review: the skill name and one relative path, nothing else', function () {
    eq('json', aiws_route('GET', 'skills/notes/file')['kind']);
    eq(405, aiws_route('PUT', 'skills/notes/file')['error']);
    eq('path=scripts%2Frun.sh', aiws_route_query('/skills/notes/file', ['path' => 'scripts/run.sh', 'x' => '1']));
    foreach (['../x', '/etc/passwd', "a\0b", 'a//b'] as $bad) throws(fn() => aiws_route_query('/skills/notes/file', ['path' => $bad]), AiwsHttpError::class);
});

test('skills import: replace is a comma-separated list of skill names, nothing else', function () {
    eq('replace=notes%2Cbuild-tools', aiws_route_query('/skills/import', ['replace' => 'notes,build-tools', 'x' => '1']));
    foreach (['', 'Notes', 'a,,b', '../x', 'a b', "a\nb", str_repeat('a,', 60) . 'a', ['a']] as $bad) {
        throws(fn() => aiws_route_query('/skills/import', ['replace' => $bad]), AiwsHttpError::class);
    }
});

test('upload names: one layer of URI encoding, relative, no dot parts', function () {
    foreach (['a.txt', rawurlencode('dir/sub/ø.txt'), rawurlencode('50% off.txt')] as $ok) eq(true, aiws_upload_name_ok($ok), $ok);
    foreach (['', rawurlencode('../x'), rawurlencode('/abs'), rawurlencode("a\0b"), 'a%252Fb', rawurlencode('a//b'), 'a b', rawurlencode("x\ny")] as $bad) eq(false, aiws_upload_name_ok($bad), $bad);
});

test('server routes: names as the contract has them, nothing else', function () {
    eq('json', aiws_route('GET', 'servers')['kind']);
    eq('json', aiws_route('POST', 'servers/web-1/check')['kind']);
    eq('json', aiws_route('DELETE', 'servers/web-1')['kind']);
    foreach (['servers/Web', 'servers/a.b', 'servers/a;b', 'servers/' . str_repeat('a', 33), 'servers/web/key', 'servers/web-1/check/x'] as $bad) eq(404, aiws_route('GET', $bad)['error'] ?? aiws_route('POST', $bad)['error'] ?? null, $bad);
    eq(405, aiws_route('GET', 'servers/web-1/check')['error']);
});
