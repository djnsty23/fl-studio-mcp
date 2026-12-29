// Pure-JS binary parser and serializer for FL Studio project (.flp) and preset (.fst) files.
// Compatible with FL Studio 20, 21, 2024, 2025, and 26+ (handles 1-byte event 172 in FL 25+).

export function parse(buf) {
  if (buf.toString('latin1', 0, 4) !== 'FLhd') {
    throw new Error('Not an FL Studio file: FLhd header is missing');
  }
  const hl = buf.readUInt32LE(4);
  const head = {
    format: buf.readInt16LE(8),
    channels: buf.readUInt16LE(10),
    ppq: buf.readUInt16LE(12),
  };
  let o = 8 + hl;
  if (buf.toString('latin1', o, o + 4) !== 'FLdt') {
    throw new Error('Not an FL Studio file: FLdt chunk is missing');
  }
  const end = o + 8 + buf.readUInt32LE(o + 4);
  o += 8;
  const ev = [];
  let short172 = false;
  while (o < end) {
    const id = buf[o++];
    let n;
    if (id < 64 || (id === 172 && short172)) n = 1;
    else if (id < 128) n = 2;
    else if (id < 192) n = 4;
    else {
      n = 0;
      let s = 0;
      let b;
      do {
        b = buf[o++];
        n |= (b & 127) << s;
        s += 7;
      } while (b & 128);
    }
    const d = buf.subarray(o, o + n);
    o += n;
    if (id === 199) short172 = parseInt(d.toString('latin1').replace(/\0/g, ''), 10) >= 25;
    ev.push(
      id < 192
        ? { id, v: n === 1 ? d[0] : n === 2 ? d.readUInt16LE(0) : d.readUInt32LE(0), d }
        : { id, d },
    );
  }
  if (o !== end) throw new Error('Corrupt FL Studio file: truncated event stream');
  return { head, ev };
}

export function build({ head, ev }) {
  const parts = [];
  for (const e of ev) {
    if (e.id < 192) {
      parts.push(Buffer.from([e.id]), e.d);
      continue;
    }
    const h = [e.id];
    let l = e.d.length;
    do {
      let b = l & 127;
      l >>>= 7;
      if (l) b |= 128;
      h.push(b);
    } while (l);
    parts.push(Buffer.from(h), e.d);
  }
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(22);
  h.write('FLhd', 0, 'latin1');
  h.writeUInt32LE(6, 4);
  h.writeInt16LE(head.format, 8);
  h.writeUInt16LE(head.channels, 10);
  h.writeUInt16LE(head.ppq, 12);
  h.write('FLdt', 14, 'latin1');
  h.writeUInt32LE(body.length, 18);
  return Buffer.concat([h, body]);
}

export function num(id, v) {
  const n = id < 64 ? 1 : id < 128 ? 2 : 4;
  const d = Buffer.alloc(n);
  if (n === 1) d.writeUInt8(v);
  else if (n === 2) d.writeUInt16LE(v);
  else d.writeUInt32LE(v >>> 0);
  return { id, v, d };
}

export const dat = (id, d) => ({ id, d });
export const str = (id, s) => ({ id, d: Buffer.from(`${s}\0`, 'utf16le') });

export function text(d) {
  const s = d.length > 1 && d[1] === 0 ? d.toString('utf16le') : d.toString('latin1');
  return s.replace(/\0+$/, '');
}
