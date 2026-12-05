/**
 * `unipus_helper/answer_api.py` 的移植 + §1.11 的答案格式转换。
 *
 * 最高约束密度模块：
 * - JWT 头/载荷键顺序固定，签名可复算；
 * - `quote(instance, safe=":-_.+")` 必须保留 `:` 与 `+`；
 * - AES-128-ECB + ZeroPadding；
 * - 重试状态机、HTTP 错误语义、缓存按 UTC+8 日期戳失效；
 * - `OfficialAnswerProvider` 的游标/对齐/停用状态机。
 */

import type { AnswerItem, Question } from '../types/models';
import {
  ANSWER_API_ITEM_KINDS,
  questionAnswerCount,
  questionTypeName,
} from '../types/models';
import { normalizeTrueFalse } from '../core/accuracyControl';
import { stripGivenPrefix } from '../core/answerParser';
import {
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  base64UrlEncode,
  hexToBytes,
  hmacSha256,
  utf8Encode,
} from '../core/crypto';
import { gmGetValue, gmRequestPromise, gmSetValue } from '../core/gm';
import { clamp, quoteWithSafe, redactErrorText, sleep, truthy } from '../core/py';
import {
  isValidOpenId,
  maskOpenId,
  normalizeOpenId,
  openIdFromToken,
  PLACEHOLDER_OPEN_ID,
  readLiveToken,
  readOpenIdFromCookie,
} from './token';

export { ANSWER_API_ITEM_KINDS };

// --------------------------------------------------------------------------- //
// 常量（逐字保留）
// --------------------------------------------------------------------------- //

export const DEFAULT_SECRET = 'a824b379f126b8b7aa5e33dee83fb0a05aa7462c';
export const ISSUER = 'c4f772063dcfa98e9c50';
export const DEFAULT_HOST = 'https://ucontent.unipus.cn';
export const KEY_PREFIX = '1a2b3c4d';
export const CIPHER_PREFIX = 'unipus.';
export const MIN_REQUEST_INTERVAL = 0.8;
export const RETRY_DELAYS: readonly number[] = [1.0, 3.0];
export const MAX_CACHE_ENTRIES = 500;
export const ANSWER_API_PATH = '/course/api/v3/answer/{instance}/{node}/default';
export const COURSE_TREE_API_PATH = '/course/api/course/{instance}/default';
export const CN_TZ_OFFSET_MS = 8 * 3600 * 1000;
export { PLACEHOLDER_OPEN_ID };

export const HEX32_PATTERN = /^[0-9a-fA-F]{32}$/;
export const HEX_SEGMENT_PATTERN = /^[0-9a-f]{12,}$/i;
export const COURSEWARE_NODE_PATTERN = /^[a-zA-Z]\d+[a-zA-Z0-9_-]*$/;
export const INSTANCE_PATTERN = /^course-[A-Za-z0-9:._+-]{1,180}$/;
export const NODE_PATTERN = /^[A-Za-z0-9_-]{2,128}$/;
const SAFE_HOSTNAME_PATTERN = /^[a-z0-9.-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const CODE_MESSAGES: Record<number, string> = {
  0: '成功',
  2: '该任务没有答案记录（taskId 可能取成了祖先节点）',
  100100: '用户不存在（openId 不是 32 位十六进制）',
  100200: '请求参数无效（openId 为空）',
};

export class AnswerApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnswerApiError';
  }
}

export class AnswerApiDependencyError extends AnswerApiError {
  constructor(message: string) {
    super(message);
    this.name = 'AnswerApiDependencyError';
  }
}

// --------------------------------------------------------------------------- //
// JWT
// --------------------------------------------------------------------------- //

export interface BuildTokenOptions {
  secret?: string;
  issuer?: string;
  expiresMs?: number;
  now?: number;
}

/**
 * 自签 HS256 JWT。header/payload 用对象字面量构造，**键顺序即签名顺序**，
 * 不能先排序或复用缓存对象。
 */
export function buildToken(openId: string = PLACEHOLDER_OPEN_ID, options: BuildTokenOptions = {}): string {
  const secret = options.secret ?? DEFAULT_SECRET;
  if (!secret) throw new AnswerApiError('答案接口签名密钥为空');
  const clock = options.now ?? Date.now() / 1000;
  const ttl = options.expiresMs === undefined ? 31536000000 : Math.trunc(options.expiresMs);

  const header = { typ: 'JWT', alg: 'HS256' };
  const payload = {
    open_id: normalizeOpenId(openId),
    iss: options.issuer ?? ISSUER,
    name: '',
    email: '',
    administrator: false,
    exp: Math.trunc(clock * 1000) + ttl,
    aud: 'edx.unipus.cn',
  };
  const signing = `${base64UrlEncode(utf8Encode(JSON.stringify(header)))}.${base64UrlEncode(
    utf8Encode(JSON.stringify(payload)),
  )}`;
  const signature = hmacSha256(utf8Encode(secret), utf8Encode(signing));
  return `${signing}.${base64UrlEncode(signature)}`;
}

// --------------------------------------------------------------------------- //
// URL 解析 / 主机校验
// --------------------------------------------------------------------------- //

function isValidInstance(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return Boolean(text) && !text.includes('..') && INSTANCE_PATTERN.test(text);
}

function isValidNode(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return Boolean(text) && !text.includes('..') && NODE_PATTERN.test(text);
}

function safeUnquote(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** `parse_player_url`：hash 优先，fragment 里最后一个 12 位以上 hex 段为 taskId。 */
export function parsePlayerUrl(url: string): [string, string] {
  const text = String(url ?? '').trim();
  if (!text) throw new Error('播放器地址为空');

  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    parsed = new URL(text, 'https://ucontent.unipus.cn/');
  }

  const fragment = safeUnquote(parsed.hash.replace(/^#/, ''));
  const fragPath = fragment.split('?')[0];
  const segments = fragPath.split(/[/?#]/).filter(Boolean);

  let instance = segments.find((segment) => isValidInstance(segment)) ?? '';
  if (!instance) {
    for (const key of ['courseInstanceId', 'course_instance_id', 'courseId']) {
      for (const value of parsed.searchParams.getAll(key)) {
        const cleaned = String(value ?? '').trim();
        if (isValidInstance(cleaned)) {
          instance = cleaned;
          break;
        }
      }
      if (instance) break;
    }
  }
  if (!instance) throw new Error('地址里找不到课程实例 id（course-…）');

  const hexes = segments.filter(
    (segment) => HEX_SEGMENT_PATTERN.test(segment) && isValidNode(segment),
  );
  if (hexes.length) return [instance, hexes[hexes.length - 1]];

  if (segments.includes('courseware')) {
    const tail = segments.slice(segments.indexOf('courseware') + 1);
    const nodes = tail.filter(
      (segment) => COURSEWARE_NODE_PATTERN.test(segment) && isValidNode(segment),
    );
    if (nodes.length) return [instance, nodes[nodes.length - 1]];
  }

  throw new Error('地址里找不到 taskId（12 位以上的 hex 段）');
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every(
    (part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
  );
}

function isIpv6(host: string): boolean {
  if (!host.includes(':') || !/^[0-9a-f:.]+$/i.test(host)) return false;
  let text = host;
  if (/(?:^|:)(?:\d{1,3}\.){3}\d{1,3}$/.test(text)) {
    const lastColon = text.lastIndexOf(':');
    if (!isIpv4(text.slice(lastColon + 1))) return false;
    text = `${text.slice(0, lastColon + 1)}0`;
  }
  if (!/^[0-9a-f:]+$/i.test(text)) return false;
  const doubleColon = text.includes('::');
  if (doubleColon && text.indexOf('::') !== text.lastIndexOf('::')) return false;
  const groups = text.split(':').filter(Boolean);
  if (groups.some((group) => group.length > 4)) return false;
  return doubleColon ? groups.length <= 7 : groups.length === 8;
}

/**
 * `validate_answer_api_host`：HTTPS + 无凭据/控制字符/路径/查询串。
 * `restrictToUnipus` 时额外禁止 IP 与非 `*.unipus.cn`。
 */
export function validateAnswerApiHost(
  host: unknown,
  options: { restrictToUnipus?: boolean } = {},
): string {
  if (typeof host !== 'string') throw new Error('答案接口地址必须是字符串');
  const cleaned = host.trim();
  if (!cleaned) throw new Error('答案接口地址为空');
  if (CONTROL_CHAR_RE.test(cleaned) || /\s/.test(cleaned)) {
    throw new Error('答案接口地址包含非法控制或空白字符');
  }

  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?[^#]*)?(?:#.*)?$/.exec(
    cleaned,
  );
  if (!match) throw new Error('答案接口仅允许使用 https:// 协议');
  if (match[1].toLowerCase() !== 'https') {
    throw new Error('答案接口仅允许使用 https:// 协议');
  }
  const authority = match[2];
  const path = match[3];
  if (authority.includes('@')) throw new Error('答案接口地址不允许包含内嵌凭据');
  if (cleaned.includes('?') || cleaned.includes('#')) {
    throw new Error('答案接口基地址不允许包含查询串或片段');
  }
  if (path !== '' && path !== '/') {
    throw new Error('答案接口基地址不允许包含自定义路径');
  }

  let hostname = '';
  let portText: string | null = null;
  const bracketed = authority.startsWith('[');
  if (bracketed) {
    const close = authority.indexOf(']');
    if (close < 0) throw new Error('答案接口主机名包含非法字符');
    hostname = authority.slice(1, close);
    const rest = authority.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) throw new Error('答案接口主机名包含非法字符');
      portText = rest.slice(1);
    }
    if (!isIpv6(hostname)) throw new Error('答案接口主机名包含非法字符');
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      hostname = authority.slice(0, colon);
      portText = authority.slice(colon + 1);
    } else {
      hostname = authority;
    }
  }
  if (!hostname) throw new Error('答案接口地址缺少主机名');

  let port: number | null = null;
  if (portText !== null && portText !== '') {
    if (!/^\d+$/.test(portText)) throw new Error('答案接口端口无效');
    port = Number(portText);
    if (port < 1 || port > 65535) throw new Error('答案接口端口超出合法范围');
  }

  const ip = isIpv4(hostname) || isIpv6(hostname);
  if (ip && options.restrictToUnipus) {
    throw new Error('答案接口不允许直接指向 IP 地址');
  }

  let hostNorm: string;
  if (ip) {
    hostNorm = hostname.includes(':') ? `[${hostname.toLowerCase()}]` : hostname.toLowerCase();
  } else {
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error('答案接口主机名 IDNA 编码无效');
    }
    hostNorm = String(parsed.hostname ?? '')
      .replace(/\.+$/, '')
      .toLowerCase();
    if (!hostNorm || hostNorm.includes('..') || !SAFE_HOSTNAME_PATTERN.test(hostNorm)) {
      throw new Error('答案接口主机名包含非法字符');
    }
  }

  if (
    options.restrictToUnipus &&
    !(hostNorm === 'unipus.cn' || hostNorm.endsWith('.unipus.cn'))
  ) {
    throw new Error(`答案接口仅允许访问 *.unipus.cn 域名，已拒绝：${hostNorm}`);
  }

  return port === null ? `https://${hostNorm}` : `https://${hostNorm}:${port}`;
}

// --------------------------------------------------------------------------- //
// 解密 / 展平
// --------------------------------------------------------------------------- //

function reprString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** `decrypt_answers`：AES-128-ECB + ZeroPadding + JSON。 */
export function decryptAnswers(data: string, k: string): AnswerItem[] {
  if (typeof data !== 'string' || !data.startsWith(CIPHER_PREFIX)) {
    throw new AnswerApiError('答案密文格式不正确（缺少 unipus. 前缀）');
  }
  const key = utf8Encode(KEY_PREFIX + String(k ?? ''));
  if (key.length !== 16) {
    throw new AnswerApiError(
      `AES 密钥长度异常（${key.length} 字节），k=${reprString(String(k ?? ''))}`,
    );
  }
  let raw: Uint8Array;
  try {
    raw = hexToBytes(data.slice(CIPHER_PREFIX.length));
  } catch {
    throw new AnswerApiError('答案密文不是合法 hex');
  }
  if (raw.length === 0 || raw.length % 16 !== 0) {
    throw new AnswerApiError('答案密文长度不是 AES 分组（16 字节）的整数倍');
  }
  let plain: Uint8Array;
  try {
    plain = aes128EcbDecrypt(raw, key);
  } catch {
    throw new AnswerApiError('答案密文 AES 解密失败');
  }
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end -= 1;
  const trimmed = plain.subarray(0, end);

  let payload: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(trimmed);
    payload = JSON.parse(text);
  } catch {
    throw new AnswerApiError('答案明文不是合法 JSON（k 可能已轮换）');
  }
  if (!Array.isArray(payload)) throw new AnswerApiError('答案明文不是数组');
  return payload.filter(isPlainObject) as AnswerItem[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const LEXICAL_BLOCK_TYPES = new Set([
  'root',
  'paragraph',
  'base-paragraph',
  'heading',
  'quote',
  'listitem',
  'code',
  'table',
  'tablerow',
]);

function lexicalNodeToText(node: unknown): string {
  if (!isPlainObject(node)) return '';
  const type = String(node.type ?? '').toLowerCase();
  if (type === 'linebreak') return '\n';
  if (type === 'tab') return '\t';
  const children = Array.isArray(node.children) ? node.children : null;
  if (!children) {
    return typeof node.text === 'string' ? node.text : '';
  }
  if (type === 'tablerow') {
    return children
      .map((cell) => lexicalNodeToText(cell).trim())
      .filter(Boolean)
      .join(' | ');
  }
  const hasBlockChild = children.some(
    (child) => isPlainObject(child) && LEXICAL_BLOCK_TYPES.has(String(child.type ?? '').toLowerCase()),
  );
  if (type === 'root' || hasBlockChild) {
    const blocks: string[] = [];
    for (const child of children) {
      const part = lexicalNodeToText(child).trim();
      if (part) blocks.push(part);
    }
    return blocks.join('\n');
  }
  return children.map((child) => lexicalNodeToText(child)).join('');
}

/**
 * 将 `course-v3` 官方答案中的 Lexical 富文本状态 JSON（`{"root":{"children":[...]}}`）
 * 还原为纯文本；非 Lexical JSON 时返回 `null`。
 */
export function extractLexicalPlainText(raw: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}') || !trimmed.includes('"root"')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.root) || !Array.isArray(parsed.root.children)) {
    return null;
  }
  const text = lexicalNodeToText(parsed.root)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function normalizeRawAnswerValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  const lexical = extractLexicalPlainText(raw);
  return lexical !== null ? lexical : raw;
}

/** `child_answers`：双层编码的大题 → 每个小题的答案数组。 */
export function childAnswers(item: unknown): string[][] | null {
  if (!isPlainObject(item)) return null;
  const raw = item.answer;
  let payload: Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const decoded = JSON.parse(raw || '{}') as unknown;
      payload = isPlainObject(decoded) ? decoded : (decoded as Record<string, unknown>);
    } catch {
      return null;
    }
  } else if (isPlainObject(raw)) {
    payload = raw;
  } else {
    payload = {};
  }
  if (!isPlainObject(payload)) return null;

  const children = payload.children;
  if (children === undefined || children === null) return [];
  if (!Array.isArray(children)) return null;

  const result: string[][] = [];
  for (const child of children) {
    if (!isPlainObject(child)) return null;
    const values = child.answers;
    if (values === undefined || values === null) {
      result.push([]);
    } else if (typeof values === 'string') {
      const text = normalizeRawAnswerValue(values);
      result.push(text ? [text] : []);
    } else if (Array.isArray(values)) {
      const cleaned = values
        .map((value) => normalizeRawAnswerValue(value))
        .filter(Boolean);
      result.push(cleaned);
    } else {
      const text = normalizeRawAnswerValue(values);
      result.push(text ? [text] : []);
    }
  }
  return result;
}

/** `flatten_items`：解析失败的大题整题跳过，主观题记 `null`。 */
export function flattenItems(items: readonly AnswerItem[] | null | undefined): Array<string | null> {
  const flat: Array<string | null> = [];
  for (const item of items ?? []) {
    const values = childAnswers(item);
    if (values === null) continue;
    for (const answers of values) flat.push(answers.length ? answers[0] : null);
  }
  return flat;
}

export function isObjectiveAnswers(
  values: ReadonlyArray<ReadonlyArray<string>> | null | undefined,
): boolean {
  if (!values || !values.length) return false;
  return values.every((answers) => answers.length > 0);
}

/**
 * 识别 `course-v3`「判断并改错」（`true_false_group`）的双槽官方答案结构：
 * 每道判断题占 2 个 children —— 偶数下标为 `T`/`F`，奇数下标为改错参考文本（选 `T` 时为空数组 `[]`）。
 */
export function isPairedTrueFalseAnswers(
  values: ReadonlyArray<ReadonlyArray<string>> | null | undefined,
): boolean {
  if (!values || values.length < 2 || values.length % 2 !== 0) return false;
  for (let index = 0; index < values.length; index += 2) {
    const pair = values[index];
    if (!pair || !pair.length) return false;
    if (!pair.some((item) => Boolean(normalizeTrueFalse(item)))) return false;
  }
  return true;
}

// --------------------------------------------------------------------------- //
// 网络
// --------------------------------------------------------------------------- //

export interface FetchOk {
  ok: true;
  code: 0;
  k: string;
  publish_version?: unknown;
  items: AnswerItem[];
  flat: Array<string | null>;
}

export interface FetchErr {
  ok: false;
  code: number;
  message: string;
  k?: string;
  http_status?: number;
  missing_dependency?: true;
}

export type FetchResult = FetchOk | FetchErr;

export interface AnswerTransportRequest {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
  timeout: number;
}

export interface AnswerTransportResponse {
  status: number;
  text: string;
  finalUrl?: string;
  json?: () => unknown;
}

export type AnswerTransport = (
  request: AnswerTransportRequest,
) => Promise<AnswerTransportResponse>;

export interface FetchAnswersOptions {
  secret?: string;
  host?: string;
  timeout?: number;
  retries?: number;
  transport?: AnswerTransport;
  sleep?: (seconds: number) => Promise<void>;
  log?: (message: string) => void;
}

/** 默认 transport：`GM_xmlhttpRequest`（redirect 由 status/finalUrl 检测）。 */
export function gmAnswerTransport(): AnswerTransport {
  return async (request) => {
    const response = await gmRequestPromise({
      method: 'GET',
      url: request.url,
      headers: request.headers,
      timeout: Math.max(1, Math.round(request.timeout * 1000)),
      responseType: 'text',
      // 与 Python `requests.get` 一致：绝不携带站点 Cookie
      anonymous: true,
    });
    return {
      status: response.status,
      text: response.text,
      finalUrl: response.finalUrl,
    };
  };
}

function decodePathname(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

/**
 * 判断响应是否发生了重定向。
 *
 * `finalUrl` 与请求串微差（默认端口 `:443`、`%3A`/`:` 编码、相对路径规范化）不算重定向；
 * 只有真正的 3xx 或跨 origin / 跨 path 才拒绝。
 */
function isRedirectedResponse(url: string, finalUrl: string): boolean {
  let request: URL | null = null;
  let final: URL | null = null;
  try {
    request = new URL(url);
  } catch {
    request = null;
  }
  try {
    final = new URL(finalUrl);
  } catch {
    final = null;
  }
  if (!request || !final) return finalUrl.trim() !== url.trim();
  // URL.origin 会把默认端口规范化掉（`:443` → `https://host`）
  if (request.origin !== final.origin) return true;
  return decodePathname(request) !== decodePathname(final);
}

/**
 * `fetch_answers`：前置校验 → 构造 URL/头 → 带重试的 GET → 解密。
 *
 * `transport` 可注入（单测无需网络）；默认走 GM 请求。
 */
export async function fetchAnswers(
  instance: string,
  node: string,
  openId: string = PLACEHOLDER_OPEN_ID,
  options: FetchAnswersOptions = {},
): Promise<FetchResult> {
  const instanceText = String(instance ?? '').trim();
  const nodeText = String(node ?? '').trim();
  if (!instanceText || !nodeText) {
    return { ok: false, code: -1, message: '课程实例或任务节点为空' };
  }
  if (!isValidInstance(instanceText) || !isValidNode(nodeText)) {
    return { ok: false, code: -1, message: '课程实例或任务节点格式非法' };
  }
  let safeHost: string;
  try {
    safeHost = validateAnswerApiHost(options.host ?? DEFAULT_HOST);
  } catch (error) {
    return { ok: false, code: -1, message: error instanceof Error ? error.message : String(error) };
  }

  const secret = options.secret ?? DEFAULT_SECRET;
  let token: string;
  try {
    token = buildToken(openId, { secret });
  } catch (error) {
    return { ok: false, code: -1, message: error instanceof Error ? error.message : String(error) };
  }

  const url =
    safeHost +
    '/course/api/v3/answer/' +
    quoteWithSafe(instanceText, ':-_.+') +
    '/' +
    quoteWithSafe(nodeText, '-_') +
    '/default';
  const headers: Record<string, string> = {
    'x-annotator-auth-token': token,
    Accept: 'application/json',
  };

  const transport = options.transport ?? gmAnswerTransport();
  const nap = options.sleep ?? ((seconds: number) => sleep(seconds * 1000));
  const log = options.log ?? (() => undefined);
  const retries = options.retries ?? 2;
  const timeout = options.timeout ?? 30;
  const attempts = Math.max(0, Math.trunc(retries)) + 1;
  const sensitive = [secret, String(openId ?? ''), token];
  let lastError = '';

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let response: AnswerTransportResponse | null = null;
    try {
      response = await transport({ url, method: 'GET', headers, timeout });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      const message = error instanceof Error ? error.message : String(error);
      lastError = redactErrorText(`${name}: ${message}`, sensitive);
    }

    if (response) {
      const status = Number(response.status) || 0;

      if (status >= 300 && status < 400) {
        return {
          ok: false,
          code: status,
          http_status: status,
          message: `HTTP ${status}（答案接口拒绝重定向）`,
        };
      }

      if (response.finalUrl && isRedirectedResponse(url, response.finalUrl)) {
        return {
          ok: false,
          code: 302,
          http_status: 302,
          message: 'HTTP 302（答案接口拒绝重定向）',
        };
      }

      if (status === 200) {
        let body: unknown;
        try {
          body = response.json ? response.json() : JSON.parse(response.text);
        } catch {
          return { ok: false, code: 200, message: '响应不是 JSON' };
        }
        if (!isPlainObject(body)) {
          return { ok: false, code: 200, message: '响应结构异常' };
        }
        const code = body.code;
        if (code !== 0) {
          const message =
            (typeof body.message === 'string' && body.message) ||
            (typeof code === 'number' ? CODE_MESSAGES[code] : undefined) ||
            '未知错误';
          return {
            ok: false,
            code: typeof code === 'number' ? code : -1,
            message,
          };
        }
        const k = String(body.k || '');
        try {
          const items = decryptAnswers(String(body.data || ''), k);
          return {
            ok: true,
            code: 0,
            k,
            publish_version: body.publish_version,
            items,
            flat: flattenItems(items),
          };
        } catch (error) {
          if (error instanceof AnswerApiDependencyError) {
            return {
              ok: false,
              code: 0,
              message: error.message,
              k,
              missing_dependency: true,
            };
          }
          return {
            ok: false,
            code: 0,
            message: error instanceof Error ? error.message : String(error),
            k,
          };
        }
      }

      lastError = `HTTP ${status}`;
      if (status >= 300 && status < 400) {
        return {
          ok: false,
          code: status,
          http_status: status,
          message: `HTTP ${status}（答案接口拒绝重定向）`,
        };
      }
      if ([400, 401, 403, 404].includes(status)) {
        return {
          ok: false,
          code: status,
          http_status: status,
          message: `HTTP ${status}（签名、iss 或任务标识不正确）`,
        };
      }
      if (status < 500) {
        return { ok: false, code: status, http_status: status, message: `HTTP ${status}` };
      }
    }

    if (attempt < attempts - 1) {
      const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
      log(`    答案接口请求失败（${lastError}），${delay.toFixed(0)}s 后重试`);
      await nap(delay);
    }
  }

  return { ok: false, code: -1, message: `请求失败：${lastError}` };
}

// --------------------------------------------------------------------------- //
// course-v3 课程树节点索引（解决外壳 URL 指向祖先/题干节点导致 No record in db）
// --------------------------------------------------------------------------- //

export interface CourseSectionNode {
  /** 课程树节点 ID（如 `u4g609` 或 v2 的 15 位 hex）。 */
  nodeId: string;
  /** 所属顶层单元 ID（如 `u4` 或 v2 单元 hex）。 */
  unitId: string;
  /** 所属顶层单元名称（如 `Beyond the horizon`，供 v2 按单元名匹配）。 */
  unitName?: string;
  /** 顶层单元在 `units` 数组中的 0-based 下标。 */
  unitIndex?: number;
  /** 节点名称（如 `Global understanding` / `Oral practice 2`）。 */
  name: string;
  /** 节点角色（如 `node` / `group` / `link`）。 */
  role: string;
  /** `ipub.unipus.cn` 文档中的正文锚点 ID（`externalNodeId`）。 */
  externalNodeId: string;
  /** 从顶层单元到本节点的路径 ID 列表（如 `['u4', 'u4g604', 'u4g605', 'u4g608', 'u4g609']`）。 */
  pathIds: string[];
  /** 仅包含 `url` 字段非空节点的路径 ID 列表（v2 SPA hash 路由使用）。 */
  urlPathIds?: string[];
  /** 祖先分组名称路径（不含顶层单元名与自身名，如 `['Exploring the frontier', 'Reading 1', 'Reading and synthesizing']`）。 */
  sectionNames: string[];
}

export interface CourseNodeIndex {
  /** DOM 题组 `id` / `externalNodeId` → 真正挂官方答案的课程树节点 ID（如 `u4g646`）。 */
  byExternalNodeId: Map<string, string>;
  /** 父节点 ID（如 `u4g644`）→ 直接子节点中 `task` / `ut` 类型节点 ID 列表。 */
  taskChildrenByParent: Map<string, string[]>;
  /** 任意子节点 ID（如题干段 `u4g645`）→ 直接父节点 ID（如 `u4g644`）。 */
  parentByNode: Map<string, string>;
  /** 所有带 `externalNodeId` 的小节/节点目录（供 v3 书本内连续跳转精确匹配）。 */
  sectionNodes?: CourseSectionNode[];
  /** 所有带有效节点 ID 与名称的叶子任务节点（供 v2 播放器页内连续切换）。 */
  leafNodes?: CourseSectionNode[];
  /** 按节点 ID 索引的节点详情。 */
  nodeById?: Map<string, CourseSectionNode>;
}

const sharedCourseNodeIndexes = new Map<string, CourseNodeIndex>();

function normalizeSectionText(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('en-US');
}

function isTaskLikeCourseNode(node: Record<string, unknown>): boolean {
  const tabType = String(node.tab_type ?? node.tabType ?? '').trim().toLowerCase();
  if (tabType === 'task' || tabType === 'ut') return true;
  const role = String(node.role ?? '').trim().toLowerCase();
  if (role === 'group' && tabType && !['text', 'video', 'audio', 'image'].includes(tabType)) {
    return true;
  }
  return false;
}

/** 从 `/course/api/course/{instance}/default` 返回的 `course` 树构建精确节点索引。 */
export function buildCourseNodeIndex(course: unknown): CourseNodeIndex {
  const byExternalNodeId = new Map<string, string>();
  const taskChildrenByParent = new Map<string, string[]>();
  const parentByNode = new Map<string, string>();
  const sectionNodes: CourseSectionNode[] = [];
  const leafNodes: CourseSectionNode[] = [];
  const nodeById = new Map<string, CourseSectionNode>();

  let root: unknown = course;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root);
    } catch {
      return { byExternalNodeId, taskChildrenByParent, parentByNode, sectionNodes, leafNodes, nodeById };
    }
  }

  const walk = (
    value: unknown,
    parentId: string,
    unitId: string,
    unitName: string,
    unitIndex: number | undefined,
    pathIds: readonly string[],
    urlPathIds: readonly string[],
    ancestorNames: readonly string[],
    isUnitRoot = false,
  ): void => {
    if (Array.isArray(value)) {
      value.forEach((item) =>
        walk(item, parentId, unitId, unitName, unitIndex, pathIds, urlPathIds, ancestorNames, isUnitRoot),
      );
      return;
    }
    if (!isPlainObject(value)) return;

    const rawUrl = String(value.url ?? '').trim();
    const urlId = isValidNode(rawUrl) ? rawUrl : '';
    const rawNodeId = String(value.url ?? value.id ?? '').trim();
    const nodeId = isValidNode(rawNodeId) ? rawNodeId : '';
    const externalId = String(value.externalNodeId ?? value.external_node_id ?? '').trim();
    const role = String(value.role ?? '').trim().toLowerCase();
    const name = String(value.name ?? value.title ?? '').trim();
    const taskLike = isTaskLikeCourseNode(value);

    const isUnit = isUnitRoot || Boolean(nodeId && (role === 'unit' || /^u\d+$/i.test(nodeId)));
    const nextUnitId = unitId || (isUnit ? nodeId : '');
    const nextUnitName = unitName || (isUnit ? name : '');
    const nextPathIds = nodeId ? [...pathIds, nodeId] : [...pathIds];
    const nextUrlPathIds = urlId ? [...urlPathIds, urlId] : [...urlPathIds];

    if (nodeId && parentId && !parentByNode.has(nodeId)) {
      parentByNode.set(nodeId, parentId);
    }
    if (nodeId && parentId && taskLike) {
      const list = taskChildrenByParent.get(parentId) ?? [];
      if (!list.includes(nodeId)) list.push(nodeId);
      taskChildrenByParent.set(parentId, list);
    }

    const record: CourseSectionNode | null =
      nodeId && name
        ? {
            nodeId,
            unitId: nextUnitId,
            ...(nextUnitName ? { unitName: nextUnitName } : {}),
            ...(unitIndex !== undefined ? { unitIndex } : {}),
            name,
            role,
            externalNodeId: externalId,
            pathIds: nextPathIds,
            urlPathIds: nextUrlPathIds,
            // 跳过顶层单元名称，仅保留单元内部的各级分组面包屑
            sectionNames: unitId ? [...ancestorNames] : [],
          }
        : null;

    if (record && !nodeById.has(nodeId)) {
      nodeById.set(nodeId, record);
    }

    if (nodeId && externalId) {
      // 题目/测试叶子节点优先，避免父容器覆盖同名映射
      if (taskLike || !byExternalNodeId.has(externalId)) {
        byExternalNodeId.set(externalId, nodeId);
      }
      if (record && role !== 'unit') {
        sectionNodes.push(record);
      }
    }

    const children = Array.isArray(value.children) ? value.children : null;
    const units = Array.isArray(value.units) ? value.units : null;
    const isLeaf = (!children || children.length === 0) && (!units || units.length === 0);
    if (record && isLeaf && !isUnit) {
      leafNodes.push(record);
    }

    const nextParent = nodeId || parentId;
    const nextAncestorNames =
      unitId && name ? [...ancestorNames, name] : [...ancestorNames];
    if (children) {
      for (const child of children) {
        walk(
          child,
          nextParent,
          nextUnitId,
          nextUnitName,
          unitIndex,
          nextPathIds,
          nextUrlPathIds,
          nextAncestorNames,
          false,
        );
      }
    }
    if (units) {
      units.forEach((unit, idx) => {
        walk(unit, nextParent, '', '', idx, [], [], [], true);
      });
    }
  };

  walk(root, '', '', '', undefined, [], [], [], false);
  return { byExternalNodeId, taskChildrenByParent, parentByNode, sectionNodes, leafNodes, nodeById };
}

export interface CourseSectionQuery {
  unitId?: string;
  title: string;
  section?: string;
  occurrence?: number;
}

/**
 * 在课程树中按单元 ID、标题、面包屑路径与同名出现序号精确匹配小节节点。
 * 同名小节（例如 Reading 1 与 Reading 2 各自的 `Global understanding`）
 * 优先按 `section` 面包屑区分，再按 `occurrence` 精确对齐；无法唯一确定时返回 `null`。
 */
export function findCourseSectionNode(
  index: CourseNodeIndex | null | undefined,
  query: CourseSectionQuery,
): CourseSectionNode | null {
  const nodes = index?.sectionNodes;
  if (!nodes?.length) return null;
  const targetTitle = normalizeSectionText(query.title);
  if (!targetTitle) return null;
  const targetUnit = normalizeSectionText(query.unitId);

  let pool = nodes.filter(
    (node) =>
      Boolean(node.externalNodeId) &&
      normalizeSectionText(node.name) === targetTitle &&
      (!targetUnit || normalizeSectionText(node.unitId) === targetUnit),
  );
  if (!pool.length) return null;

  // 优先匹配 `role === 'node'` 的小节容器（正文 `<h2>` 锚点均挂在 `node` 上）
  const containerPool = pool.filter((node) => node.role === 'node');
  if (containerPool.length) pool = containerPool;
  if (pool.length === 1) return pool[0];

  const queryParts = String(query.section ?? '')
    .split('/')
    .map((part) => normalizeSectionText(part))
    .filter(Boolean);
  if (queryParts.length) {
    const queryJoined = queryParts.join(' / ');
    const scored = pool.map((node) => {
      const nodeParts = node.sectionNames.map((part) => normalizeSectionText(part)).filter(Boolean);
      const nodeJoined = nodeParts.join(' / ');
      let score = 0;
      if (nodeJoined === queryJoined) {
        score = 1000;
      } else if (nodeJoined && (nodeJoined.endsWith(queryJoined) || queryJoined.endsWith(nodeJoined))) {
        score = 500 + Math.min(nodeParts.length, queryParts.length) * 10;
      } else {
        const nodeSet = new Set(nodeParts);
        for (const part of queryParts) {
          if (nodeSet.has(part)) score += 10;
        }
      }
      return { node, score };
    });
    const bestScore = Math.max(...scored.map((item) => item.score));
    if (bestScore > 0) {
      const top = scored.filter((item) => item.score === bestScore);
      if (top.length === 1) return top[0].node;
      pool = top.map((item) => item.node);
    }
  }

  if (
    typeof query.occurrence === 'number' &&
    Number.isInteger(query.occurrence) &&
    query.occurrence >= 0 &&
    query.occurrence < pool.length
  ) {
    return pool[query.occurrence];
  }
  return null;
}

/** 拉取课程树结构并构建 `CourseNodeIndex`；失败时返回 `null` 而不抛错。 */
export async function fetchCourseNodeIndex(
  instance: string,
  openId: string = PLACEHOLDER_OPEN_ID,
  options: FetchAnswersOptions = {},
): Promise<CourseNodeIndex | null> {
  const instanceText = String(instance ?? '').trim();
  if (!instanceText || !isValidInstance(instanceText)) return null;
  if (!options.transport && sharedCourseNodeIndexes.has(instanceText)) {
    return sharedCourseNodeIndexes.get(instanceText) ?? null;
  }
  let safeHost: string;
  let token: string;
  try {
    const resolvedHost = String(options.host ?? '').trim() || DEFAULT_HOST;
    const resolvedSecret = String(options.secret ?? '').trim() || DEFAULT_SECRET;
    const resolvedOpenId = String(openId ?? '').trim() || PLACEHOLDER_OPEN_ID;
    safeHost = validateAnswerApiHost(resolvedHost);
    token = buildToken(resolvedOpenId, { secret: resolvedSecret });
  } catch {
    return null;
  }

  const url =
    safeHost + '/course/api/course/' + quoteWithSafe(instanceText, ':-_.+') + '/default';
  const transport = options.transport ?? gmAnswerTransport();
  const timeout = options.timeout ?? 30;

  let response: AnswerTransportResponse;
  try {
    response = await transport({
      url,
      method: 'GET',
      headers: {
        'x-annotator-auth-token': token,
        Accept: 'application/json',
      },
      timeout,
    });
  } catch {
    return null;
  }

  const status = Number(response.status) || 0;
  if (status !== 200) return null;
  if (response.finalUrl && isRedirectedResponse(url, response.finalUrl)) return null;

  let body: unknown;
  try {
    body = response.json ? response.json() : JSON.parse(response.text);
  } catch {
    return null;
  }
  if (!isPlainObject(body) || body.code !== 0) return null;
  const index = buildCourseNodeIndex(body.course ?? body);
  if (
    !index.byExternalNodeId.size &&
    !index.taskChildrenByParent.size &&
    !(index.leafNodes?.length)
  ) {
    return null;
  }
  if (!options.transport) {
    sharedCourseNodeIndexes.set(instanceText, index);
  }
  return index;
}

// --------------------------------------------------------------------------- //
// 本地缓存（GM 存储）
// --------------------------------------------------------------------------- //

export function todayStamp(moment?: number): string {
  const clockMs = moment === undefined ? Date.now() : Number(moment) * 1000;
  return new Date(clockMs + CN_TZ_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, '');
}

function isDateStamp(value: string): boolean {
  if (!/^\d{8}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function taskKey(instance: string, node: string): string {
  return `${instance}|${node}`;
}

export interface AnswerCacheStorage {
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
  delete?(key: string): void;
}

export interface AnswerCacheOptions {
  enabled?: boolean;
  maxEntries?: number;
  storage?: AnswerCacheStorage;
  storageKey?: string;
  now?: () => number;
}

export interface AnswerCacheEntry {
  k: string;
  publish_version?: unknown;
  ts: number;
  items: AnswerItem[];
}

/** 按 `(instance, node)` 缓存解密后的答案；跨天/坏数据一律当 miss。 */
export class AnswerCache {
  static readonly VERSION = 1;
  readonly enabled: boolean;
  readonly storageKey: string;
  private readonly _maxEntries: number;
  private readonly _storage: AnswerCacheStorage;
  private readonly _now: () => number;

  constructor(options: AnswerCacheOptions = {}) {
    this.enabled = options.enabled ?? true;
    this._maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? MAX_CACHE_ENTRIES));
    this.storageKey = options.storageKey ?? 'unipus.answerCache.v1';
    this._now = options.now ?? (() => Date.now());
    this._storage =
      options.storage ??
      ({
        get: <T>(key: string, fallback: T) => gmGetValue<T>(key, fallback),
        set: (key: string, value: unknown) => gmSetValue(key, value),
      } satisfies AnswerCacheStorage);
  }

  get version(): number {
    return AnswerCache.VERSION;
  }

  private _read(): Record<string, unknown> {
    if (!this.enabled) return {};
    let raw: unknown;
    try {
      raw = this._storage.get<unknown>(this.storageKey, null);
    } catch {
      return {};
    }
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return {};
      }
    }
    if (!isPlainObject(raw)) return {};
    if (raw.version !== AnswerCache.VERSION) return {};
    const entries = raw.entries;
    return isPlainObject(entries) ? entries : {};
  }

  private _write(entries: Record<string, unknown>): void {
    if (!this.enabled) return;
    try {
      this._storage.set(this.storageKey, { version: AnswerCache.VERSION, entries });
    } catch {
      // 存储配额/隐私模式失败时静默（缓存不是主流程）
    }
  }

  get(
    instance: string,
    node: string,
    options: { k?: string; moment?: number } = {},
  ): AnswerCacheEntry | null {
    const stamp = options.k || todayStamp(options.moment);
    const entry = this._read()[taskKey(instance, node)];
    if (!isPlainObject(entry)) return null;
    if (String(entry.k ?? '') !== stamp) return null;
    const items = entry.items;
    if (!Array.isArray(items) || !items.length) return null;
    return entry as unknown as AnswerCacheEntry;
  }

  put(
    instance: string,
    node: string,
    options: {
      k: string;
      items: readonly AnswerItem[];
      publish_version?: unknown;
      moment?: number;
    },
  ): void {
    if (!this.enabled) return;
    const stamp = String(options.k ?? '');
    const today = todayStamp(options.moment);
    const entries = this._read();
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (!isPlainObject(value)) continue;
      const entryK = String(value.k ?? '');
      // 仅清理严格早于今天的日期戳；非日期戳保留
      if (isDateStamp(entryK) && entryK < today) continue;
      cleaned[key] = value;
    }
    cleaned[taskKey(instance, node)] = {
      k: stamp,
      publish_version: options.publish_version,
      ts: Math.trunc(this._now() / 1000),
      items: [...options.items],
    };
    let finalEntries = cleaned;
    if (Object.keys(cleaned).length > this._maxEntries) {
      const ordered = Object.entries(cleaned).sort((left, right) => {
        const leftTs = isPlainObject(left[1]) ? Number(left[1].ts ?? 0) : 0;
        const rightTs = isPlainObject(right[1]) ? Number(right[1].ts ?? 0) : 0;
        return leftTs - rightTs;
      });
      finalEntries = Object.fromEntries(ordered.slice(-this._maxEntries));
    }
    this._write(finalEntries);
  }

  clear(): boolean {
    if (!this.enabled) return false;
    this._write({});
    return true;
  }
}

// --------------------------------------------------------------------------- //
// 门面
// --------------------------------------------------------------------------- //

export interface AnswerProviderOptions {
  cache?: AnswerCache;
  transport?: AnswerTransport;
  log?: (message: string) => void;
  sleep?: (seconds: number) => Promise<void>;
  clock?: () => number;
  readOpenId?: (driver?: unknown) => string | null;
  document?: Document | null;
  /** 当前 window（用于从 localStorage / cookie 读取 live token）。 */
  win?: Window | null;
  /** 父端经 bridge 下发的 openId（32-hex）。 */
  openId?: string;
}

function currentUrlOf(driver: unknown): string {
  if (!driver || typeof driver !== 'object') return '';
  try {
    const record = driver as { current_url?: unknown; currentUrl?: unknown };
    const value = record.current_url ?? record.currentUrl;
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export class OfficialAnswerProvider {
  enabled: boolean;
  readonly secret: string;
  readonly host: string;
  readonly timeout: number;
  readonly cache: AnswerCache;
  readonly log: (message: string) => void;
  readonly stats = { requests: 0, cache_hits: 0, used: 0, fallback: 0 };

  instance = '';
  node = '';
  taskUrl = '';
  k = '';
  publishVersion: unknown = null;
  items: AnswerItem[] = [];
  flat: Array<string | null> = [];
  openId = '';
  openIdSource: '' | 'config' | 'options' | 'storage' | 'cookie' | 'placeholder' = '';
  active = false;
  abandoned = false;
  reason: string;
  private _cursor = 0;
  private _lastRequest = 0;
  private _aesChecked = false;
  private _disabledReason = '';
  private readonly _configuredOpenId: string;
  private _providedOpenId: string;
  private readonly _transport?: AnswerTransport;
  private readonly _sleep: (seconds: number) => Promise<void>;
  private readonly _clock: () => number;
  private readonly _readOpenId: (driver?: unknown) => string | null;
  private readonly _document: Document | null;
  private readonly _win: Window | null;
  private readonly _courseIndexCache = new Map<string, CourseNodeIndex | null>();

  constructor(
    config: Partial<Record<keyof import('../types/models').UserConfig, unknown>> | null | undefined = null,
    options: AnswerProviderOptions = {},
  ) {
    const source = (config ?? {}) as Record<string, unknown>;
    this.enabled = truthy(source.answer_api_enabled, true);
    this.secret = String(source.answer_api_secret ?? '').trim() || DEFAULT_SECRET;
    this.host = String(source.answer_api_host ?? '').trim() || DEFAULT_HOST;
    const timeoutRaw = Number(source.answer_api_timeout ?? 30);
    this.timeout = clamp(Number.isFinite(timeoutRaw) && timeoutRaw ? timeoutRaw : 30, 5, 120);
    this.log = options.log ?? (() => undefined);
    this.cache = options.cache ?? new AnswerCache({ enabled: truthy(source.answer_api_cache, true) });
    this._transport = options.transport;
    this._sleep = options.sleep ?? ((seconds: number) => sleep(seconds * 1000));
    this._clock = options.clock ?? (() => Date.now() / 1000);
    this._configuredOpenId = String(source.answer_api_open_id ?? '').trim();
    this._document = options.document ?? null;
    this._win = options.win ?? null;
    this._providedOpenId = isValidOpenId(options.openId) ? String(options.openId).trim() : '';
    this._readOpenId =
      options.readOpenId ??
      ((driver?: unknown) => {
        void driver;
        return readOpenIdFromCookie(this._document ?? this._win?.document ?? null);
      });
    this.reason = this.enabled ? '尚未准备' : '已在配置里关闭官方答案接口';
  }

  get itemCount(): number {
    return this.items.length;
  }

  /** 按小题计。 */
  get remaining(): number {
    return this.flat.length ? Math.max(0, this.flat.length - this._cursor) : 0;
  }

  /** 按大题计。 */
  get remainingItems(): number {
    return this.items.length ? Math.max(0, this.items.length - this._cursor) : 0;
  }

  get taskKey(): string {
    return this.instance && this.node ? taskKey(this.instance, this.node) : '';
  }

  get cursor(): number {
    return this._cursor;
  }

  snapshot(): Record<string, unknown> {
    return {
      enabled: this.enabled,
      active: this.active,
      abandoned: this.abandoned,
      reason: this.reason,
      instance: this.instance,
      node: this.node,
      k: this.k,
      items: this.items.length,
      flat: this.flat.length,
      cursor: this._cursor,
      open_id: maskOpenId(this.openId),
      open_id_source: this.openIdSource,
      stats: { ...this.stats },
    };
  }

  describe(): string {
    if (!this.enabled) {
      if (this._disabledReason) return `官方答案接口已停用（${this._disabledReason}）`;
      return '官方答案接口已关闭';
    }
    if (!this.active) return `官方答案接口未命中（${this.reason}）`;
    return `官方答案接口就绪：${this.instance}/${this.node}，${this.items.length} 个大题，游标 ${this._cursor}，k=${this.k}`;
  }

  /** 父端/编排器可随时补上合法 openId（下次 `prepare()` 生效）。 */
  setOpenId(openId?: string | null): void {
    if (isValidOpenId(openId)) this._providedOpenId = String(openId).trim();
  }

  private _resolveOpenId(driver?: unknown): void {
    if (isValidOpenId(this._configuredOpenId)) {
      this.openId = this._configuredOpenId.trim();
      this.openIdSource = 'config';
      return;
    }
    if (isValidOpenId(this._providedOpenId)) {
      this.openId = this._providedOpenId;
      this.openIdSource = 'options';
      return;
    }
    let fromToken: string | null = null;
    try {
      fromToken = openIdFromToken(
        readLiveToken(this._win as (Window & typeof globalThis) | null),
      );
    } catch {
      fromToken = null;
    }
    if (fromToken) {
      this.openId = fromToken;
      this.openIdSource = 'storage';
      return;
    }
    let fromCookie: string | null = null;
    try {
      fromCookie = this._readOpenId(driver);
    } catch {
      fromCookie = null;
    }
    if (fromCookie) {
      this.openId = fromCookie;
      this.openIdSource = 'cookie';
      return;
    }
    this.openId = PLACEHOLDER_OPEN_ID;
    this.openIdSource = 'placeholder';
  }

  private async _throttle(): Promise<void> {
    const elapsed = this._clock() - this._lastRequest;
    if (elapsed > 0 && elapsed < MIN_REQUEST_INTERVAL) {
      await this._sleep(MIN_REQUEST_INTERVAL - elapsed);
    }
    this._lastRequest = this._clock();
  }

  private _disableForDependency(reason: string): void {
    this._disabledReason = String(reason || '缺少必需依赖');
    this.enabled = false;
    this.reason = this._disabledReason;
    this.log(`    官方答案接口已停用：${this._disabledReason}`);
  }

  private _ensureAesReady(): boolean {
    if (this._disabledReason) {
      this.reason = this._disabledReason;
      return false;
    }
    if (this._aesChecked) return true;
    this._aesChecked = true;
    try {
      // 纯 TS AES 自检：0 密钥加密再解密必须还原
      const probe = new Uint8Array(16);
      const key = new Uint8Array(16);
      const restored = aes128EcbDecrypt(aes128EcbEncrypt(probe, key), key);
      if (restored.length !== probe.length || restored.some((value, index) => value !== probe[index])) {
        throw new AnswerApiDependencyError('AES 自检失败');
      }
      return true;
    } catch (error) {
      this._disableForDependency(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async prepare(
    url?: string,
    driver?: unknown,
    candidates?: readonly string[],
  ): Promise<boolean> {
    this.reset();
    // 对齐 Python `_answer_api_prepare`：每个任务重新计数 used / fallback
    this.stats.used = 0;
    this.stats.fallback = 0;
    if (!this.enabled) {
      this.reason = this._disabledReason || '已在配置里关闭官方答案接口';
      return false;
    }

    const urls: string[] = [String(url ?? '').trim()];
    const driverUrl = currentUrlOf(driver);
    if (driverUrl) urls.push(driverUrl);
    const candidateList = Array.isArray(candidates) ? candidates : [];
    for (const candidate of candidateList) urls.push(String(candidate ?? '').trim());

    let instance = '';
    let node = '';
    let rawUrl = '';
    let parseError = '';
    for (const candidate of urls) {
      if (!candidate) continue;
      try {
        [instance, node] = parsePlayerUrl(candidate);
        rawUrl = candidate;
        break;
      } catch (error) {
        parseError = parseError || (error instanceof Error ? error.message : String(error));
      }
    }
    if (!instance || !node) {
      this.reason = `未能从当前地址解析任务：${parseError || '地址为空'}`;
      return false;
    }

    this.instance = instance;
    this.node = node;
    this.taskUrl = rawUrl;
    this._resolveOpenId(driver);

    const cached = this.cache.get(instance, node);
    if (cached) {
      this.items = Array.isArray(cached.items) ? cached.items.filter(isPlainObject) : [];
      this.flat = flattenItems(this.items);
      this.k = String(cached.k ?? '');
      this.publishVersion = cached.publish_version;
      this.active = this.items.length > 0;
      this.reason = this.active ? '命中本地缓存' : '缓存内容为空';
      this.stats.cache_hits += 1;
      if (this.active) {
        this.log(
          `    官方答案已就绪（命中缓存）：${this.items.length} 个大题 / ${this.flat.length} 个小题`,
        );
      }
      return this.active;
    }

    if (!this._ensureAesReady()) {
      this.active = false;
      return false;
    }

    await this._throttle();
    this.stats.requests += 1;
    let result: FetchResult;
    try {
      result = await fetchAnswers(instance, node, this.openId, {
        secret: this.secret,
        host: this.host,
        timeout: this.timeout,
        transport: this._transport,
        log: this.log,
        sleep: this._sleep,
      });
    } catch (error) {
      if (error instanceof AnswerApiDependencyError) {
        this._disableForDependency(error.message);
      } else {
        const name = error instanceof Error ? error.name : 'Error';
        const message = error instanceof Error ? error.message : String(error);
        this.reason = redactErrorText(`答案接口异常：${name}: ${message}`, [
          this.secret,
          this.openId,
        ]);
      }
      this.active = false;
      return false;
    }

    if (!result.ok) {
      // course-v3 外壳 URL 往往指向父容器节点（No record in db）或首段题干文字（question instance not exist）。
      // 借助课程树自动下钻到该小节下唯一的 task / ut 叶子节点，避免单题组任务漏命中官方答案。
      if (
        instance.startsWith('course-v3:') &&
        (result.code === 2 || /No record in db|question instance not exist/i.test(result.message))
      ) {
        const index = await this.resolveCourseNodeIndex();
        if (index) {
          const directTasks = index.taskChildrenByParent.get(node) ?? [];
          const parentId = index.parentByNode.get(node) ?? '';
          const candidateTasks = directTasks.length
            ? directTasks
            : parentId
              ? index.taskChildrenByParent.get(parentId) ?? []
              : [];
          if (candidateTasks.length === 1 && candidateTasks[0] !== node) {
            const leafNode = candidateTasks[0];
            const leafCached = this.cache.get(instance, leafNode);
            if (leafCached) {
              this.node = leafNode;
              this.items = Array.isArray(leafCached.items)
                ? leafCached.items.filter(isPlainObject)
                : [];
              this.flat = flattenItems(this.items);
              this.k = String(leafCached.k ?? '');
              this.publishVersion = leafCached.publish_version;
              this.active = this.items.length > 0;
              this.reason = this.active ? '命中本地缓存（课程树定位）' : '缓存内容为空';
              this.stats.cache_hits += 1;
              if (this.active) {
                this.log(
                  `    官方答案已就绪（课程树定位 ${node}→${leafNode}，命中缓存）：${this.items.length} 个大题 / ${this.flat.length} 个小题`,
                );
              }
              return this.active;
            }
            await this._throttle();
            this.stats.requests += 1;
            try {
              const leafResult = await fetchAnswers(instance, leafNode, this.openId, {
                secret: this.secret,
                host: this.host,
                timeout: this.timeout,
                transport: this._transport,
                log: this.log,
                sleep: this._sleep,
              });
              if (leafResult.ok) {
                this.node = leafNode;
                this.items = leafResult.items.filter(isPlainObject);
                this.flat = [...leafResult.flat];
                this.k = String(leafResult.k ?? '');
                this.publishVersion = leafResult.publish_version;
                this.active = this.items.length > 0;
                this.reason = this.active ? '已取到答案（课程树定位）' : '接口返回空答案';
                if (this.active) {
                  this.cache.put(instance, leafNode, {
                    k: this.k,
                    items: this.items,
                    publish_version: this.publishVersion,
                  });
                  this.log(
                    `    官方答案已就绪（课程树定位 ${node}→${leafNode}）：${this.items.length} 个大题 / ${this.flat.length} 个小题`,
                  );
                }
                return this.active;
              }
            } catch {
              // 下钻失败则回落原错误原因
            }
          } else if (candidateTasks.length > 1) {
            this.reason = '多题组小节，将按题组 ID 匹配官方答案';
            this.active = false;
            return false;
          }
        }
      }
      this.reason = result.message || '答案接口未返回答案';
      if (result.missing_dependency) this._disableForDependency(this.reason);
      this.active = false;
      return false;
    }

    this.items = result.items.filter(isPlainObject);
    this.flat = [...result.flat];
    this.k = String(result.k ?? '');
    this.publishVersion = result.publish_version;
    this.active = this.items.length > 0;
    this.reason = this.active ? '已取到答案' : '接口返回空答案';
    if (this.active) {
      this.cache.put(instance, node, {
        k: this.k,
        items: this.items,
        publish_version: this.publishVersion,
      });
      this.log(
        `    官方答案已就绪：${this.items.length} 个大题 / ${this.flat.length} 个小题`,
      );
    }
    return this.active;
  }

  /** 按当前课程实例懒加载课程树节点索引；默认 transport 下跨任务共享内存缓存。 */
  async resolveCourseNodeIndex(): Promise<CourseNodeIndex | null> {
    if (!this.enabled || !this.instance || !isValidInstance(this.instance)) return null;
    if (this._courseIndexCache.has(this.instance)) {
      return this._courseIndexCache.get(this.instance) ?? null;
    }
    if (!this._transport && sharedCourseNodeIndexes.has(this.instance)) {
      const cached = sharedCourseNodeIndexes.get(this.instance) ?? null;
      this._courseIndexCache.set(this.instance, cached);
      return cached;
    }
    const index = await fetchCourseNodeIndex(this.instance, this.openId || PLACEHOLDER_OPEN_ID, {
      secret: this.secret,
      host: this.host,
      timeout: this.timeout,
      transport: this._transport,
    });
    this._courseIndexCache.set(this.instance, index);
    if (!this._transport && index) {
      sharedCourseNodeIndexes.set(this.instance, index);
    }
    return index;
  }

  /**
   * 针对 `course-v3` 题组：通过题组 DOM 的 `externalNodeId`（即 `group.element.id`）
   * 在课程树中定位其专属叶子节点 ID，并拉取（或命中缓存）该题组的官方答案。
   * 支持在未调用 `prepare()` 时通过 `urlCandidates` 直接解析课程实例，避免串用旧 URL 的缓存答案。
   */
  async fetchGroupAnswers(
    externalNodeId: string,
    urlCandidates?: readonly string[],
  ): Promise<{ node: string; items: AnswerItem[]; fromCache: boolean } | null> {
    const extId = String(externalNodeId ?? '').trim();
    if (!this.enabled || !extId) return null;
    if (!this.instance && urlCandidates?.length) {
      for (const candidate of urlCandidates) {
        if (!candidate) continue;
        try {
          const [parsedInstance] = parsePlayerUrl(candidate);
          if (parsedInstance && isValidInstance(parsedInstance)) {
            this.instance = parsedInstance;
            break;
          }
        } catch {
          // 忽略非播放器 URL 候选
        }
      }
    }
    if (!this.instance || !isValidInstance(this.instance)) return null;
    if (!isValidOpenId(this.openId)) this._resolveOpenId();

    const index = await this.resolveCourseNodeIndex();
    const leafNode = index?.byExternalNodeId.get(extId);
    if (!leafNode) return null;

    if (this.active && this.node === leafNode && this.items.length) {
      return { node: leafNode, items: [...this.items], fromCache: true };
    }
    const cached = this.cache.get(this.instance, leafNode);
    if (cached) {
      const items = Array.isArray(cached.items) ? cached.items.filter(isPlainObject) : [];
      if (items.length) {
        this.stats.cache_hits += 1;
        return { node: leafNode, items, fromCache: true };
      }
    }
    if (!this._ensureAesReady()) return { node: leafNode, items: [], fromCache: false };

    await this._throttle();
    this.stats.requests += 1;
    let result: FetchResult;
    try {
      result = await fetchAnswers(this.instance, leafNode, this.openId || PLACEHOLDER_OPEN_ID, {
        secret: this.secret,
        host: this.host,
        timeout: this.timeout,
        transport: this._transport,
        log: this.log,
        sleep: this._sleep,
      });
    } catch {
      return { node: leafNode, items: [], fromCache: false };
    }
    if (!result.ok) {
      if (result.missing_dependency) this._disableForDependency(result.message || '缺少依赖');
      return { node: leafNode, items: [], fromCache: false };
    }
    const items = result.items.filter(isPlainObject);
    if (!items.length) return { node: leafNode, items: [], fromCache: false };
    this.cache.put(this.instance, leafNode, {
      k: String(result.k ?? ''),
      items,
      publish_version: result.publish_version,
    });
    return { node: leafNode, items, fromCache: false };
  }

  answersAt(index: number): string[][] | null {
    if (!this.active || index < 0 || index >= this.items.length) return null;
    return childAnswers(this.items[index]);
  }

  peekAligned(
    childCount: number,
    lookahead = 2,
  ): [number, string[][]] | null {
    if (!this.active || this.abandoned || childCount <= 0) return null;
    const limit = Math.min(this.items.length, this._cursor + Math.max(0, Math.trunc(lookahead)) + 1);
    for (let index = this._cursor; index < limit; index += 1) {
      const values = childAnswers(this.items[index]);
      if (values === null || values.length !== childCount) continue;
      return [index, values];
    }
    return null;
  }

  answersFor(
    groupIndex: number | null | undefined,
    childCount: number,
    lookahead = 2,
  ): [number, string[][]] | null {
    if (!this.active || this.abandoned || childCount <= 0) return null;
    if (groupIndex !== null && groupIndex !== undefined && Number(groupIndex) >= 0) {
      const values = this.answersAt(Math.trunc(Number(groupIndex)));
      if (values !== null && values.length === childCount) {
        if (isObjectiveAnswers(values) || isPairedTrueFalseAnswers(values)) {
          return [Math.trunc(Number(groupIndex)), values];
        }
        // 数量对得上但含空答案（主观题）：绝不回退去偷下一组
        return null;
      }
    }
    return this.peekAligned(childCount, lookahead);
  }

  consume(index: number): void {
    this._cursor = Math.max(this._cursor, Math.trunc(index) + 1);
    this.stats.used += 1;
  }

  markFallback(): void {
    this.stats.fallback += 1;
  }

  abandon(reason = ''): void {
    this.abandoned = true;
    if (reason) {
      this.reason = reason;
      this.log(`    官方答案接口本任务停用：${reason}；剩余题目交回 AI`);
    }
  }

  reset(): void {
    this.instance = '';
    this.node = '';
    this.taskUrl = '';
    this.k = '';
    this.publishVersion = null;
    this.items = [];
    this.flat = [];
    this.openId = '';
    this.openIdSource = '';
    this.active = false;
    this.abandoned = false;
    this._cursor = 0;
  }
}

// --------------------------------------------------------------------------- //
// §1.11 题型对齐与格式化
// --------------------------------------------------------------------------- //

export const ANSWER_API_SINGLE_CHOICE_TYPES: ReadonlySet<string> = new Set([
  'SINGLE_CHOICE',
  'LISTENING_CHOICE',
  'VIDEO_CHOICE',
  'VOCABULARY_TEST',
]);

export const ANSWER_API_FILL_TYPES: ReadonlySet<string> = new Set([
  'FILL_IN',
  'BANKED_CLOZE',
  'LISTENING_FILL_IN',
  'DROPDOWN_SELECT',
]);

export const ANSWER_API_SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  ...ANSWER_API_SINGLE_CHOICE_TYPES,
  ...ANSWER_API_FILL_TYPES,
  'MULTIPLE_CHOICE',
  'TRUE_FALSE',
  'SORTING',
  'LINK_MATCH',
  'MATCHING',
  'PARAGRAPH_MATCH',
  'TEXT',
]);

/** 一道 Question 在接口 children 中对应的子项数。 */
export function answerApiQuestionSlots(question: Question): number {
  const qName = questionTypeName(question);
  if (qName === 'SORTING') return (question.options ?? []).length || 1;
  if (qName === 'LINK_MATCH') {
    const prompts = (question.link_items ?? []).filter(
      (item) => item && typeof item === 'object' && item.side === 'right',
    );
    if (prompts.length) return prompts.length;
  }
  if (
    ['FILL_IN', 'BANKED_CLOZE', 'LISTENING_FILL_IN', 'DROPDOWN_SELECT', 'MATCHING', 'PARAGRAPH_MATCH', 'TEXT'].includes(
      qName,
    )
  ) {
    const count = questionAnswerCount(question) || (question.banked_blanks ?? []).length;
    if (count > 0) return count;
  }
  return 1;
}

function effectiveOptionLetters(question: Question): string[] {
  const letters = (question.options ?? [])
    .map((option) => String(option.letter ?? '').toUpperCase())
    .filter(Boolean);
  if (letters.length) return letters;
  return (question.options ?? []).map((_, index) => String.fromCharCode(65 + index));
}

function answerApiChoiceLetter(question: Question, value: string): string {
  const valid = effectiveOptionLetters(question);
  const text = String(value ?? '').trim();
  const compact = text.replace(/^[\d\s.、):：\]]+/, '').toUpperCase();
  if (compact && valid.includes(compact)) return compact;
  const match = /(?<![A-Z])([A-Z])(?![A-Z])/.exec(compact);
  if (match && valid.includes(match[1])) return match[1];
  for (const option of question.options ?? []) {
    if (String(option.text ?? '').trim().toLowerCase() === text.toLowerCase()) {
      return String(option.letter ?? '').toUpperCase();
    }
  }
  return '';
}

function answerApiChoiceLetters(question: Question, values: readonly string[]): string[] {
  const valid = effectiveOptionLetters(question);
  const letters: string[] = [];
  for (const value of values) {
    const text = String(value ?? '').trim().toUpperCase();
    if (valid.includes(text)) {
      if (!letters.includes(text)) letters.push(text);
      continue;
    }
    for (const char of text.match(/[A-Z]/g) ?? []) {
      if (valid.includes(char) && !letters.includes(char)) letters.push(char);
    }
  }
  return letters.length && letters.every((letter) => valid.includes(letter)) ? letters : [];
}

const LINK_VALUE_PATTERN = /^\s*\d*\s*[.\-:：)）]?\s*([A-Za-z])\s*$/;

function answerApiLinkAnswer(values: readonly string[]): string {
  const pairs: string[] = [];
  values.forEach((value, index) => {
    const match = LINK_VALUE_PATTERN.exec(String(value ?? ''));
    if (!match) return;
    pairs.push(`${index + 1}.${match[1].toUpperCase()}`);
  });
  return pairs.length === values.length ? pairs.join(' ') : '';
}

function answerApiLetterSequenceAnswer(question: Question, values: readonly string[]): string {
  const count = questionAnswerCount(question) || values.length;
  if (!count || values.length !== count) return '';
  const letters: string[] = [];
  for (const value of values) {
    const match = LINK_VALUE_PATTERN.exec(String(value ?? ''));
    if (!match) return '';
    letters.push(match[1].toUpperCase());
  }
  if (count === 1) return letters[0];
  return letters.map((letter, index) => `${index + 1}.${letter}`).join(' ');
}

function answerApiFillAnswer(question: Question, values: readonly string[]): string {
  const count = questionAnswerCount(question) || 1;
  const hints = (question.banked_blanks ?? []).map((blank) => String(blank?.hint ?? ''));
  if (count === 1) {
    const answer = String(values[0] ?? '').trim();
    return hints[0] ? stripGivenPrefix(hints[0], answer) : answer;
  }
  if (values.length !== count) return '';
  const parts: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const hint = index < hints.length ? hints[index] : '';
    const value = (hint ? stripGivenPrefix(hint, values[index]) : String(values[index] ?? '')).trim();
    if (!value) return '';
    parts.push(/^\d/.test(value) ? `${index + 1}. ${value}` : `${index + 1}.${value}`);
  }
  return parts.join('\n');
}

/** 逐题型标准化：任何一题不合法就返回空串，由调用方整组放弃。 */
export function answerApiQuestionAnswer(question: Question, values: readonly string[]): string {
  const cleaned = values.map((value) => String(value ?? '').trim()).filter(Boolean);
  if (!cleaned.length) return '';
  const qName = questionTypeName(question);

  if (ANSWER_API_SINGLE_CHOICE_TYPES.has(qName)) {
    return answerApiChoiceLetter(question, cleaned[0]);
  }
  if (qName === 'MULTIPLE_CHOICE') {
    return answerApiChoiceLetters(question, cleaned).join(' ');
  }
  if (qName === 'TRUE_FALSE') {
    for (const value of cleaned) {
      const letter = normalizeTrueFalse(value);
      if (letter) return letter;
    }
    return '';
  }
  if (qName === 'SORTING') {
    const letters = cleaned.map((value) => value.trim().toUpperCase());
    const valid = (question.options ?? [])
      .map((option) => String(option.letter ?? '').toUpperCase())
      .filter(Boolean);
    if (!valid.length || letters.length !== valid.length) return '';
    if (letters.some((letter) => !valid.includes(letter))) return '';
    return letters.join(' ');
  }
  if (qName === 'LINK_MATCH') {
    return answerApiLinkAnswer(cleaned);
  }
  if (qName === 'MATCHING' || qName === 'PARAGRAPH_MATCH') {
    return answerApiLetterSequenceAnswer(question, cleaned);
  }
  if (ANSWER_API_FILL_TYPES.has(qName) || qName === 'TEXT') {
    return answerApiFillAnswer(question, cleaned);
  }
  return '';
}

/** 把接口答案转成 executor 认识的格式；任一题不合法 → 整组 null。 */
export function answerApiConvert(
  questions: readonly Question[],
  values: ReadonlyArray<readonly string[]>,
): string[] | null {
  if (!questions.length || !values.length) return null;
  const slotCounts = questions.map((question) => answerApiQuestionSlots(question));
  let grouped: ReadonlyArray<readonly string[]> = values;

  if (values.length !== questions.length) {
    // 兼容 course-v3「判断并改错」双槽结构：每道 TRUE_FALSE 题对应 [T/F, 改错文本(选T为空)]
    if (
      values.length === questions.length * 2 &&
      questions.every((question) => questionTypeName(question) === 'TRUE_FALSE') &&
      isPairedTrueFalseAnswers(values)
    ) {
      grouped = questions.map((_, index) => values[index * 2]);
    } else {
      const totalSlots = slotCounts.reduce((sum, count) => sum + count, 0);
      if (totalSlots !== values.length) return null;
      const chunks: string[][] = [];
      let offset = 0;
      for (const slots of slotCounts) {
        const chunk = values.slice(offset, offset + slots);
        offset += slots;
        if (chunk.some((item) => !item.length)) return null;
        chunks.push(chunk.map((item) => item[0]));
      }
      grouped = chunks;
    }
  } else if (
    questions.length === 1 &&
    slotCounts[0] > 1 &&
    values[0].length !== slotCounts[0]
  ) {
    return null;
  }

  const converted: string[] = [];
  for (let index = 0; index < questions.length; index += 1) {
    const answer = answerApiQuestionAnswer(questions[index], grouped[index] ?? []);
    if (!answer) return null;
    converted.push(answer);
  }
  return converted;
}

/** 对齐：优先按总空数，再回退按题数；返回 `[大题下标, 转换后答案]`。 */
export function answerApiAlign(
  provider:
    | (Pick<OfficialAnswerProvider, 'answersFor' | 'peekAligned'> & {
        answersAt?: (index: number) => string[][] | null;
        cursor?: number;
        itemCount?: number;
        active?: boolean;
        abandoned?: boolean;
      })
    | null,
  questions: readonly Question[],
  groupIndex: number | null | undefined = null,
): [number, string[]] | null {
  if (!provider || !questions.length) return null;
  const questionCount = questions.length;
  const slotCount = questions.reduce((sum, question) => sum + answerApiQuestionSlots(question), 0);
  const counts = slotCount === questionCount ? [slotCount] : [slotCount, questionCount];
  if (questions.every((question) => questionTypeName(question) === 'TRUE_FALSE')) {
    counts.push(questionCount * 2);
  }
  const seen = new Set<number>();
  for (const count of counts) {
    if (count <= 0 || seen.has(count)) continue;
    seen.add(count);
    const aligned =
      groupIndex !== null && groupIndex !== undefined
        ? provider.answersFor(groupIndex, count)
        : provider.peekAligned(count);
    if (!aligned) continue;
    const [index, values] = aligned;
    const converted = answerApiConvert(questions, values);
    if (converted !== null) return [index, converted];
  }
  return null;
}

// 便于调用方识别「主观看图题」等边界
export function isAnswerApiSupportedQuestion(question: Question): boolean {
  return ANSWER_API_SUPPORTED_TYPES.has(questionTypeName(question));
}

export { openIdFromToken };
