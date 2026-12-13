// Small writers for the downloads: ZIP archives and NumPy .npy / .npz files.
// (Compressed with the browser's CompressionStream when available.)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(s);

async function deflate(data) {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const s = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  } catch (e) {
    return null;
  }
}

/** files: [{name, data: Uint8Array}] -> Blob (application/zip) */
export async function makeZip(files, compress = true) {
  const parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = utf8(f.name), crc = crc32(f.data);
    let body = f.data, method = 0;
    if (compress && f.data.length > 64) {
      const z = await deflate(f.data);
      if (z && z.length < f.data.length) { body = z; method = 8; }
    }
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); // UTF-8 names
    h.setUint16(8, method, true); h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true);
    h.setUint32(14, crc, true); h.setUint32(18, body.length, true); h.setUint32(22, f.data.length, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, body);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, method, true); c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true);
    c.setUint32(16, crc, true); c.setUint32(20, body.length, true); c.setUint32(24, f.data.length, true);
    c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const size = central.reduce((a, p) => a + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, size, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: "application/zip" });
}

/** A NumPy .npy file. data: Float64Array (descr "<f8"), BigInt64Array ("<i8"),
 *  or an array of strings (descr "<U..."); shape: array of ints ([] = scalar). */
export function npy(data, shape) {
  let descr, bytes;
  if (data instanceof Float64Array) { descr = "<f8"; bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength); }
  else if (data instanceof BigInt64Array) { descr = "<i8"; bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength); }
  else {
    const w = Math.max(1, ...data.map((s) => [...s].length));
    descr = `<U${w}`;
    const u = new Uint32Array(data.length * w);
    data.forEach((s, i) => [...s].forEach((ch, j) => { u[i * w + j] = ch.codePointAt(0); }));
    bytes = new Uint8Array(u.buffer);
  }
  const sh = shape.length === 0 ? "()" : shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${sh}, }`;
  const pad = 64 - ((10 + header.length + 1) % 64);
  header += " ".repeat(pad % 64) + "\n";
  const out = new Uint8Array(10 + header.length + bytes.length);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]); // \x93NUMPY v1.0
  new DataView(out.buffer).setUint16(8, header.length, true);
  out.set(utf8(header), 10);
  out.set(bytes, 10 + header.length);
  return out;
}
