/**
 * Python 语义的通用小工具（纯函数，无 DOM / 无 GM 依赖）。
 *
 * 这里集中处理所有「JS 与 Python 行为不一致」的点：
 * - `round()` 是银行家舍入（half-to-even），不是 `Math.round`；
 * - `urllib.parse.quote(s, safe=...)` 的自定义 safe 集合，不能直接用 `encodeURIComponent`；
 * - `%g` 格式化、`casefold`、`int()` 截断、`str.strip()` 等。
 */

const HEX = '0123456789abcdef';

/** 始终不编码的字符集（Python 3 的 unreserved：字母数字 + `_.-~`）。 */
function isAlwaysSafeAscii(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f || // _
    code === 0x2e || // .
    code === 0x2d || // -
    code === 0x7e // ~
  );
}

/**
 * 等价 Python `urllib.parse.quote(s, safe=...)`（UTF-8 + 大写 `%XX`）。
 *
 * 注意 `safe` 只对 ASCII 字符生效；空格永远编码为 `%20`（不是 `+`）。
 */
export function quoteWithSafe(input: string, safe: string): string {
  const text = String(input ?? '');
  const safeAscii = new Set<number>();
  for (const ch of safe) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code < 128) safeAscii.add(code);
  }
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (const byte of bytes) {
    if (byte < 128 && (isAlwaysSafeAscii(byte) || safeAscii.has(byte))) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${HEX[(byte >> 4) & 0x0f].toUpperCase()}${HEX[byte & 0x0f].toUpperCase()}`;
    }
  }
  return out;
}

/** Python `str.casefold()` 在本仓库文本域内的等价实现。 */
export function casefold(text: unknown): string {
  return String(text ?? '').toLowerCase();
}

/** `str.strip()`（默认空白）等价实现。 */
export function stripText(text: unknown): string {
  return String(text ?? '').replace(/^\s+|\s+$/g, '');
}

/** `int(x)`：向零截断。 */
export function truncInt(value: number): number {
  return value < 0 ? Math.ceil(value) : Math.floor(value);
}

/** `clamp(v, min, max)`。 */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** 把十进制展开的最前面 `count` 位小数取出来（用于精确判断 .5 边界）。 */
function decimalFraction(absValue: number, count: number): string {
  const text = absValue.toFixed(count);
  const dot = text.indexOf('.');
  return dot < 0 ? '' : text.slice(dot + 1);
}

/**
 * Python `round(value, digits)`：banker's rounding（half-to-even）。
 *
 * 关键点：判断「恰好 .5」必须基于二进制值的真实十进制展开，不能带 epsilon，
 * 否则 `round(2.675, 2)` 会被错误地当成 2.68（Python 给 2.67）。
 */
export function pythonRound(value: number, digits = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return num;
  const places = Number.isFinite(digits) ? Math.trunc(digits) : 0;
  if (places < 0) {
    const factor = Math.pow(10, -places);
    const rounded = pythonRound(num / factor, 0) * factor;
    return Object.is(rounded, -0) ? 0 : rounded;
  }
  if (num === 0) return 0;

  const sign = num < 0 ? -1 : 1;
  const abs = Math.abs(num);
  const factor = Math.pow(10, places);
  const scaled = abs * factor;
  if (!Number.isFinite(scaled)) return num;

  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;

  if (diff === 0.5) {
    // 乘法可能把「略高于/低于中点」的二进制值压成精确 .5，这里回到十进制展开复核。
    const fraction = decimalFraction(abs, places + 25);
    const digit = fraction.charAt(places);
    const rest = fraction.slice(places + 1);
    if (digit === '5' && /^0*$/.test(rest)) {
      rounded = floor % 2 === 0 ? floor : floor + 1;
    } else if (digit > '5' || (digit === '5' && /[1-9]/.test(rest))) {
      rounded = floor + 1;
    } else {
      rounded = floor;
    }
  } else if (diff > 0.5) {
    rounded = floor + 1;
  } else {
    rounded = floor;
  }

  const result = (sign * rounded) / factor;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * 近似 Python `%g`（6 位有效数字、去掉尾随 0）。
 * 本仓库取值范围是 0–100 的分数/百分比，指数形式不会出现。
 */
export function formatG(value: number): string {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(num);
  if (Number.isInteger(num)) return String(num);
  const rounded = Number(num.toPrecision(6));
  if (Number.isInteger(rounded)) return String(rounded);
  return String(rounded);
}

/** Python `_truthy(value, default)`：注意字符串 `"none"` / `"null"` / `""` 走默认值。 */
export function truthy(value: unknown, defaultValue = true): boolean {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0; // NaN 在 Python 里是 truthy
  if (typeof value === 'bigint') return value !== BigInt(0);
  const text = String(value).trim().toLowerCase();
  if (text === '' || text === 'none' || text === 'null') return defaultValue;
  return !['0', 'false', 'no', 'off', 'disabled', 'disable'].includes(text);
}

/** 删除不可见控制字符（与 Python `_INVISIBLE_OR_CTRL_RE` 逐字一致）。 */
const INVISIBLE_OR_CTRL_RE =
  /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g;

export function stripInvisible(text: unknown): string {
  return String(text ?? '').replace(INVISIBLE_OR_CTRL_RE, '');
}

/** `re.sub(r'\s+', ' ', text).strip()`。 */
export function collapseSpaces(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

const URL_IN_TEXT_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()]+/gi;
const JWT_IN_TEXT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

export interface RedactOptions {
  secrets?: Array<string | null | undefined>;
}

/**
 * 精确按 `spec_modules.md` §1.12 的 `_redact_error_text`：
 * 先替换密钥，再屏蔽 URL 的 query/长路径，最后屏蔽 JWT。
 */
export function redactErrorText(text: unknown, secrets: string[] = []): string {
  let raw = String(text ?? '');
  for (const secret of secrets) {
    const value = String(secret ?? '');
    if (value.length >= 6) {
      raw = raw.split(value).join('<redacted>');
    }
  }
  raw = raw.replace(URL_IN_TEXT_RE, (match) => {
    try {
      const parsed = new URL(match);
      const scheme = parsed.protocol.replace(/:$/, '') || 'https';
      const host = parsed.hostname || '<host>';
      let path = parsed.pathname || '';
      if (path.length > 64) path = `${path.slice(0, 61)}...`;
      const query = parsed.search ? '?<redacted>' : '';
      return `${scheme}://${host}${path}${query}`;
    } catch {
      return '<redacted-url>';
    }
  });
  raw = raw.replace(JWT_IN_TEXT_RE, '<redacted-jwt>');
  return raw;
}

function abortReason(signal: AbortSignal): unknown {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  if (reason !== undefined) return reason;
  try {
    return new DOMException('Aborted', 'AbortError');
  } catch {
    return new Error('Aborted');
  }
}

/** 可中断的 sleep（ms）。 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal as AbortSignal));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 生成小写 32 位 hex 的 MD5（纯 TS，UTF-8 输入）。 */
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  return bytesToHexLocal(md5Bytes(bytes));
}

function bytesToHexLocal(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20,
  5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return table;
})();

function md5Bytes(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const total = (((input.length + 8) >>> 6) + 1) * 64;
  const buffer = new Uint8Array(total);
  buffer.set(input);
  buffer[input.length] = 0x80;
  const view = new DataView(buffer.buffer);
  // 长度按小端 64 位写入（本仓库消息远小于 2^32 字节）
  view.setUint32(total - 8, bitLength >>> 0, true);
  view.setUint32(total - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Uint32Array(16);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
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
      const sum = (a + f + MD5_K[i] + words[g]) >>> 0;
      const rotated = ((sum << MD5_SHIFTS[i]) | (sum >>> (32 - MD5_SHIFTS[i]))) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  const out = new DataView(digest.buffer);
  out.setUint32(0, a0, true);
  out.setUint32(4, b0, true);
  out.setUint32(8, c0, true);
  out.setUint32(12, d0, true);
  return digest;
}
