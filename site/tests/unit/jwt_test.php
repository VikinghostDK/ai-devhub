<?php
declare(strict_types=1);

suite('jwt');

function jwt_case(array $claimChanges = [], array $headerChanges = []): array
{
    $k = test_keypair();
    $now = time();
    $claims = array_merge(['iss' => 'https://idp.test', 'sub' => '7', 'aud' => 'aiws', 'iat' => $now, 'exp' => $now + 3600, 'nonce' => 'n-1'], $claimChanges);
    $claims = array_filter($claims, fn($v) => $v !== null);
    $header = array_merge(['alg' => 'RS256', 'typ' => 'JWT', 'kid' => 'k1'], $headerChanges);
    return [test_sign($header, $claims, $k['private']), ['keys' => [$k['jwk']]], ['issuer' => 'https://idp.test', 'audience' => 'aiws', 'nonce' => 'n-1']];
}

test('a good token verifies and returns the claims', function () {
    [$jwt, $jwks, $exp] = jwt_case();
    eq('7', aiws_jwt_verify($jwt, $jwks, $exp)['sub']);
});

test('the JWK to PEM conversion matches openssl', function () {
    $k = test_keypair();
    $pem = aiws_jwk_to_pem($k['jwk']);
    $details = openssl_pkey_get_details(openssl_pkey_get_public($pem));
    eq(aiws_b64url($details['rsa']['n']), $k['jwk']['n']);
});

$bad = [
    'wrong audience' => [['aud' => 'someone-else'], [], 'wrong audience'],
    'audience list without azp' => [['aud' => ['aiws', 'other']], [], 'wrong authorized party'],
    'wrong issuer' => [['iss' => 'https://evil.test'], [], 'wrong issuer'],
    'expired' => [['exp' => time() - 120, 'iat' => time() - 400], [], 'expired'],
    'issued in the future' => [['iat' => time() + 600], [], 'issued in the future'],
    'issued long ago' => [['iat' => time() - 3000], [], 'issued too long ago'],
    'wrong nonce' => [['nonce' => 'n-2'], [], 'nonce mismatch'],
    'missing nonce' => [['nonce' => null], [], 'nonce mismatch'],
    'missing subject' => [['sub' => null], [], 'missing subject'],
    'unknown kid' => [[], ['kid' => 'k9'], 'unknown key id'],
    'HS256 header' => [[], ['alg' => 'HS256'], 'unexpected algorithm'],
];
foreach ($bad as $name => [$claims, $header, $message]) {
    test("refuses: $name", function () use ($claims, $header, $message) {
        [$jwt, $jwks, $exp] = jwt_case($claims, $header);
        throws(fn() => aiws_jwt_verify($jwt, $jwks, $exp), AiwsTokenError::class, $message);
    });
}

test('refuses: alg none with an empty signature', function () {
    [$jwt, $jwks, $exp] = jwt_case();
    [, $p] = explode('.', $jwt);
    $none = aiws_b64url(json_encode(['alg' => 'none', 'kid' => 'k1'])) . '.' . $p . '.';
    throws(fn() => aiws_jwt_verify($none, $jwks, $exp), AiwsTokenError::class, 'unexpected algorithm');
});

test('refuses: alg none spelled RS256 but with no signature', function () {
    [$jwt, $jwks, $exp] = jwt_case();
    [$h, $p] = explode('.', $jwt);
    throws(fn() => aiws_jwt_verify("$h.$p.", $jwks, $exp), AiwsTokenError::class, 'missing signature');
});

test('refuses: a flipped bit in the signature', function () {
    [$jwt, $jwks, $exp] = jwt_case();
    [$h, $p, $s] = explode('.', $jwt);
    $sig = aiws_b64url_decode($s);
    $sig[10] = chr(ord($sig[10]) ^ 1);
    throws(fn() => aiws_jwt_verify("$h.$p." . aiws_b64url($sig), $jwks, $exp), AiwsTokenError::class, 'bad signature');
});

test('refuses: claims changed after signing', function () {
    [$jwt, $jwks, $exp] = jwt_case();
    [$h, $p, $s] = explode('.', $jwt);
    $claims = json_decode(aiws_b64url_decode($p), true);
    $claims['sub'] = '1';
    throws(fn() => aiws_jwt_verify("$h." . aiws_b64url(json_encode($claims)) . ".$s", $jwks, $exp), AiwsTokenError::class, 'bad signature');
});

test('refuses: signed by another key with the same kid', function () {
    $other = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
    openssl_pkey_export($other, $pem);
    $now = time();
    $jwt = test_sign(['alg' => 'RS256', 'kid' => 'k1'], ['iss' => 'https://idp.test', 'sub' => '7', 'aud' => 'aiws', 'iat' => $now, 'exp' => $now + 60, 'nonce' => 'n-1'], $pem);
    throws(fn() => aiws_jwt_verify($jwt, ['keys' => [test_keypair()['jwk']]], ['issuer' => 'https://idp.test', 'audience' => 'aiws', 'nonce' => 'n-1']), AiwsTokenError::class, 'bad signature');
});

test('refuses: a JWK that is not an RSA signing key', function () {
    eq(null, aiws_jwk_to_pem(['kty' => 'oct', 'k' => 'abc']));
    eq(null, aiws_jwk_to_pem(array_merge(test_keypair()['jwk'], ['use' => 'enc'])));
    eq(null, aiws_jwk_to_pem(array_merge(test_keypair()['jwk'], ['alg' => 'RS512'])));
    $small = openssl_pkey_get_details(openssl_pkey_new(['private_key_bits' => 1024, 'private_key_type' => OPENSSL_KEYTYPE_RSA]));
    eq(null, aiws_jwk_to_pem(['kty' => 'RSA', 'n' => aiws_b64url($small['rsa']['n']), 'e' => aiws_b64url($small['rsa']['e'])]));
});

test('refuses: malformed tokens', function () {
    [, $jwks, $exp] = jwt_case();
    foreach (['', 'a.b', 'a.b.c.d', '!!.??.**'] as $t) {
        throws(fn() => aiws_jwt_verify($t, $jwks, $exp), AiwsTokenError::class);
    }
});
