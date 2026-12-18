<?php
declare(strict_types=1);

/**
 * HTTP/1.0 over the category runner's unix socket. Bodies are copied in 64 KB pieces in both
 * directions, so an upload or a download never sits in PHP's memory.
 */

const AIWS_CHUNK = 65536;

/** Opens the socket and sends the request head. Throws AiwsHttpError 503 when the runner is not there. */
function aiws_runner_open(string $category, string $method, string $path, array $headers, int $length, int $timeout = 120)
{
    $socket = sprintf(aiws_config()['runner_socket'], $category);
    $sock = @stream_socket_client('unix://' . $socket, $errno, $errstr, 5);
    if ($sock === false) {
        throw new AiwsHttpError(503, 'runner_down', 'The ' . aiws_tab_title($category) . ' tab is not running right now.');
    }
    stream_set_timeout($sock, $timeout);
    $head = "$method $path HTTP/1.0\r\nHost: runner\r\nConnection: close\r\n";
    foreach ($headers as $name => $value) $head .= "$name: $value\r\n";
    if ($length > 0 || in_array($method, ['POST', 'PUT', 'PATCH'], true)) $head .= "Content-Length: $length\r\n";
    aiws_write_all($sock, $head . "\r\n");
    return $sock;
}

function aiws_write_all($sock, string $data): void
{
    while ($data !== '') {
        $n = @fwrite($sock, $data);
        if ($n === false || $n === 0) throw new AiwsHttpError(502, 'runner_error', 'The workspace closed the connection.');
        $data = substr($data, $n);
    }
}

/** Copies exactly $length bytes from $in to the socket. */
function aiws_copy_body($in, $sock, int $length): void
{
    $left = $length;
    while ($left > 0) {
        $piece = fread($in, min(AIWS_CHUNK, $left));
        if ($piece === false || $piece === '') throw new AiwsHttpError(400, 'short_body', 'The upload ended early.');
        aiws_write_all($sock, $piece);
        $left -= strlen($piece);
    }
}

/** ['status' => int, 'headers' => [lowercase name => value]] */
function aiws_runner_head($sock): array
{
    $line = fgets($sock, 8192);
    if ($line === false || !preg_match('#^HTTP/1\.[01] (\d{3})#', $line, $m)) {
        throw new AiwsHttpError(502, 'runner_error', 'The workspace gave no answer.');
    }
    $headers = [];
    while (($line = fgets($sock, 8192)) !== false) {
        $line = rtrim($line, "\r\n");
        if ($line === '') break;
        $p = strpos($line, ':');
        if ($p !== false) $headers[strtolower(trim(substr($line, 0, $p)))] = trim(substr($line, $p + 1));
    }
    return ['status' => (int) $m[1], 'headers' => $headers];
}

/** Yields the body in pieces, undoing chunked encoding if the runner used it. */
function aiws_runner_body($sock, array $headers): Generator
{
    if (strtolower($headers['transfer-encoding'] ?? '') === 'chunked') {
        while (($line = fgets($sock, 1024)) !== false) {
            $size = hexdec(trim(explode(';', $line)[0]));
            if ($size === 0) return;
            $left = $size;
            while ($left > 0 && !feof($sock)) {
                $piece = fread($sock, min(AIWS_CHUNK, $left));
                if ($piece === false || $piece === '') return;
                $left -= strlen($piece);
                yield $piece;
            }
            fgets($sock, 3);
        }
        return;
    }
    $left = isset($headers['content-length']) ? (int) $headers['content-length'] : PHP_INT_MAX;
    while ($left > 0 && !feof($sock)) {
        $piece = fread($sock, (int) min(AIWS_CHUNK, $left));
        if ($piece === false || $piece === '') return;
        $left -= strlen($piece);
        yield $piece;
    }
}

/** A JSON call: ['status', 'headers', 'body' (string)] */
function aiws_runner_call(string $category, string $method, string $path, ?string $json): array
{
    $headers = $json !== null ? ['Content-Type' => 'application/json'] : [];
    $sock = aiws_runner_open($category, $method, $path, $headers, $json === null ? 0 : strlen($json));
    if ($json !== null) aiws_write_all($sock, $json);
    $head = aiws_runner_head($sock);
    $body = '';
    foreach (aiws_runner_body($sock, $head['headers']) as $piece) {
        $body .= $piece;
        if (strlen($body) > 32 * 1048576) throw new AiwsHttpError(502, 'runner_error', 'The workspace answer was too large.');
    }
    fclose($sock);
    return $head + ['body' => $body];
}

/**
 * The same GET to several categories' runners at once, within $seconds in total. Returns
 * [category => body string, or null when the runner is down, slow, or answered anything but 200 JSON].
 */
function aiws_runner_get_all(array $categories, string $path, float $seconds): array
{
    $out = array_fill_keys($categories, null);
    $socks = [];
    $bufs = [];
    foreach ($categories as $c) {
        $s = @stream_socket_client('unix://' . sprintf(aiws_config()['runner_socket'], $c), $errno, $errstr, 0.5);
        if ($s === false) continue;
        stream_set_blocking($s, false);
        if (@fwrite($s, "GET $path HTTP/1.0\r\nHost: runner\r\nConnection: close\r\n\r\n") === false) { fclose($s); continue; }
        $socks[$c] = $s;
        $bufs[$c] = '';
    }
    $end = microtime(true) + $seconds;
    while ($socks && ($left = $end - microtime(true)) > 0) {
        $read = array_values($socks);
        $w = $e = null;
        if (@stream_select($read, $w, $e, (int) $left, (int) (($left - (int) $left) * 1e6)) < 1) break;
        foreach ($read as $s) {
            $c = array_search($s, $socks, true);
            $piece = fread($s, AIWS_CHUNK);
            if ($piece !== false && $piece !== '') {
                $bufs[$c] .= $piece;
                if (strlen($bufs[$c]) <= 4 * 1048576) continue;
            }
            fclose($s);
            unset($socks[$c]);
            $p = strpos($bufs[$c], "\r\n\r\n");
            if ($p === false || !preg_match('#^HTTP/1\.[01] 200#', $bufs[$c])) continue;
            $head = strtolower(substr($bufs[$c], 0, $p));
            if (!str_contains($head, 'application/json') || str_contains($head, 'transfer-encoding: chunked') || strlen($bufs[$c]) > 4 * 1048576) continue;
            $out[$c] = substr($bufs[$c], $p + 4);
        }
    }
    foreach ($socks as $s) fclose($s);
    return $out;
}

