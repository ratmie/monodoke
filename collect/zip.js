'use strict';
// 無圧縮(store)のzip。JPEGは圧縮しても縮まないため。日時は撮影時刻を残さないよう固定値。
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{name, data: Uint8Array}] */
function makeZip(files) {
  const parts = [], central = [];
  const DATE = 0x21; // 1980-01-01
  let offset = 0;
  const header = (size) => {
    const view = new DataView(new ArrayBuffer(size));
    let at = 0;
    return {
      view,
      u16(v) { view.setUint16(at, v, true); at += 2; },
      u32(v) { view.setUint32(at, v, true); at += 4; },
    };
  };
  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    const crc = crc32(file.data), size = file.data.length;
    const local = header(30);
    local.u32(0x04034b50); local.u16(20); local.u16(0x800); local.u16(0);
    local.u16(0); local.u16(DATE); local.u32(crc); local.u32(size); local.u32(size);
    local.u16(name.length); local.u16(0);
    parts.push(local.view.buffer, name, file.data);
    const entry = header(46);
    entry.u32(0x02014b50); entry.u16(20); entry.u16(20); entry.u16(0x800); entry.u16(0);
    entry.u16(0); entry.u16(DATE); entry.u32(crc); entry.u32(size); entry.u32(size);
    entry.u16(name.length); entry.u16(0); entry.u16(0); entry.u16(0); entry.u16(0);
    entry.u32(0); entry.u32(offset);
    central.push(entry.view.buffer, name);
    offset += 30 + name.length + size;
  }
  const centralSize = central.reduce((sum, p) => sum + p.byteLength, 0);
  const end = header(22);
  end.u32(0x06054b50); end.u16(0); end.u16(0); end.u16(files.length); end.u16(files.length);
  end.u32(centralSize); end.u32(offset); end.u16(0);
  return new Blob([...parts, ...central, end.view.buffer], { type: 'application/zip' });
}
