(function (root) {
  const SHIFTS = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const TABLE = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) TABLE[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

  function rotateLeft(value, shift) {
    return ((value << shift) | (value >>> (32 - shift))) >>> 0;
  }

  function md5Hex(input) {
    const source = new TextEncoder().encode(String(input));
    const length = source.length;
    const paddedLength = (((length + 8) >>> 6) + 1) * 64;
    const buffer = new Uint8Array(paddedLength);
    buffer.set(source);
    buffer[length] = 0x80;
    const view = new DataView(buffer.buffer);
    const bitLength = length * 8;
    view.setUint32(paddedLength - 8, bitLength >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    const words = new Uint32Array(16);

    for (let offset = 0; offset < paddedLength; offset += 64) {
      for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, true);
      let a = a0;
      let b = b0;
      let c = c0;
      let d = d0;
      for (let i = 0; i < 64; i += 1) {
        let f;
        let g;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          g = (7 * i) % 16;
        }
        const nextD = d;
        d = c;
        c = b;
        b = (b + rotateLeft((a + f + TABLE[i] + words[g]) >>> 0, SHIFTS[i])) >>> 0;
        a = nextD;
      }
      a0 = (a0 + a) >>> 0;
      b0 = (b0 + b) >>> 0;
      c0 = (c0 + c) >>> 0;
      d0 = (d0 + d) >>> 0;
    }

    let output = '';
    for (const word of [a0, b0, c0, d0]) {
      for (let i = 0; i < 4; i += 1) {
        output += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
      }
    }
    return output;
  }

  root.xMd5 = md5Hex;
  if (typeof module !== 'undefined' && module.exports) module.exports = md5Hex;
})(typeof globalThis !== 'undefined' ? globalThis : window);
