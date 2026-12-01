/**
 * 登录态 / JWT / openId 工具。
 *
 * Python 侧从 Selenium cookie 读取；油猴侧直接读 `document.cookie` 与 `localStorage`
 * （`__token` 旧格式 > `PORTAL_STATE_PERSISTENT` > cookie）。
 */

import { base64UrlDecode } from '../core/crypto';
import { getPageWindow } from '../core/gm';

export const HEX32_PATTERN = /^[0-9a-fA-F]{32}$/;
export const PLACEHOLDER_OPEN_ID = '0'.repeat(32);
const COOKIE_NAME = 'jwt';
const LEGACY_STORAGE_KEY = '__token';
const PORTAL_STORAGE_KEY = 'PORTAL_STATE_PERSISTENT';
const LEGACY_KEYS = ['rt', 'jwt', 'rtExpire', 'jwtExpire'] as const;

type AnyRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is AnyRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeUnquote(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // Python `unquote` 对错误的 `%` 序列容错（保留原样），这里同样不抛
    return text;
  }
}

function readStorageJson(storage: Storage | null, key: string): AnyRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStorageJson(storage: Storage | null, key: string, value: unknown): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式/配额受限时静默失败
  }
}

function storageOf(win: (Window & typeof globalThis) | null): Storage | null {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
}

export interface AuthTokenParts {
  /** 旧版 `{rt,jwt,rtExpire,jwtExpire}` 整体态（紧凑 JSON），否则 null。 */
  legacy: string | null;
  jwt: string | null;
}

/**
 * `_parse_auth_token`：支持字符串 / JSON 字符串 / 对象 / 带引号字符串 / `Bearer `。
 * 返回 `[legacyJson, jwt]`。
 */
export function parseAuthToken(raw: unknown): [string | null, string | null] {
  let parsed: AnyRecord | null = isPlainObject(raw) ? raw : null;
  let token = parsed !== null ? '' : String(raw ?? '').trim();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (parsed !== null || !token) break;
    let decoded: unknown;
    try {
      decoded = JSON.parse(token);
    } catch {
      if (token.length >= 2 && token[0] === token[token.length - 1] && ['"', "'"].includes(token[0])) {
        token = token.slice(1, -1).trim();
        continue;
      }
      break;
    }
    if (typeof decoded === 'string') {
      token = decoded.trim();
    } else if (isPlainObject(decoded)) {
      parsed = decoded;
    } else {
      break;
    }
  }

  if (parsed !== null) {
    const tokenInfo = isPlainObject(parsed.tokenInfo) ? parsed.tokenInfo : {};
    let jwt = parsed.jwt || parsed.Authorization;
    if (!jwt && tokenInfo.jwt) jwt = tokenInfo.jwt;
    if (typeof jwt === 'string' && jwt.toLowerCase().startsWith('bearer ')) {
      jwt = jwt.slice(7).trim();
    }
    if (typeof jwt !== 'string' || jwt.split('.').length !== 3) {
      return [null, null];
    }
    const hasLegacyShape = LEGACY_KEYS.every((key) => key in parsed);
    return [hasLegacyShape ? JSON.stringify(parsed) : null, jwt];
  }

  if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7).trim();
  if (token.split('.').length === 3 && token.split('.').every(Boolean)) {
    return [null, token];
  }
  return [null, null];
}

function portalJwt(portal: AnyRecord | null): string {
  if (!portal) return '';
  const authorization = portal.Authorization;
  if (typeof authorization === 'string' && authorization) return authorization;
  const tokenInfo = isPlainObject(portal.tokenInfo) ? portal.tokenInfo : {};
  const jwt = tokenInfo.jwt;
  return typeof jwt === 'string' ? jwt : '';
}

function legacyJwt(legacy: AnyRecord | null): string {
  if (!legacy) return '';
  return typeof legacy.jwt === 'string' ? legacy.jwt : '';
}

export function readCookieValue(win: (Window & typeof globalThis) | null, name: string): string {
  try {
    const cookie = win?.document?.cookie ?? '';
    for (const part of cookie.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      if (part.slice(0, index).trim() !== name) continue;
      let value = part.slice(index + 1).trim();
      value = safeUnquote(value);
      if (value.length >= 2 && value[0] === value[value.length - 1] && ['"', "'"].includes(value[0])) {
        value = value.slice(1, -1);
      }
      return value;
    }
  } catch {
    return '';
  }
  return '';
}

/** 当前实时 JWT：`__token` > `PORTAL_STATE_PERSISTENT` > `jwt` cookie。 */
export function readLiveToken(win?: (Window & typeof globalThis) | null): string {
  const target = win === undefined ? getPageWindow() : win;
  const storage = storageOf(target);
  const legacy = readStorageJson(storage, LEGACY_STORAGE_KEY);
  const portal = readStorageJson(storage, PORTAL_STORAGE_KEY);
  return legacyJwt(legacy) || portalJwt(portal) || readCookieValue(target, COOKIE_NAME);
}

export interface AuthState {
  jwt: string;
  source: 'legacy' | 'portal' | 'cookie' | 'configured' | 'configured-legacy' | 'none';
  hasLegacy: boolean;
  hasPortal: boolean;
}

/**
 * `_sync_auth_state` 的移植：读取实时登录态、回写 portal/cookie、必要时导入配置 token。
 */
export function syncAuthState(
  win?: (Window & typeof globalThis) | null,
  configToken?: unknown,
): AuthState {
  const target = win === undefined ? getPageWindow() : win;
  const storage = storageOf(target);
  const [configuredLegacy, configuredJwt] = parseAuthToken(configToken);
  let legacy = readStorageJson(storage, LEGACY_STORAGE_KEY);
  const portal = readStorageJson(storage, PORTAL_STORAGE_KEY) ?? {};
  const cookieJwt = readCookieValue(target, COOKIE_NAME);

  const liveJwt = legacyJwt(legacy);
  const savedPortalJwt = portalJwt(portal);
  const existingJwt = liveJwt || savedPortalJwt || cookieJwt || '';
  let jwt = existingJwt || configuredJwt || '';
  let source: AuthState['source'] = liveJwt
    ? 'legacy'
    : savedPortalJwt
      ? 'portal'
      : cookieJwt
        ? 'cookie'
        : configuredJwt
          ? 'configured'
          : 'none';

  if (!existingJwt && configuredLegacy) {
    try {
      const parsed = JSON.parse(configuredLegacy) as unknown;
      if (isPlainObject(parsed)) {
        legacy = parsed;
        if (typeof parsed.jwt === 'string') jwt = parsed.jwt || jwt;
        source = 'configured-legacy';
        writeStorageJson(storage, LEGACY_STORAGE_KEY, parsed);
      }
    } catch {
      // 配置里的 legacy JSON 坏了就忽略
    }
  }

  if (jwt) {
    if (!savedPortalJwt) {
      const tokenInfo = isPlainObject(portal.tokenInfo) ? { ...portal.tokenInfo } : {};
      portal.Authorization = jwt;
      tokenInfo.jwt = jwt;
      portal.tokenInfo = tokenInfo;
      writeStorageJson(storage, PORTAL_STORAGE_KEY, portal);
    }
    if (!cookieJwt) {
      try {
        if (target?.document) {
          target.document.cookie = `${COOKIE_NAME}=${jwt}; domain=.unipus.cn; path=/; Secure; SameSite=None`;
        }
      } catch {
        // document.cookie 写入失败不影响主流程
      }
    }
  }

  return {
    jwt,
    source,
    hasLegacy: Boolean(legacy && typeof legacy.jwt === 'string' && legacy.jwt),
    hasPortal: Boolean(portal.Authorization || (isPlainObject(portal.tokenInfo) && portal.tokenInfo.jwt)),
  };
}

/** 解码 JWT payload（base64url → UTF-8 JSON）；任何异常返回 null。 */
export function decodeJwtPayload(token: string): AnyRecord | null {
  const parts = String(token ?? '').split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const bytes = base64UrlDecode(parts[1]);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * `open_id_from_token`：先 unquote、剥 `Bearer `，再解 payload，
 * 依次查 `openId` / `open_id` / `openid` / `openID`。
 */
export function openIdFromToken(token: unknown): string | null {
  let text = safeUnquote(String(token ?? '').trim());
  if (text.toLowerCase().startsWith('bearer ')) text = text.slice(7).trim();
  const parts = text.split('.');
  if (parts.length < 2) return null;
  const claims = decodeJwtPayload(text);
  if (!claims) return null;
  for (const key of ['openId', 'open_id', 'openid', 'openID']) {
    const value = claims[key];
    if (isValidOpenId(value)) return String(value).trim();
  }
  return null;
}

/** 从 `document.cookie` 的 `jwt` 里解 openId。 */
export function readOpenIdFromCookie(
  doc?: Document | null,
): string | null {
  const cookie =
    doc !== undefined ? String(doc?.cookie ?? '') : String(typeof document !== 'undefined' ? document.cookie : '');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== COOKIE_NAME) continue;
    const value = safeUnquote(part.slice(index + 1).trim());
    return openIdFromToken(value);
  }
  return null;
}

export function isValidOpenId(value: unknown): boolean {
  return typeof value === 'string' && HEX32_PATTERN.test(value.trim());
}

/** 合法值 trim 后原样返回；否则占位 `0`*32。 */
export function normalizeOpenId(value: unknown): string {
  const text = String(value ?? '').trim();
  return isValidOpenId(text) ? text : PLACEHOLDER_OPEN_ID;
}

/** 日志用：只保留前 4 位。 */
export function maskOpenId(value: unknown): string {
  const text = String(value ?? '');
  if (!text) return '(空)';
  return text.length > 4 ? `${text.slice(0, 4)}…` : '…';
}
