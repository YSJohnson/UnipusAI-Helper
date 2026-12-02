/**
 * 零依赖密码学原语：
 * - AES-128（ECB，无填充，由调用方自己做 ZeroPadding）
 * - SHA-256 / HMAC-SHA256
 * - base64url / hex 编解码
 *
 * 说明：WebCrypto 不支持 ECB，且其 CBC 模式强制 PKCS#7 校验，所以官方答案接口
 * 的 `AES-128-ECB + ZeroPadding` 必须自带实现。
 */

// --------------------------------------------------------------------------- //
// hex
// --------------------------------------------------------------------------- //

const HEX_DIGITS = '0123456789abcdef';

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += HEX_DIGITS[(byte >> 4) & 0x0f] + HEX_DIGITS[byte & 0x0f];
  }
  return out;
}

/** 解析 hex；长度奇数或含非法字符时抛错（对应 Python `bytes.fromhex` 的 ValueError）。 */
export function hexToBytes(hex: string): Uint8Array {
  // 对齐 Python `bytes.fromhex`：忽略空白字符
  const text = String(hex ?? '').replace(/\s+/g, '');
  if (text.length % 2 !== 0 || /[^0-9a-fA-F]/.test(text)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// --------------------------------------------------------------------------- //
// base64 / base64url
// --------------------------------------------------------------------------- //

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const B64_LOOKUP: Record<string, number> = (() => {
  const table: Record<string, number> = {};
  for (let i = 0; i < B64_ALPHABET.length; i += 1) table[B64_ALPHABET[i]] = i;
  table['-'] = 62;
  table['_'] = 63;
  return table;
})();

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

/** base64url，无 `=` padding。 */
export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** 接受 base64 或 base64url（可带/不带 padding）。 */
export function base64UrlDecode(text: string): Uint8Array {
  const cleaned = String(text ?? '').replace(/\s+/g, '');
  let buffer = 0;
  let bits = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    if (ch === '=') break;
    const value = B64_LOOKUP[ch];
    if (value === undefined) throw new Error('Invalid base64 string');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

// --------------------------------------------------------------------------- //
// SHA-256
// --------------------------------------------------------------------------- //

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** 纯 TS SHA-256（同步）。 */
export function sha256(message: Uint8Array): Uint8Array {
  const data = ArrayBuffer.isView(message)
    ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
    : new Uint8Array(message as unknown as ArrayBuffer);
  const bitLength = data.length * 8;
  const total = (((data.length + 9 + 63) >>> 6) << 6) >>> 0;
  const buffer = new Uint8Array(total);
  buffer.set(data);
  buffer[data.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(total - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(total - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((value, index) => {
    outView.setUint32(index * 4, value, false);
  });
  return out;
}

/** HMAC-SHA256（RFC 2104），key/message 均为 bytes。 */
export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  let normalizedKey = ArrayBuffer.isView(key)
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array(key as unknown as ArrayBuffer);
  if (normalizedKey.length > blockSize) normalizedKey = sha256(normalizedKey);
  const padded = new Uint8Array(blockSize);
  padded.set(normalizedKey);

  const innerPad = new Uint8Array(blockSize);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    innerPad[i] = padded[i] ^ 0x36;
    outerPad[i] = padded[i] ^ 0x5c;
  }
  const inner = new Uint8Array(blockSize + message.length);
  inner.set(innerPad);
  inner.set(message, blockSize);
  const innerHash = sha256(inner);

  const outer = new Uint8Array(blockSize + innerHash.length);
  outer.set(outerPad);
  outer.set(innerHash, blockSize);
  return sha256(outer);
}

/** UTF-8 编码辅助。 */
export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(String(text ?? ''));
}

// --------------------------------------------------------------------------- //
// AES-128（ECB）
// --------------------------------------------------------------------------- //

const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7,
  0xab, 0x76, 0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf,
  0x9c, 0xa4, 0x72, 0xc0, 0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5,
  0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15, 0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a,
  0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75, 0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e,
  0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84, 0x53, 0xd1, 0x00, 0xed,
  0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf, 0xd0, 0xef,
  0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff,
  0xf3, 0xd2, 0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d,
  0x64, 0x5d, 0x19, 0x73, 0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee,
  0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb, 0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c,
  0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79, 0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5,
  0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08, 0xba, 0x78, 0x25, 0x2e,
  0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a, 0x70, 0x3e,
  0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55,
  0x28, 0xdf, 0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f,
  0xb0, 0x54, 0xbb, 0x16,
]);

const AES_INV_SBOX = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) table[AES_SBOX[i]] = i;
  return table;
})();

function xtime(value: number): number {
  return ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
}

function gmul(a: number, b: number): number {
  let left = a;
  let right = b;
  let result = 0;
  while (right > 0) {
    if (right & 1) result ^= left;
    left = xtime(left);
    right >>= 1;
  }
  return result & 0xff;
}

function expandAes128Key(key: Uint8Array): Uint8Array {
  if (key.length !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`);
  }
  const rounds = 10;
  const expanded = new Uint8Array(16 * (rounds + 1));
  expanded.set(key);
  let rcon = 1;
  for (let round = 1; round <= rounds; round += 1) {
    const offset = round * 16;
    let t0 = expanded[offset - 4];
    let t1 = expanded[offset - 3];
    let t2 = expanded[offset - 2];
    let t3 = expanded[offset - 1];
    // RotWord + SubWord + Rcon
    const first = t0;
    t0 = AES_SBOX[t1] ^ rcon;
    t1 = AES_SBOX[t2];
    t2 = AES_SBOX[t3];
    t3 = AES_SBOX[first];
    rcon = xtime(rcon);

    expanded[offset] = expanded[offset - 16] ^ t0;
    expanded[offset + 1] = expanded[offset - 15] ^ t1;
    expanded[offset + 2] = expanded[offset - 14] ^ t2;
    expanded[offset + 3] = expanded[offset - 13] ^ t3;
    for (let i = 4; i < 16; i += 1) {
      expanded[offset + i] = expanded[offset + i - 16] ^ expanded[offset + i - 4];
    }
  }
  return expanded;
}

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  const offset = round * 16;
  for (let i = 0; i < 16; i += 1) state[i] ^= roundKeys[offset + i];
}

function subBytes(state: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) state[i] = AES_SBOX[state[i]];
}

function invSubBytes(state: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) state[i] = AES_INV_SBOX[state[i]];
}

/** 状态按列主序存储：state[row + 4 * col]。 */
function shiftRows(state: Uint8Array): void {
  for (let row = 1; row < 4; row += 1) {
    const values = [0, 0, 0, 0];
    for (let col = 0; col < 4; col += 1) values[col] = state[row + 4 * col];
    for (let col = 0; col < 4; col += 1) state[row + 4 * col] = values[(col + row) % 4];
  }
}

function invShiftRows(state: Uint8Array): void {
  for (let row = 1; row < 4; row += 1) {
    const values = [0, 0, 0, 0];
    for (let col = 0; col < 4; col += 1) values[col] = state[row + 4 * col];
    for (let col = 0; col < 4; col += 1) {
      state[row + 4 * ((col + row) % 4)] = values[col];
    }
  }
}

function mixColumns(state: Uint8Array): void {
  for (let col = 0; col < 4; col += 1) {
    const i = 4 * col;
    const a0 = state[i];
    const a1 = state[i + 1];
    const a2 = state[i + 2];
    const a3 = state[i + 3];
    state[i] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3;
    state[i + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3;
    state[i + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3);
    state[i + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2);
  }
}

function invMixColumns(state: Uint8Array): void {
  for (let col = 0; col < 4; col += 1) {
    const i = 4 * col;
    const a0 = state[i];
    const a1 = state[i + 1];
    const a2 = state[i + 2];
    const a3 = state[i + 3];
    state[i] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
    state[i + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
    state[i + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
    state[i + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
  }
}

function encryptBlock(block: Uint8Array, roundKeys: Uint8Array): Uint8Array {
  const state = new Uint8Array(block);
  addRoundKey(state, roundKeys, 0);
  for (let round = 1; round <= 10; round += 1) {
    subBytes(state);
    shiftRows(state);
    if (round !== 10) mixColumns(state);
    addRoundKey(state, roundKeys, round);
  }
  return state;
}

function decryptBlock(block: Uint8Array, roundKeys: Uint8Array): Uint8Array {
  const state = new Uint8Array(block);
  addRoundKey(state, roundKeys, 10);
  for (let round = 9; round >= 0; round -= 1) {
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, roundKeys, round);
    if (round !== 0) invMixColumns(state);
  }
  return state;
}

function assertBlockInput(ciphertext: Uint8Array, key: Uint8Array): void {
  // 注意：不能只用 `instanceof Uint8Array`，jsdom/跨 realm 的 TypedArray 会失败。
  if (!ArrayBuffer.isView(key) || key.byteLength !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${key?.byteLength ?? key?.length ?? 0}`);
  }
  if (
    !ArrayBuffer.isView(ciphertext) ||
    ciphertext.byteLength === 0 ||
    ciphertext.byteLength % 16 !== 0
  ) {
    throw new Error('AES-128-ECB data length must be a positive multiple of 16 bytes');
  }
}

/** AES-128-ECB 加密（无填充，调用方负责补齐 16 字节）。 */
export function aes128EcbEncrypt(plaintext: Uint8Array, key: Uint8Array): Uint8Array {
  assertBlockInput(plaintext, key);
  const roundKeys = expandAes128Key(key);
  const out = new Uint8Array(plaintext.length);
  for (let offset = 0; offset < plaintext.length; offset += 16) {
    out.set(encryptBlock(plaintext.subarray(offset, offset + 16), roundKeys), offset);
  }
  return out;
}

/** AES-128-ECB 解密（无填充；ZeroPadding 由调用方 rstrip(0) 处理）。 */
export function aes128EcbDecrypt(ciphertext: Uint8Array, key: Uint8Array): Uint8Array {
  assertBlockInput(ciphertext, key);
  const roundKeys = expandAes128Key(key);
  const out = new Uint8Array(ciphertext.length);
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    out.set(decryptBlock(ciphertext.subarray(offset, offset + 16), roundKeys), offset);
  }
  return out;
}
