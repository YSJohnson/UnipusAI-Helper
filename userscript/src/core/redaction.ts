/**
 * 统一纯文本脱敏模块（零外部状态依赖，供 `logger.ts` 与 `py.ts` 共用）。
 *
 * 覆盖：
 * - 完整 URL 与协议相对 URL（`//host/path?...`）的 query 与敏感 fragment；
 * - Authorization / Proxy-Authorization（Bearer / Basic / Token / Digest / TC3-HMAC-SHA256）；
 * - Cookie / Set-Cookie（支持带引号值且不跨逗号吞掉后续普通日志）；
 * - 普通与 JSON 转义引号（`\"`）下的敏感键值对（含 `x-api-key`、`x-auth-token` 等连字符键）；
 * - JWT；
 * - 精确密钥值替换（默认最小长度 6，避免短串误伤正常日志）。
 */

export const LOG_MASK = '••••';
export const LOG_JWT_MASK = '<redacted-jwt>';
export const LOG_QUERY_MASK = '?••••';
export const LOG_HASH_MASK = '#••••';
export const MIN_SECRET_REDACTION_LENGTH = 6;

const LOG_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()（）【】「」『』，。；！？、]+/gi;
const LOG_PROTO_REL_URL_RE =
  /(^|[\s'"<>()（）【】「」『』，。；！？、])(\/\/(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+)(?::\d+)?[/?#][^\s'"<>()（）【】「」『』，。；！？、]+)/gi;

const HEADER_NAMES = 'authorization|proxy-authorization|cookie|set-cookie';
const LOG_HEADER_ESCAPED_RE = new RegExp(
  `((?:^|[\\s,;{(【\\[:]))(\\\\")(${HEADER_NAMES})\\\\"(\\s*[:=]\\s*)(\\\\")((?:\\\\\\\\\\\\"|\\\\\\\\.|[^"\\\\\\r\\n])*)\\\\"`,
  'gi',
);
const LOG_HEADER_DOUBLE_QUOTED_RE = new RegExp(
  `((?:^|[\\s,;{(【\\[:]))("?)(${HEADER_NAMES})\\2(\\s*[:=]\\s*)"((?:\\\\.|[^"\\\\\\r\\n])*)"`,
  'gi',
);
const LOG_HEADER_SINGLE_QUOTED_RE = new RegExp(
  `((?:^|[\\s,;{(【\\[:]))('?)(${HEADER_NAMES})\\2(\\s*[:=]\\s*)'((?:\\\\.|[^'\\\\\\r\\n])*)'`,
  'gi',
);

const LOG_TC3_PARAM =
  `(?:(?:credential|signedheaders|signature)=[^,\\r\\n"'}\\]]+|[a-z0-9_-]+=(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|[^\\s,;"'}\\]]+))`;
const LOG_TC3_RE = new RegExp(
  `(authorization|proxy-authorization)(\\s*[:=]\\s*)(tc3-hmac-sha256\\s+)${LOG_TC3_PARAM}(?:\\s*,\\s*${LOG_TC3_PARAM})*`,
  'gi',
);

const LOG_DIGEST_PAIR = `[a-z0-9_-]+=(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|[^\\s,;"'}\\]]+)`;
const LOG_DIGEST_RE = new RegExp(
  `(authorization|proxy-authorization)(\\s*[:=]\\s*)(digest\\s+)${LOG_DIGEST_PAIR}(?:\\s*,\\s*${LOG_DIGEST_PAIR})*`,
  'gi',
);

const LOG_AUTH_VALUE_RE =
  /(authorization|proxy-authorization)(\s*[:=]\s*)((?:bearer|basic|token|digest|tc3-hmac-sha256)\s+)?[^\s,;{}"'<>}\]]+/gi;

const COOKIE_SEGMENT =
  `(?:[^,\\r\\n"'};=]+=)?(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|[^,\\r\\n"'};]+)`;
const LOG_COOKIE_VALUE_RE = new RegExp(
  `((?:set-cookie|cookie)\\s*[:=]\\s*)${COOKIE_SEGMENT}(?:\\s*;\\s*${COOKIE_SEGMENT})*`,
  'gi',
);

const LOG_BEARER_RE = /(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
// 不使用 i 标志，确保 [a-z][A-Z] 严格区分大小写，避免误伤 "basic information" 等英文词
const LOG_BASIC_RE =
  /(\b[Bb][Aa][Ss][Ii][Cc]\s+)(?=[A-Za-z0-9+/=_-]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=_-]{8,}/g;

/** quoted / unquoted / escaped / 精确键名判断共用同一份键名来源。 */
export const LOG_SECRET_KEY_NAMES =
  'app[_-]?user[_-]?id|sso[_-]?id|answer[_-]?api[_-]?open[_-]?id|open[_-]?id|access[_-]?token|refresh[_-]?token|id[_-]?token|token[_-]?full|x[_-]?auth[_-]?token|token|x[_-]?api[_-]?key|api[_-]?key|app[_-]?key|api[_-]?secret|answer[_-]?api[_-]?secret|stt[_-]?api[_-]?key|stt[_-]?tencent[_-]?app[_-]?id|stt[_-]?tencent[_-]?secret[_-]?id|stt[_-]?tencent[_-]?secret[_-]?key|tts[_-]?api[_-]?key|secret[_-]?key|csrf[_-]?token|auth|signature|sign|jsessionid|x-amz-signature|ossaccesskeyid|password|passwd';

const LOG_KV_PREFIX = `((?:^|[\\s,;?&，；{(【\\[:]))`;
const LOG_KV_ESCAPED_QUOTED_RE = new RegExp(
  `${LOG_KV_PREFIX}(\\\\")(${LOG_SECRET_KEY_NAMES})\\\\"(\\s*[:=]\\s*)(\\\\")((?:\\\\\\\\\\\\"|\\\\\\\\.|[^"\\\\\\r\\n])*)\\\\"`,
  'gi',
);
const LOG_KV_ESCAPED_UNQUOTED_RE = new RegExp(
  `${LOG_KV_PREFIX}(\\\\")(${LOG_SECRET_KEY_NAMES})\\\\"(\\s*[:=]\\s*)([^\\s,;&，；{}"'<>}\\]】）)\\\\]+)`,
  'gi',
);
const LOG_KV_DOUBLE_QUOTED_RE = new RegExp(
  `${LOG_KV_PREFIX}("?)(${LOG_SECRET_KEY_NAMES})\\2(\\s*[:=]\\s*)"((?:\\\\.|[^"\\\\\\r\\n])*)"`,
  'gi',
);
const LOG_KV_SINGLE_QUOTED_RE = new RegExp(
  `${LOG_KV_PREFIX}('?)(${LOG_SECRET_KEY_NAMES})\\2(\\s*[:=]\\s*)'((?:\\\\.|[^'\\\\\\r\\n])*)'`,
  'gi',
);
const LOG_KV_UNQUOTED_RE = new RegExp(
  `${LOG_KV_PREFIX}(["']?)(${LOG_SECRET_KEY_NAMES})\\2(\\s*[:=]\\s*)([^\\s,;&，；{}"'<>}\\]】）)]+)`,
  'gi',
);
const LOG_EXACT_KEY_RE = new RegExp(`^(?:${LOG_SECRET_KEY_NAMES}|k)$`, 'i');
const LOG_JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const LOG_SENSITIVE_HASH_RE = /[=]|token|sign|jwt|session|auth|key|••••/i;

export interface RedactTextOptions {
  mask?: string;
  queryMask?: string;
  hashMask?: string;
  jwtMask?: string;
  minSecretLength?: number;
  redactHash?: boolean;
  stripTrailingPunctuation?: boolean;
  preserveUrlTrailingPunctuation?: boolean;
  secretFirst?: boolean;
}

function redactParsedUrl(match: string, options: RedactTextOptions, protocolRelative: boolean): string {
  const preserveTrailing = options.preserveUrlTrailingPunctuation !== false;
  const trailingMatch = preserveTrailing ? /[,;]+$/.exec(match) : null;
  const suffix = trailingMatch ? trailingMatch[0] : '';
  const core = suffix ? match.slice(0, match.length - suffix.length) : match;
  const queryMask = options.queryMask ?? LOG_QUERY_MASK;
  const hashMask = options.hashMask ?? LOG_HASH_MASK;
  const redactHash = options.redactHash !== false;
  try {
    const parsed = protocolRelative ? new URL(`https:${core}`) : new URL(core);
    const scheme = parsed.protocol.replace(/:$/, '') || 'https';
    const host = protocolRelative ? parsed.host : parsed.origin && parsed.origin !== 'null' ? parsed.origin : `${scheme}://${parsed.host}`;
    const base = protocolRelative ? `//${host}` : host;
    let path = parsed.pathname || '';
    if (path.length > 64) path = `${path.slice(0, 61)}...`;
    const query = parsed.search ? queryMask : '';
    const hashIndex = core.indexOf('#');
    const rawHash = hashIndex >= 0 ? core.slice(hashIndex) : '';
    const hash = rawHash
      ? redactHash && (LOG_SENSITIVE_HASH_RE.test(rawHash) || LOG_SENSITIVE_HASH_RE.test(parsed.hash))
        ? hashMask
        : rawHash
      : '';
    return `${base}${path}${query}${hash}${suffix}`;
  } catch {
    return `<redacted-url>${suffix}`;
  }
}

function replaceExplicitSecrets(text: string, secrets: readonly string[], mask: string, minLength: number): string {
  const values = [
    ...new Set(
      secrets
        .map((secret) => String(secret ?? '').trim())
        .filter((value) => value.length >= minLength),
    ),
  ].sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) {
    out = out.split(value).join(mask);
  }
  return out;
}

/** 判断 DOM 属性名 / JSON 对象键名是否属于敏感字段（自动忽略 data-/aria- 前缀）。 */
export function isSensitiveLogKey(key: unknown): boolean {
  const normalized = String(key ?? '').trim().replace(/^(?:data|aria)-/i, '');
  return normalized ? LOG_EXACT_KEY_RE.test(normalized) : false;
}

/** 统一脱敏执行入口，支持日志与错误文本两套掩码配置。 */
export function redactText(
  text: unknown,
  secrets: readonly string[] = [],
  options: RedactTextOptions = {},
): string {
  const mask = options.mask ?? LOG_MASK;
  const jwtMask = options.jwtMask ?? LOG_JWT_MASK;
  const minSecretLength = options.minSecretLength ?? MIN_SECRET_REDACTION_LENGTH;
  let out = String(text ?? '');

  if (options.secretFirst) {
    out = replaceExplicitSecrets(out, secrets, mask, minSecretLength);
  }

  out = out.replace(LOG_URL_RE, (match) => redactParsedUrl(match, options, false));
  out = out.replace(
    LOG_PROTO_REL_URL_RE,
    (_m: string, pre: string, url: string) => `${pre}${redactParsedUrl(url, options, true)}`,
  );

  if (out.includes('\\"')) {
    out = out.replace(
      LOG_HEADER_ESCAPED_RE,
      (_m: string, pre: string, kq: string, key: string, sep: string, vq: string) =>
        `${pre}${kq}${key}${kq}${sep}${vq}${mask}${vq}`,
    );
  }
  out = out.replace(
    LOG_HEADER_DOUBLE_QUOTED_RE,
    (_m: string, pre: string, kq: string, key: string, sep: string) =>
      `${pre}${kq}${key}${kq}${sep}"${mask}"`,
  );
  out = out.replace(
    LOG_HEADER_SINGLE_QUOTED_RE,
    (_m: string, pre: string, kq: string, key: string, sep: string) =>
      `${pre}${kq}${key}${kq}${sep}'${mask}'`,
  );
  out = out.replace(LOG_TC3_RE, (_m: string, pre: string, sep: string, scheme: string) => `${pre}${sep}${scheme}${mask}`);
  out = out.replace(LOG_DIGEST_RE, (_m: string, pre: string, sep: string, scheme: string) => `${pre}${sep}${scheme}${mask}`);
  out = out.replace(LOG_AUTH_VALUE_RE, (_m: string, pre: string, sep: string, scheme = '') => `${pre}${sep}${scheme}${mask}`);
  out = out.replace(LOG_COOKIE_VALUE_RE, (_m: string, pre: string) => `${pre}${mask}`);
  out = out.replace(LOG_BEARER_RE, (_m: string, pre: string) => `${pre}${mask}`);
  out = out.replace(LOG_BASIC_RE, (_m: string, pre: string) => `${pre}${mask}`);

  if (out.includes('\\"')) {
    out = out.replace(
      LOG_KV_ESCAPED_QUOTED_RE,
      (_m: string, pre: string, kq: string, key: string, sep: string, vq: string) =>
        `${pre}${kq}${key}${kq}${sep}${vq}${mask}${vq}`,
    );
    out = out.replace(
      LOG_KV_ESCAPED_UNQUOTED_RE,
      (_m: string, pre: string, kq: string, key: string, sep: string) =>
        `${pre}${kq}${key}${kq}${sep}${mask}`,
    );
  }
  out = out.replace(
    LOG_KV_DOUBLE_QUOTED_RE,
    (_m: string, pre: string, kq: string, key: string, sep: string) =>
      `${pre}${kq}${key}${kq}${sep}"${mask}"`,
  );
  out = out.replace(
    LOG_KV_SINGLE_QUOTED_RE,
    (_m: string, pre: string, kq: string, key: string, sep: string) =>
      `${pre}${kq}${key}${kq}${sep}'${mask}'`,
  );
  out = out.replace(
    LOG_KV_UNQUOTED_RE,
    (_m: string, pre: string, kq: string, key: string, sep: string) =>
      `${pre}${kq}${key}${kq}${sep}${mask}`,
  );
  out = out.replace(LOG_JWT_RE, jwtMask);

  if (!options.secretFirst) {
    out = replaceExplicitSecrets(out, secrets, mask, minSecretLength);
  }
  return out;
}

/**
 * 日志共享脱敏入口：供 `Logger` 以及 runner / bridge / UI / 导出器等出口复用。
 */
export function redactLogText(text: unknown, secrets: readonly string[] = []): string {
  return redactText(text, secrets, {
    mask: LOG_MASK,
    queryMask: LOG_QUERY_MASK,
    hashMask: LOG_HASH_MASK,
    jwtMask: LOG_JWT_MASK,
    minSecretLength: MIN_SECRET_REDACTION_LENGTH,
    redactHash: true,
    preserveUrlTrailingPunctuation: true,
  });
}

/**
 * 错误文本脱敏入口（复用统一脱敏引擎，保留 `<redacted>` 掩码契约）。
 */
export function redactErrorText(text: unknown, secrets: readonly string[] = []): string {
  return redactText(text, secrets, {
    mask: '<redacted>',
    queryMask: '?<redacted>',
    hashMask: '#<redacted>',
    jwtMask: '<redacted-jwt>',
    minSecretLength: MIN_SECRET_REDACTION_LENGTH,
    redactHash: false,
    preserveUrlTrailingPunctuation: false,
    secretFirst: true,
  });
}
