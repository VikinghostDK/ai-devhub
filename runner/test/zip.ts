// A small zip writer for the tests, able to write what a hostile archive holds: links, devices, lies
// about sizes, wrong checksums, odd names.
import { crc32, deflateRawSync } from 'node:zlib';

export interface Entry {
  name: string;
  data?: Buffer | string;
  mode?: number;        // unix mode incl. type bits; default a 0644 file (0755 dir when name ends in /)
  deflate?: boolean;
  usize?: number;       // claim this uncompressed size instead of the real one
  crc?: number;         // claim this checksum
  flags?: number;
  dosOnly?: boolean;    // made on DOS: no unix mode
}

export function makeZip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '');
    const packed = e.deflate ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name, 'utf8');
    const crc = e.crc ?? (crc32(raw) >>> 0);
    const usize = e.usize ?? raw.length;
    const flags = (e.flags ?? 0) | 0x800;
    const method = e.deflate ? 8 : 0;
    const mode = e.mode ?? (e.name.endsWith('/') ? 0o040755 : 0o100644);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(flags, 6); l.writeUInt16LE(method, 8);
    l.writeUInt32LE(crc, 14); l.writeUInt32LE(packed.length, 18); l.writeUInt32LE(usize, 22); l.writeUInt16LE(name.length, 26);
    locals.push(l, name, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(e.dosOnly ? 20 : (3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(usize, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(e.dosOnly ? (e.name.endsWith('/') ? 0x10 : 0) : (mode << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    centrals.push(c, name);
    offset += 30 + name.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const skillMd = (name: string, description = `What ${name} does.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nSteps.\n`;
