import { gunzipSync, gzipSync } from 'node:zlib';

/** Build and read real (if tiny) IPKs: an ar archive with debian-binary, control.tar.gz and data.tar.gz. */

/** A ustar archive of `files` (for tests that build unusual IPKs). */
export function tar(files: { name: string; data: Buffer; type?: string; link?: string; mtime?: number }[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const h = Buffer.alloc(512);
    h.write(f.name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${f.data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write(`${(f.mtime ?? Math.floor(Date.now() / 1000)).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h[156] = (f.type ?? '0').charCodeAt(0); // '0' regular file, '2' symlink, 'x' pax header…
    if (f.link) h.write(f.link, 157, 100, 'utf8');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    parts.push(h, f.data, Buffer.alloc((512 - (f.data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** An `ar` archive of `members`, the IPK container. */
export function ar(members: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [Buffer.from('!<arch>\n', 'latin1')];
  for (const m of members) {
    const header =
      m.name.padEnd(16) + '0'.padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(m.data.length).padEnd(10) + '`\n';
    parts.push(Buffer.from(header, 'latin1'), m.data);
    if (m.data.length % 2) parts.push(Buffer.from('\n'));
  }
  return Buffer.concat(parts);
}

/**
 * A minimal IPK for `id`. `padBytes` adds payload so transfers have something to show progress for. `builtAt`
 * (seconds) stamps every packaged file with one time, as ares-package does with the moment of the build.
 */
export function fakeIpk(
  id: string,
  version = '1.0.0',
  title = id,
  padBytes = 0,
  opts: { alsoApps?: string[]; builtAt?: number; /** More files in the app's folder, e.g. Splendid's build.json. */ files?: Record<string, string> } = {},
): Buffer {
  const control = `Package: ${id}\nVersion: ${version}\nSection: misc\nPriority: optional\nArchitecture: all\nDescription: ${title}\n`;
  const json = (o: unknown) => Buffer.from(JSON.stringify(o));
  // Laid out like ares-package's output: the app and its package info under usr/palm.
  const apps = [id, ...(opts.alsoApps ?? [])];
  return ar([
    { name: 'debian-binary', data: Buffer.from('2.0\n') },
    { name: 'control.tar.gz', data: gzipSync(tar([{ name: './control', data: Buffer.from(control) }])) },
    {
      name: 'data.tar.gz',
      data: gzipSync(
        tar(
          [
            ...apps.map((a) => ({ name: `./usr/palm/applications/${a}/appinfo.json`, data: json({ id: a, version, type: 'web', title, main: 'index.html' }) })),
            { name: `./usr/palm/applications/${id}/index.html`, data: Buffer.from(`<!doctype html><title>${title}</title>`) },
            { name: `./usr/palm/applications/${id}/payload.bin`, data: Buffer.alloc(padBytes, 0x2e) },
            ...Object.entries(opts.files ?? {}).map(([name, text]) => ({ name: `./usr/palm/applications/${id}/${name}`, data: Buffer.from(text) })),
            { name: `./usr/palm/packages/${id}/packageinfo.json`, data: json({ id, version, app: id }) },
          ].map((f) => ({ ...f, mtime: opts.builtAt })),
        ),
      ),
    },
  ]);
}

/** A file of the app's folder in the IPK (`./usr/palm/applications/<id>/<name>`), as text; undefined when it isn't there. */
export function readAppFile(data: Buffer, id: string, name: string): string | undefined {
  try {
    let off = 8;
    while (off + 60 <= data.length) {
      const header = data.subarray(off, off + 60).toString('latin1');
      const member = header.slice(0, 16).trim().replace(/\/$/, '');
      const size = Number.parseInt(header.slice(48, 58).trim(), 10);
      if (member === 'data.tar.gz') {
        const t = gunzipSync(data.subarray(off + 60, off + 60 + size));
        const want = `./usr/palm/applications/${id}/${name}`;
        for (let p = 0; p + 512 <= t.length; ) {
          const file = t.subarray(p, p + 100).toString('latin1').replace(/\0.*$/s, '');
          if (!file) break;
          const len = Number.parseInt(t.subarray(p + 124, p + 136).toString('latin1').replace(/\0.*$/s, '').trim(), 8) || 0;
          if (file === want) return t.subarray(p + 512, p + 512 + len).toString('utf8');
          p += 512 + Math.ceil(len / 512) * 512;
        }
        return undefined;
      }
      off += 60 + size + (size % 2);
    }
  } catch {
    /* not an IPK */
  }
  return undefined;
}

/** The time stamped on the first file of the IPK's data.tar.gz (seconds), which the TV keeps when installing it. */
export function readBuildTime(data: Buffer): number | undefined {
  try {
    let off = 8;
    while (off + 60 <= data.length) {
      const header = data.subarray(off, off + 60).toString('latin1');
      const name = header.slice(0, 16).trim().replace(/\/$/, '');
      const size = Number.parseInt(header.slice(48, 58).trim(), 10);
      if (name === 'data.tar.gz') {
        const t = gunzipSync(data.subarray(off + 60, off + 60 + size));
        const mtime = Number.parseInt(t.subarray(136, 148).toString('latin1').replace(/\0.*$/s, '').trim(), 8);
        return Number.isFinite(mtime) ? mtime : undefined;
      }
      off += 60 + size + (size % 2);
    }
  } catch {
    /* not an IPK */
  }
  return undefined;
}

/** Read Package / Version / Description the way opkg would. Null if it isn't an IPK. */
export function readControl(data: Buffer): { id: string; version: string; title?: string } | null {
  try {
    if (data.subarray(0, 8).toString('latin1') !== '!<arch>\n') return null;
    let off = 8;
    while (off + 60 <= data.length) {
      const header = data.subarray(off, off + 60).toString('latin1');
      const name = header.slice(0, 16).trim().replace(/\/$/, '');
      const size = Number.parseInt(header.slice(48, 58).trim(), 10);
      if (name === 'control.tar.gz') {
        const t = gunzipSync(data.subarray(off + 60, off + 60 + size));
        const fileSize = Number.parseInt(t.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim(), 8);
        const text = t.subarray(512, 512 + fileSize).toString('utf8');
        const id = /^Package:\s*([\w.-]+)\s*$/m.exec(text)?.[1];
        if (!id) return null;
        return {
          id,
          version: /^Version:\s*(\S+)\s*$/m.exec(text)?.[1] ?? '1.0.0',
          title: /^Description:\s*(.+?)\s*$/m.exec(text)?.[1],
        };
      }
      off += 60 + size + (size % 2);
    }
  } catch {
    /* not an IPK */
  }
  return null;
}
