// The registry's first list (no q), and the width and height of raster images in FileRef.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { makeRunner, removeHome } from './helpers.ts';
import type { TestRunner } from './helpers.ts';
import { registry } from './mcp-fakes.ts';
import type { Fake } from './mcp-fakes.ts';

const homes: string[] = [];
const fakes: Fake[] = [];
after(async () => { for (const f of fakes) await f.close(); for (const h of homes) removeHome(h); });
async function runner(cfg: Record<string, unknown> = {}): Promise<TestRunner> {
  const t = await makeRunner(cfg as any);
  homes.push(t.home);
  return t;
}

test('no q: the registry\'s latest servers, mapped and filtered like a search, cached for hours', async () => {
  const reg = await registry([
    { server: { name: 'io.github.a/notes', description: 'n', version: '1', packages: [{ registryType: 'npm', identifier: 'notes-mcp', version: '1', transport: { type: 'stdio' } }] } },
    { server: { name: 'com.example/docker', description: 'd', version: '1', packages: [{ registryType: 'oci', identifier: 'x/y', transport: { type: 'stdio' } }] } },
    { server: { name: 'com.example/remote', description: 'r', version: '2', remotes: [{ type: 'streamable-http', url: 'https://r.example.com/mcp' }] } },
  ]);
  fakes.push(reg);
  const t = await runner({ mcp: { testOrigins: [reg.origin], registryUrl: reg.origin } });
  try {
    for (const path of ['/mcp/registry', '/mcp/registry?q=', '/mcp/registry?q=%20%20']) {
      const r = await t.api('GET', path);
      assert.equal(r.status, 200, path);
      assert.deepEqual(r.body.servers.map((s: any) => s.name), ['io.github.a/notes', 'com.example/remote'], path);
    }
    assert.equal(reg.hits.length, 1, 'asked once, then served from memory');
    assert.ok(!reg.hits[0].includes('search='), 'no search term for the first list');
    assert.equal((await t.api('GET', '/mcp/registry?q=notes')).body.servers.length, 1, 'a search still asks the registry');
    assert.equal(reg.hits.length, 2);
    const mcp = t.runner.engine.mcp;
    const real = mcp.now;
    mcp.now = () => real() + 4 * 3600 * 1000; // hours later
    await t.api('GET', '/mcp/registry');
    assert.equal(reg.hits.length, 3, 'asked again once it is old');
  } finally { await t.close(); }
});

test('no q while the registry cannot be reached: an empty list and no error', async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  await new Promise<void>((r) => s.close(() => r())); // nothing listens there now
  const t = await runner({ mcp: { testOrigins: [origin], registryUrl: origin } });
  try {
    const r = await t.api('GET', '/mcp/registry');
    assert.deepEqual([r.status, r.body], [200, { servers: [] }]);
    assert.equal((await t.api('GET', '/mcp/registry?q=x')).status, 502, 'a search still says it failed');
  } finally { await t.close(); }
});

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function jpeg(w: number, h: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc2, 0); sof.writeUInt16BE(17, 2); sof[4] = 8; sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}
function gif(w: number, h: number): Buffer {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'latin1'); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8);
  return b;
}
function webpX(w: number, h: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(22, 4); b.write('WEBP', 8, 'latin1'); b.write('VP8X', 12, 'latin1'); b.writeUInt32LE(10, 16);
  b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3);
  return b;
}

test('FileRef carries width and height for raster images, read from their header; null otherwise', async () => {
  const t = await runner();
  try {
    const c = await t.conversation();
    const up = (name: string, body: Buffer) => t.api('POST', `/conversations/${c.id}/files`, body, { 'x-filename': name, 'content-type': 'application/octet-stream' });
    const cases: [string, Buffer, string, number | null, number | null][] = [
      ['a.png', png(640, 480), 'image/png', 640, 480],
      ['b.jpg', jpeg(1920, 1080), 'image/jpeg', 1920, 1080],
      ['c.gif', gif(320, 200), 'image/gif', 320, 200],
      ['d.webp', webpX(4000, 3000), 'image/webp', 4000, 3000],
      ['e.png', png(0, 0), 'image/png', null, null],
      ['f.txt', Buffer.from('hello'), 'application/octet-stream', null, null],
      ['g.svg', Buffer.from('<svg width="10" height="10"/>'), 'application/octet-stream', null, null],
    ];
    const ids: string[] = [];
    for (const [name, body, mime, w, h] of cases) {
      const r = await up(name, body);
      assert.deepEqual([r.body.mime, r.body.width, r.body.height], [mime, w, h], name);
      ids.push(r.body.id);
    }
    await t.post(c.id, 'look {{image}}', { files: ids });
    const snap = await t.idle(c.id);
    assert.deepEqual(snap.messages[0].files.map((f) => [f.name, f.width, f.height]), cases.map(([n, , , w, h]) => [n, w, h]), 'kept with the message');
    const made = snap.messages[1].files[0];
    assert.deepEqual([made.mime, made.width, made.height], ['image/png', 1, 1], 'a picture an AI made too');
  } finally { await t.close(); }
});
