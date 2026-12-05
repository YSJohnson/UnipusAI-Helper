import { beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';

import {
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  hexToBytes,
  hmacSha256,
  sha256,
  utf8Encode,
} from '../src/core/crypto';
import { md5Hex, pythonRound, quoteWithSafe, redactErrorText } from '../src/core/py';
import {
  AnswerCache,
  AnswerApiError,
  ANSWER_API_ITEM_KINDS,
  ANSWER_API_SUPPORTED_TYPES,
  buildCourseNodeIndex,
  buildToken,
  childAnswers,
  CODE_MESSAGES,
  decryptAnswers,
  DEFAULT_HOST,
  DEFAULT_SECRET,
  extractLexicalPlainText,
  fetchAnswers,
  fetchCourseNodeIndex,
  findCourseSectionNode,
  flattenItems,
  gmAnswerTransport,
  isObjectiveAnswers,
  ISSUER,
  OfficialAnswerProvider,
  parsePlayerUrl,
  PLACEHOLDER_OPEN_ID,
  todayStamp,
  validateAnswerApiHost,
  answerApiAlign,
  answerApiConvert,
  answerApiQuestionAnswer,
  answerApiQuestionSlots,
  type AnswerTransport,
  type AnswerTransportRequest,
} from '../src/api/answerApi';
import {
  isValidOpenId,
  maskOpenId,
  normalizeOpenId,
  openIdFromToken,
  parseAuthToken,
  readLiveToken,
  readOpenIdFromCookie,
  syncAuthState,
} from '../src/api/token';
import { QuestionType, type Question } from '../src/types/models';
import { resetGmMemoryForTest, setGmAdapterForTest, type GmAdapter } from '../src/core/gm';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

function decodeJsonPart(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(part))) as Record<string, unknown>;
}

function makeJwtLike(claims: Record<string, unknown>): string {
  const header = base64UrlEncode(utf8Encode(JSON.stringify({ alg: 'none', typ: 'JWT' })));
  const payload = base64UrlEncode(utf8Encode(JSON.stringify(claims)));
  return `${header}.${payload}.sig`;
}

function encryptItems(items: unknown[], k: string): string {
  const bytes = utf8Encode(JSON.stringify(items));
  const padded = new Uint8Array(Math.ceil(bytes.length / 16) * 16 || 16);
  padded.set(bytes);
  const key = utf8Encode(`1a2b3c4d${k}`);
  return `unipus.${bytesToHex(aes128EcbEncrypt(padded, key))}`;
}

function createMemoryStorage() {
  const map = new Map<string, unknown>();
  return {
    map,
    get<T>(key: string, fallback: T): T {
      if (!map.has(key)) return fallback;
      return JSON.parse(JSON.stringify(map.get(key))) as T;
    },
    set(key: string, value: unknown): void {
      map.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

interface FakeResponse {
  status: number;
  body?: unknown;
  text?: string;
  finalUrl?: string;
  error?: Error;
}

function createTransport(responses: FakeResponse[]) {
  const calls: AnswerTransportRequest[] = [];
  const transport: AnswerTransport = async (request) => {
    calls.push(request);
    const response = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (response.error) throw response.error;
    return {
      status: response.status,
      text: response.text ?? JSON.stringify(response.body ?? {}),
      finalUrl: response.finalUrl,
      json: response.body === undefined ? undefined : () => response.body,
    };
  };
  return { calls, transport };
}

function question(partial: Partial<Question> & { q_type: QuestionType | string }): Question {
  return {
    number: 1,
    text: '',
    ...partial,
  };
}

const K = todayStamp();
const DOC_URL =
  'https://ucontent.unipus.cn/_explorationpc_default/pc.html?courseResourceId=1#/course-v2:8201507b701ee6b+nhce_v4_rw_2+20230116/courseware/unit1/6629e3aae0010bf';

const SIMPLE_ITEMS = [
  { answer: JSON.stringify({ children: [{ answers: ['D'] }, { answers: ['C'] }] }) },
  { answer: JSON.stringify({ children: [{ answers: ['B'] }] }) },
];

// --------------------------------------------------------------------------- //
// crypto vectors
// --------------------------------------------------------------------------- //

describe('crypto primitives', () => {
  it('AES-128-ECB matches the FIPS-197 vector and round-trips', () => {
    const key = hexToBytes('000102030405060708090a0b0c0d0e0f');
    const plain = hexToBytes('00112233445566778899aabbccddeeff');
    const cipher = aes128EcbEncrypt(plain, key);
    expect(bytesToHex(cipher)).toBe('69c4e0d86a7b0430d8cdb78070b4c55a');
    expect(bytesToHex(aes128EcbDecrypt(cipher, key))).toBe(bytesToHex(plain));
    expect(() => aes128EcbEncrypt(new Uint8Array(15), key)).toThrow(/multiple of 16/);
    expect(() => aes128EcbDecrypt(new Uint8Array(16), new Uint8Array(15))).toThrow(/16 bytes/);
  });

  it('SHA-256 and HMAC-SHA256 match RFC vectors', () => {
    expect(bytesToHex(sha256(utf8Encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(bytesToHex(hmacSha256(utf8Encode('Jefe'), utf8Encode('what do ya want for nothing?')))).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('base64url and hex helpers round-trip', () => {
    const bytes = utf8Encode('hello?~汉');
    const encoded = base64UrlEncode(bytes);
    expect(encoded).not.toContain('=');
    expect(bytesToHex(base64UrlDecode(encoded))).toBe(bytesToHex(bytes));
    expect(bytesToHex(base64UrlDecode(`${encoded}=`))).toBe(bytesToHex(bytes));
    expect(bytesToHex(hexToBytes('00ff10'))).toBe('00ff10');
    // P2-11：对齐 Python `bytes.fromhex`，容忍空白字符
    expect(bytesToHex(hexToBytes('00 ff 10'))).toBe('00ff10');
    expect(bytesToHex(hexToBytes(' 00ff10\n'))).toBe('00ff10');
    expect(() => hexToBytes('abc')).toThrow();
    expect(() => hexToBytes('zz')).toThrow();
  });

  it('MD5 matches standard vectors', () => {
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5Hex('The quick brown fox jumps over the lazy dog')).toBe(
      '9e107d9d372bb6826bd81d3542a419d6',
    );
  });

  it('pythonRound is half-to-even and quoteWithSafe keeps custom safe chars', () => {
    expect(pythonRound(0.5)).toBe(0);
    expect(pythonRound(1.5)).toBe(2);
    expect(pythonRound(2.5)).toBe(2);
    expect(pythonRound(-0.5)).toBe(0);
    expect(pythonRound(-1.5)).toBe(-2);
    expect(pythonRound(2.675, 2)).toBe(2.67);
    expect(pythonRound(0.125, 2)).toBe(0.12);
    expect(pythonRound(1.005, 2)).toBe(1);
    expect(pythonRound(85.46, 1)).toBe(85.5);
    expect(pythonRound(1234, -2)).toBe(1200);

    expect(quoteWithSafe('course-v2:abc+def/ghi jkl', ':-_.+')).toBe(
      'course-v2:abc+def%2Fghi%20jkl',
    );
    expect(quoteWithSafe('汉字', '')).toBe('%E6%B1%89%E5%AD%97');
    expect(quoteWithSafe('6629e3aae0010bf', '-_')).toBe('6629e3aae0010bf');
  });

  it('redactErrorText masks secrets, URL queries and JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJvcGVuSWQiOiJ4In0.sig';
    const text = redactErrorText(
      `ConnectionError: https://proxy.test/path?token=abc SECRET123 ${jwt}`,
      ['SECRET123'],
    );
    expect(text).toContain('https://proxy.test/path?<redacted>');
    expect(text).toContain('<redacted>');
    expect(text).toContain('<redacted-jwt>');
    expect(text).not.toContain('SECRET123');
    expect(text).not.toContain('token=abc');
    const long = redactErrorText(`bad https://x.test/${'a'.repeat(100)}`);
    expect(long).toContain(`/${'a'.repeat(60)}...`);
  });
});

// --------------------------------------------------------------------------- //
// JWT / token
// --------------------------------------------------------------------------- //

describe('buildToken & openId helpers', () => {
  it('builds the exact three-part HS256 token', () => {
    const token = buildToken(PLACEHOLDER_OPEN_ID, { now: 1700000000.123 });
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    parts.forEach((part) => expect(part.length).toBeGreaterThan(0));

    expect(decodeJsonPart(parts[0])).toEqual({ typ: 'JWT', alg: 'HS256' });
    const payload = decodeJsonPart(parts[1]);
    expect(payload.open_id).toBe(PLACEHOLDER_OPEN_ID);
    expect(payload.iss).toBe(ISSUER);
    expect(payload.name).toBe('');
    expect(payload.email).toBe('');
    expect(payload.administrator).toBe(false);
    expect(payload.aud).toBe('edx.unipus.cn');
    expect(payload.exp).toBe(1700000000123 + 31536000000);

    const expectedSignature = base64UrlEncode(
      hmacSha256(utf8Encode(DEFAULT_SECRET), utf8Encode(`${parts[0]}.${parts[1]}`)),
    );
    expect(parts[2]).toBe(expectedSignature);
  });

  it('honours custom secret/issuer/expiry and rejects empty secret', () => {
    const token = buildToken('A'.repeat(32), {
      secret: 'custom-secret',
      issuer: 'issuer-x',
      expiresMs: 1000,
      now: 10,
    });
    const payload = decodeJsonPart(token.split('.')[1]);
    expect(payload.iss).toBe('issuer-x');
    expect(payload.exp).toBe(11000);
    expect(payload.open_id).toBe('A'.repeat(32));
    expect(token.split('.')[2]).not.toBe(buildToken('A'.repeat(32), { now: 10 }).split('.')[2]);
    expect(() => buildToken(PLACEHOLDER_OPEN_ID, { secret: '' })).toThrow('答案接口签名密钥为空');
  });

  it('normalizes every illegal openId to the placeholder', () => {
    const invalid = ['', '   ', null, undefined, 'unknown', 'a'.repeat(31), 'a'.repeat(33), 'z'.repeat(32), 123];
    for (const value of invalid) {
      const payload = decodeJsonPart(buildToken(value as unknown as string).split('.')[1]);
      expect(payload.open_id).toBe(PLACEHOLDER_OPEN_ID);
    }
    const valid = buildToken(`  ${'F'.repeat(32)}  `);
    expect(decodeJsonPart(valid.split('.')[1]).open_id).toBe('F'.repeat(32));
  });

  it('openId utility functions follow the contract', () => {
    expect(isValidOpenId(` ${'a'.repeat(32)} `)).toBe(true);
    expect(isValidOpenId('g'.repeat(32))).toBe(false);
    expect(normalizeOpenId('b'.repeat(32))).toBe('b'.repeat(32));
    expect(normalizeOpenId('bad')).toBe(PLACEHOLDER_OPEN_ID);
    expect(maskOpenId('')).toBe('(空)');
    expect(maskOpenId('abcd')).toBe('…');
    expect(maskOpenId('abcdefgh')).toBe('abcd…');
  });

  it('extracts openId from JWT payloads, Bearer and URL-encoded values', () => {
    const token = makeJwtLike({ openId: 'a'.repeat(32) });
    expect(openIdFromToken(token)).toBe('a'.repeat(32));
    expect(openIdFromToken(`Bearer ${token}`)).toBe('a'.repeat(32));
    expect(openIdFromToken(encodeURIComponent(token))).toBe('a'.repeat(32));
    expect(openIdFromToken(makeJwtLike({ open_id: 'b'.repeat(32) }))).toBe('b'.repeat(32));
    expect(openIdFromToken(makeJwtLike({ openid: 'c'.repeat(32) }))).toBe('c'.repeat(32));
    expect(openIdFromToken(makeJwtLike({ openID: 'd'.repeat(32) }))).toBe('d'.repeat(32));
    expect(openIdFromToken(makeJwtLike({ sub: 'e'.repeat(32) }))).toBeNull();
    expect(openIdFromToken('not-a-jwt')).toBeNull();
    expect(openIdFromToken('a.b')).toBeNull();
    expect(openIdFromToken('%%%')).toBeNull();
    expect(openIdFromToken(makeJwtLike({ openId: 'short' }))).toBeNull();
  });

  it('reads openId from the jwt cookie', () => {
    const token = makeJwtLike({ openId: 'f'.repeat(32) });
    const doc = { cookie: `a=1; jwt=${token}; b=2` } as Document;
    expect(readOpenIdFromCookie(doc)).toBe('f'.repeat(32));
    expect(readOpenIdFromCookie({ cookie: 'jwt=garbage' } as Document)).toBeNull();
    expect(readOpenIdFromCookie({ cookie: '' } as Document)).toBeNull();
  });

  it('parseAuthToken accepts strings, JSON strings, objects and legacy shape', () => {
    const token = makeJwtLike({ openId: 'a'.repeat(32) });
    expect(parseAuthToken(token)).toEqual([null, token]);
    expect(parseAuthToken(`Bearer ${token}`)).toEqual([null, token]);
    expect(parseAuthToken(JSON.stringify(token))).toEqual([null, token]);
    expect(parseAuthToken(JSON.stringify({ Authorization: `Bearer ${token}` }))).toEqual([null, token]);
    expect(parseAuthToken({ tokenInfo: { jwt: token } })).toEqual([null, token]);
    expect(parseAuthToken({ jwt: 'bad' })).toEqual([null, null]);
    expect(parseAuthToken('')).toEqual([null, null]);
    expect(parseAuthToken(null)).toEqual([null, null]);

    const legacy = { rt: 'r', jwt: token, rtExpire: 1, jwtExpire: 2 };
    const [legacyJson, legacyJwt] = parseAuthToken(legacy);
    expect(legacyJwt).toBe(token);
    expect(JSON.parse(legacyJson as string)).toEqual(legacy);
  });
});

describe('live auth state', () => {
  function fakeWindow(): Window & typeof globalThis {
    const storage = new Map<string, string>();
    let cookie = '';
    const localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => storage.clear(),
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() {
        return storage.size;
      },
    } as Storage;
    const document = {
      get cookie() {
        return cookie;
      },
      set cookie(value: string) {
        cookie = value;
      },
    } as unknown as Document;
    return { localStorage, document } as unknown as Window & typeof globalThis;
  }

  it('reads legacy > portal and syncs configured JWT/legacy tokens', () => {
    const token = makeJwtLike({ openId: 'a'.repeat(32) });
    const win = fakeWindow();

    win.localStorage.setItem(
      '__token',
      JSON.stringify({ rt: 'r', jwt: token, rtExpire: 1, jwtExpire: 2 }),
    );
    expect(readLiveToken(win)).toBe(token);
    const legacyState = syncAuthState(win);
    expect(legacyState).toMatchObject({ jwt: token, source: 'legacy', hasLegacy: true });
    expect(win.document.cookie).toContain(`jwt=${token}`);

    win.localStorage.clear();
    win.document.cookie = '';
    win.localStorage.setItem(
      'PORTAL_STATE_PERSISTENT',
      JSON.stringify({ Authorization: token }),
    );
    expect(readLiveToken(win)).toBe(token);
    expect(syncAuthState(win).source).toBe('portal');

    win.localStorage.clear();
    win.document.cookie = '';
    const configured = syncAuthState(win, token);
    expect(configured).toMatchObject({ jwt: token, source: 'configured' });
    expect(readLiveToken(win)).toBe(token);

    win.localStorage.clear();
    win.document.cookie = '';
    const configuredLegacy = syncAuthState(
      win,
      JSON.stringify({ rt: 'r', jwt: token, rtExpire: 1, jwtExpire: 2 }),
    );
    expect(configuredLegacy.source).toBe('configured-legacy');
    expect(win.localStorage.getItem('__token')).toContain(token);
    expect(syncAuthState(win).source).toBe('legacy');
  });
});

// --------------------------------------------------------------------------- //
// URL parsing / host validation
// --------------------------------------------------------------------------- //

describe('parsePlayerUrl', () => {
  it('parses the documented player URL', () => {
    expect(parsePlayerUrl(DOC_URL)).toEqual([
      'course-v2:8201507b701ee6b+nhce_v4_rw_2+20230116',
      '6629e3aae0010bf',
    ]);
  });

  it('accepts uppercase hex and single hex segment', () => {
    expect(
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html#/course-v2:abc/6629E3AAE0010BF'),
    ).toEqual(['course-v2:abc', '6629E3AAE0010BF']);
  });

  it('falls back to query keys and lets fragment win', () => {
    expect(
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html?courseInstanceId=course-v2%3Ax#/task/abcdef123456'),
    ).toEqual(['course-v2:x', 'abcdef123456']);
    expect(
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html?course_instance_id=course-v2%3Ay#/abcdef123456'),
    ).toEqual(['course-v2:y', 'abcdef123456']);
    expect(
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html?courseId=course-v2%3Az#/abcdef123456'),
    ).toEqual(['course-v2:z', 'abcdef123456']);
    expect(
      parsePlayerUrl(
        'https://ucontent.unipus.cn/pc.html?courseInstanceId=course-v2%3Aquery#/course-v2:frag/abcdef123456',
      ),
    ).toEqual(['course-v2:frag', 'abcdef123456']);
    expect(() =>
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html?courseId=v2%3Aabc#/abcdef123456'),
    ).toThrow(/课程实例/);
  });

  it('strips a trailing query inside the fragment', () => {
    expect(parsePlayerUrl(`${DOC_URL}?autoplay=1`)[1]).toBe('6629e3aae0010bf');
  });

  it('falls back to courseware nodes and rejects missing pieces', () => {
    expect(
      parsePlayerUrl('https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/a1task/b2task'),
    ).toEqual(['course-v2:abc', 'b2task']);
    expect(() => parsePlayerUrl('https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/unit1')).toThrow(
      /taskId/,
    );
    expect(() => parsePlayerUrl('https://ucontent.unipus.cn/pc.html#/abcdef123456')).toThrow(/课程实例/);
    expect(() => parsePlayerUrl('')).toThrow('播放器地址为空');
    expect(() => parsePlayerUrl(null as unknown as string)).toThrow('播放器地址为空');
  });
});

describe('validateAnswerApiHost', () => {
  it('normalizes valid hosts and ports', () => {
    expect(validateAnswerApiHost('https://ucontent.unipus.cn/')).toBe('https://ucontent.unipus.cn');
    expect(validateAnswerApiHost('https://Proxy.Example.com:8443/')).toBe(
      'https://proxy.example.com:8443',
    );
    expect(validateAnswerApiHost(' https://example.com. ')).toBe('https://example.com');
    expect(validateAnswerApiHost('https://ucontent.unipus.cn', { restrictToUnipus: true })).toBe(
      'https://ucontent.unipus.cn',
    );
    expect(validateAnswerApiHost('https://unipus.cn', { restrictToUnipus: true })).toBe(
      'https://unipus.cn',
    );
  });

  it('rejects dangerous inputs with the documented messages', () => {
    expect(() => validateAnswerApiHost(123)).toThrow('答案接口地址必须是字符串');
    expect(() => validateAnswerApiHost('')).toThrow('答案接口地址为空');
    expect(() => validateAnswerApiHost('https://bad host.test')).toThrow(/非法控制或空白字符/);
    expect(() => validateAnswerApiHost('https://example.test\r\nX-Inject: 1')).toThrow(/非法控制或空白字符/);
    expect(() => validateAnswerApiHost('http://example.test')).toThrow(/https/);
    expect(() => validateAnswerApiHost('https://user:pass@example.test')).toThrow(/内嵌凭据/);
    expect(() => validateAnswerApiHost('https://example.test/?a=1')).toThrow(/查询串或片段/);
    expect(() => validateAnswerApiHost('https://example.test/#x')).toThrow(/查询串或片段/);
    expect(() => validateAnswerApiHost('https://example.test/api')).toThrow(/自定义路径/);
    expect(() => validateAnswerApiHost('https:///')).toThrow(/缺少主机名/);
    expect(() => validateAnswerApiHost('https://example.test:abc/')).toThrow(/端口无效/);
    expect(() => validateAnswerApiHost('https://example.test:70000/')).toThrow(/端口超出合法范围/);
    expect(() => validateAnswerApiHost('https://bad_host.test')).toThrow(/主机名包含非法字符/);
    expect(() => validateAnswerApiHost('https://127.0.0.1', { restrictToUnipus: true })).toThrow(
      /IP 地址/,
    );
    expect(() => validateAnswerApiHost('https://example.com', { restrictToUnipus: true })).toThrow(
      /\*\.unipus\.cn/,
    );
    expect(validateAnswerApiHost('https://127.0.0.1')).toBe('https://127.0.0.1');
    expect(validateAnswerApiHost('https://[::1]:8443/')).toBe('https://[::1]:8443');
    expect(() => validateAnswerApiHost('https://[a:b]/')).toThrow(/主机名包含非法字符/);
  });
});

// --------------------------------------------------------------------------- //
// decrypt / child answers
// --------------------------------------------------------------------------- //

describe('decryptAnswers', () => {
  it('decrypts zero-padded JSON arrays and filters non-objects', () => {
    const items = [{ id: 1, answer: '{"children":[]}' }, 'x', 3, { id: 2 }];
    expect(decryptAnswers(encryptItems(items, K), K)).toEqual([{ id: 1, answer: '{"children":[]}' }, { id: 2 }]);
    expect(decryptAnswers(encryptItems([], K, ), K)).toEqual([]);
  });

  it('reports every documented failure with its exact message', () => {
    expect(() => decryptAnswers('abc', K)).toThrow('答案密文格式不正确（缺少 unipus. 前缀）');
    expect(() => decryptAnswers('unipus.abcd', '')).toThrow(/密钥长度异常/);
    expect(() => decryptAnswers('unipus.abcd', '2026')).toThrow(/密钥长度异常/);
    expect(() => decryptAnswers('unipus.abcd', '202611251')).toThrow(/密钥长度异常/);
    expect(() => decryptAnswers('unipus.zz', K)).toThrow('答案密文不是合法 hex');
    expect(() => decryptAnswers('unipus.abcd', K)).toThrow(/整数倍/);
    const key = utf8Encode(`1a2b3c4d${K}`);
    for (const plain of ['not-json', '{"a":1}']) {
      const bytes = utf8Encode(plain);
      const padded = new Uint8Array(Math.ceil(bytes.length / 16) * 16);
      padded.set(bytes);
      const data = `unipus.${bytesToHex(aes128EcbEncrypt(padded, key))}`;
      expect(() => decryptAnswers(data, K)).toThrow(
        plain === 'not-json' ? /合法 JSON/ : '答案明文不是数组',
      );
    }
  });
});

describe('childAnswers / flattenItems / isObjectiveAnswers', () => {
  const encode = (payload: unknown) => ({ answer: JSON.stringify(payload) });

  it('handles double encoding, dict payload and missing children', () => {
    expect(childAnswers(encode({ children: [{ answers: ['D'] }, { answers: ['C', ' D '] }] }))).toEqual([
      ['D'],
      ['C', 'D'],
    ]);
    expect(childAnswers({ answer: { children: [{ answers: '  x  ' }] } })).toEqual([['x']]);
    expect(childAnswers(encode({ children: [{ answers: null }] }))).toEqual([[]]);
    expect(childAnswers(encode({}))).toEqual([]);
    expect(childAnswers(encode({ children: 'x' }))).toBeNull();
    expect(childAnswers(encode({ children: [1, 2] }))).toBeNull();
    expect(childAnswers(encode({ children: 3 }))).toBeNull();
    for (const raw of ['null', '[1,2]', '3', '"text"', 'true']) {
      expect(childAnswers({ answer: raw })).toBeNull();
    }
    expect(childAnswers({ answer: '' })).toEqual([]);
    expect(childAnswers({})).toEqual([]);
    expect(childAnswers({ answer: '{bad' })).toBeNull();
    expect(childAnswers(null)).toBeNull();
    expect(childAnswers('x')).toBeNull();
  });

  it('handles scalar and mixed answer values', () => {
    expect(childAnswers(encode({ children: [{ answers: 5 }] }))).toEqual([['5']]);
    expect(childAnswers(encode({ children: [{ answers: '   ' }] }))).toEqual([[]]);
    expect(childAnswers(encode({ children: [{ answers: ['a', null, '  ', 2] }] }))).toEqual([['a', '2']]);
    expect(childAnswers(encode({ children: [{ answers: [''] }] }))).toEqual([[]]);
  });

  it('flattens by child and skips broken top-level items', () => {
    const items = [
      encode({ children: [{ answers: ['D'] }, { answers: [] }] }),
      { answer: 'null' } as never,
      encode({ children: [{ answers: ['A', 'B'] }] }),
    ];
    expect(flattenItems(items)).toEqual(['D', null, 'A']);
    expect(flattenItems([])).toEqual([]);
    expect(flattenItems(null)).toEqual([]);
    expect(isObjectiveAnswers([['A'], ['B']])).toBe(true);
    expect(isObjectiveAnswers([['A'], []])).toBe(false);
    expect(isObjectiveAnswers([])).toBe(false);
    expect(isObjectiveAnswers(null)).toBe(false);
  });
});

// --------------------------------------------------------------------------- //
// cache
// --------------------------------------------------------------------------- //

describe('AnswerCache', () => {
  it('hits on the same k, misses on a different k and defaults to today stamp', () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage });
    cache.put('course-v2:a', 'abcdef123456', { k: K, items: [{ answer: '1' }] });
    expect(cache.get('course-v2:a', 'abcdef123456', { k: K })?.items).toHaveLength(1);
    expect(cache.get('course-v2:a', 'abcdef123456', { k: '20000101' })).toBeNull();
    expect(cache.get('course-v2:a', 'abcdef123456')).not.toBeNull();
    expect(cache.get('other', 'abcdef123456', { k: K })).toBeNull();
    expect(cache.version).toBe(1);
  });

  it('treats corrupted / wrong-version / empty data as a miss but recovers on write', () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage });
    storage.set('unipus.answerCache.v1', { version: 999, entries: {} });
    expect(cache.get('a', 'b')).toBeNull();
    cache.put('a', 'b', { k: K, items: [{ answer: 'x' }] });
    expect(cache.get('a', 'b', { k: K })).not.toBeNull();

    for (const bad of [{ version: 1, entries: [] }, [], { version: 1, entries: { 'a|b': 'x' } }]) {
      storage.set('unipus.answerCache.v1', bad);
      expect(cache.get('a', 'b')).toBeNull();
    }
    storage.set('unipus.answerCache.v1', {
      version: 1,
      entries: { 'a|b': { k: K, ts: 1, items: [] } },
    });
    expect(cache.get('a', 'b', { k: K })).toBeNull();
  });

  it('is a no-op when disabled', () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage, enabled: false });
    cache.put('a', 'b', { k: K, items: [{ answer: 'x' }] });
    expect(cache.get('a', 'b', { k: K })).toBeNull();
    expect(storage.map.size).toBe(0);
    expect(cache.clear()).toBe(false);
    expect(storage.map.size).toBe(0);
  });

  it('clear keeps an empty versioned structure', () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage });
    cache.put('a', 'b', { k: K, items: [{ answer: 'x' }] });
    expect(cache.clear()).toBe(true);
    expect(storage.map.get('unipus.answerCache.v1')).toEqual({ version: 1, entries: {} });
    expect(cache.get('a', 'b', { k: K })).toBeNull();
  });

  it('prunes only strictly older date stamps (UTC+8 boundary)', () => {
    const storage = createMemoryStorage();
    // 2026-11-30 00:01 (+08)
    const moment = Date.UTC(2026, 10, 29, 16, 1) / 1000;
    expect(todayStamp(moment)).toBe('20261130');
    const cache = new AnswerCache({ storage });
    cache.put('course-v2:a', 'node_today', { k: '20261130', items: [{ answer: 'A' }], moment });
    cache.put('course-v2:a', 'node_old', { k: '20261128', items: [{ answer: 'B' }], moment });
    // 零点边界写入「昨天」的 k：写入本身必须保留，且不能清掉今天的条目
    cache.put('course-v2:a', 'node_midnight', { k: '20261129', items: [{ answer: 'C' }], moment });
    expect(cache.get('course-v2:a', 'node_today', { k: '20261130' })).not.toBeNull();
    expect(cache.get('course-v2:a', 'node_today', { k: '20261130' })?.items).toHaveLength(1);
    expect(cache.get('course-v2:a', 'node_old', { k: '20261128' })).toBeNull();
    expect(cache.get('course-v2:a', 'node_midnight', { k: '20261129' })).not.toBeNull();
    expect(todayStamp(Date.UTC(2026, 10, 29, 15, 59) / 1000)).toBe('20261129');

    // 非日期戳的 k 永远不参与清理
    cache.put('course-v2:a', 'node_weird', { k: 'x', items: [{ answer: 'D' }], moment });
    cache.put('course-v2:a', 'node_latest', { k: '20261130', items: [{ answer: 'E' }], moment });
    expect(cache.get('course-v2:a', 'node_weird', { k: 'x' })).not.toBeNull();
  });

  it('caps entries by ts, keeping the newest ones', () => {
    const storage = createMemoryStorage();
    const platform = 'unipus.answerCache.v1';
    storage.set(platform, {
      version: 1,
      entries: {
        a: { k: '20261130', ts: 1, items: [{ answer: '1' }] },
        b: { k: '20261130', ts: 2, items: [{ answer: '2' }] },
        c: { k: '20261130', ts: 3, items: [{ answer: '3' }] },
      },
    });
    const cache = new AnswerCache({ storage, maxEntries: 2, now: () => 4_000_000_000 });
    // 固定 moment，避免真实日期跨天导致 "未来" 戳被当成旧数据清理。
    cache.put('d', 'e', {
      k: '20261130',
      items: [{ answer: '4' }],
      moment: Date.UTC(2026, 10, 30, 0, 1) / 1000,
    });
    const saved = storage.map.get(platform) as { entries: Record<string, unknown> };
    expect(Object.keys(saved.entries)).toEqual(['c', 'd|e']);
  });
});

// --------------------------------------------------------------------------- //
// fetchAnswers
// --------------------------------------------------------------------------- //

describe('fetchAnswers', () => {
  it('fetches, decrypts and returns flat answers with exactly one request', async () => {
    const { calls, transport } = createTransport([
      { status: 200, body: { code: 0, k: K, data: encryptItems(SIMPLE_ITEMS, K), publish_version: 7 } },
    ]);
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', 'a'.repeat(32), {
      transport,
      sleep: async (seconds) => {
        sleeps.push(seconds);
      },
      log: (message) => logs.push(message),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.flat).toEqual(['D', 'C', 'B']);
    expect(result.publish_version).toBe(7);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(logs).toEqual([]);
    expect(calls[0].url).toBe(`${DEFAULT_HOST}/course/api/v3/answer/course-v2:abc/6629e3aae0010bf/default`);
    expect(calls[0].timeout).toBe(30);
    expect(calls[0].headers.Accept).toBe('application/json');
    const payload = decodeJsonPart(calls[0].headers['x-annotator-auth-token'].split('.')[1]);
    expect(payload.open_id).toBe('a'.repeat(32));
  });

  it('keeps safe instance characters (:, +, ., -) unencoded', async () => {
    const { calls, transport } = createTransport([{ status: 200, body: { code: 0, k: K, data: encryptItems([], K) } }]);
    await fetchAnswers('course-v2:a+b.c-d', 'abc_123', PLACEHOLDER_OPEN_ID, { transport });
    expect(calls[0].url).toBe(
      `${DEFAULT_HOST}/course/api/v3/answer/course-v2:a+b.c-d/abc_123/default`,
    );
  });

  it('uses the placeholder for invalid openId and supports custom host/secret', async () => {
    const { calls, transport } = createTransport([
      { status: 200, body: { code: 0, k: K, data: encryptItems([], K) } },
    ]);
    await fetchAnswers('course-v2:abc', '6629e3aae0010bf', 'bad', {
      transport,
      host: 'https://proxy.example.com:8443/',
      secret: 'my-secret',
    });
    expect(calls[0].url.startsWith('https://proxy.example.com:8443/course/api/v3/answer/')).toBe(true);
    const [header, payload, signature] = calls[0].headers['x-annotator-auth-token'].split('.');
    expect(decodeJsonPart(payload).open_id).toBe(PLACEHOLDER_OPEN_ID);
    expect(signature).toBe(base64UrlEncode(hmacSha256(utf8Encode('my-secret'), utf8Encode(`${header}.${payload}`))));
  });

  it('maps business codes without retrying', async () => {
    const code2 = createTransport([{ status: 200, body: { code: 2 } }]);
    const result2 = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: code2.transport,
    });
    expect(result2).toEqual({ ok: false, code: 2, message: CODE_MESSAGES[2] });
    expect(code2.calls).toHaveLength(1);

    const withMessage = createTransport([{ status: 200, body: { code: 5, message: '自定义错误' } }]);
    const result3 = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: withMessage.transport,
    });
    expect(result3).toEqual({ ok: false, code: 5, message: '自定义错误' });
  });

  it('does not retry 400/401/403/404', async () => {
    for (const status of [400, 401, 403, 404]) {
      const { calls, transport } = createTransport([{ status }]);
      const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
        transport,
      });
      expect(result).toEqual({
        ok: false,
        code: status,
        http_status: status,
        message: `HTTP ${status}（签名、iss 或任务标识不正确）`,
      });
      expect(calls).toHaveLength(1);
    }
  });

  it('retries 5xx with 1s/3s delays and succeeds on the third attempt', async () => {
    const { calls, transport } = createTransport([
      { status: 500 },
      { status: 502 },
      { status: 200, body: { code: 0, k: K, data: encryptItems(SIMPLE_ITEMS, K) } },
    ]);
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport,
      sleep: async (seconds) => {
        sleeps.push(seconds);
      },
      log: (message) => logs.push(message),
    });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1, 3]);
    expect(logs).toHaveLength(2);
  });

  it('exhausts retries on persistent 503 and honours retries=0', async () => {
    const persistent = createTransport([{ status: 503 }, { status: 503 }, { status: 503 }]);
    const sleeps: number[] = [];
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: persistent.transport,
      sleep: async (seconds) => {
        sleeps.push(seconds);
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('503');
    expect(sleeps).toEqual([1, 3]);
    expect(persistent.calls).toHaveLength(3);

    const once = createTransport([{ status: 503 }, { status: 200, body: { code: 0, k: K, data: encryptItems([], K) } }]);
    const noSleep: number[] = [];
    const result2 = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: once.transport,
      retries: 0,
      sleep: async (seconds) => {
        noSleep.push(seconds);
      },
    });
    expect(result2.ok).toBe(false);
    expect(once.calls).toHaveLength(1);
    expect(noSleep).toEqual([]);
  });

  it('retries network exceptions and keeps the exception name', async () => {
    const error = new Error('boom');
    error.name = 'ConnectionError';
    const { calls, transport } = createTransport([{ status: 0, error }, { status: 0, error }, { status: 0, error }]);
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport,
      sleep: async () => undefined,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('ConnectionError');
    expect(calls).toHaveLength(3);
  });

  it('reports invalid JSON / structure / decryption with k', async () => {
    const nonJson = createTransport([{ status: 200, text: '<html>' }]);
    expect(
      await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
        transport: nonJson.transport,
      }),
    ).toEqual({ ok: false, code: 200, message: '响应不是 JSON' });

    const arrayBody = createTransport([{ status: 200, body: [1, 2] }]);
    expect(
      await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
        transport: arrayBody.transport,
      }),
    ).toEqual({ ok: false, code: 200, message: '响应结构异常' });

    const broken = createTransport([{ status: 200, body: { code: 0, k: K, data: 'unipus.abcd' } }]);
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: broken.transport,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.k).toBe(K);
      expect(result.message).toMatch(/密文/);
    }
  });

  it('short-circuits empty/invalid instance or node, host and token errors', async () => {
    const { calls, transport } = createTransport([{ status: 200, body: {} }]);
    expect(await fetchAnswers('', 'x', PLACEHOLDER_OPEN_ID, { transport })).toEqual({
      ok: false,
      code: -1,
      message: '课程实例或任务节点为空',
    });
    expect(await fetchAnswers('course-v2:abc', ' ', PLACEHOLDER_OPEN_ID, { transport })).toEqual({
      ok: false,
      code: -1,
      message: '课程实例或任务节点为空',
    });
    expect(await fetchAnswers('bad', 'x', PLACEHOLDER_OPEN_ID, { transport })).toEqual({
      ok: false,
      code: -1,
      message: '课程实例或任务节点格式非法',
    });
    expect(await fetchAnswers('course-v2:abc', 'abcdef123456', PLACEHOLDER_OPEN_ID, { transport, host: 'http://x' })).toEqual({
      ok: false,
      code: -1,
      message: '答案接口仅允许使用 https:// 协议',
    });
    expect(
      await fetchAnswers('course-v2:abc', 'abcdef123456', PLACEHOLDER_OPEN_ID, { transport, secret: '' }),
    ).toEqual({ ok: false, code: -1, message: '答案接口签名密钥为空' });
    expect(calls).toHaveLength(0);
  });

  it('rejects redirects immediately (status and finalUrl)', async () => {
    const direct = createTransport([{ status: 302 }, { status: 200, body: {} }]);
    const result = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: direct.transport,
    });
    expect(result).toEqual({
      ok: false,
      code: 302,
      http_status: 302,
      message: 'HTTP 302（答案接口拒绝重定向）',
    });
    expect(direct.calls).toHaveLength(1);

    const followed = createTransport([{ status: 200, body: { code: 0 }, finalUrl: 'https://login.test/' }]);
    const result2 = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: followed.transport,
    });
    expect(result2.ok).toBe(false);
    if (!result2.ok) {
      expect(result2.code).toBe(302);
      expect(result2.message).toContain('拒绝重定向');
    }
  });

  it('does not treat default-port or percent-encoding normalization as a redirect', async () => {
    const canonical = `${DEFAULT_HOST}/course/api/v3/answer/course-v2:abc/6629e3aae0010bf/default`;
    const transportUrl = canonical
      .replace('https://ucontent.unipus.cn', 'https://ucontent.unipus.cn:443')
      .replace('course-v2:abc', 'course-v2%3Aabc');
    const normalized = createTransport([
      {
        status: 200,
        body: { code: 0, k: K, data: encryptItems(SIMPLE_ITEMS, K) },
        finalUrl: transportUrl,
      },
    ]);
    const ok = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: normalized.transport,
    });
    expect(ok.ok).toBe(true);

    const loginRedirect = createTransport([
      { status: 200, body: { code: 0 }, finalUrl: `${DEFAULT_HOST}/login` },
    ]);
    const pathChanged = await fetchAnswers(
      'course-v2:abc',
      '6629e3aae0010bf',
      PLACEHOLDER_OPEN_ID,
      { transport: loginRedirect.transport },
    );
    expect(pathChanged.ok).toBe(false);
    if (!pathChanged.ok) {
      expect(pathChanged.code).toBe(302);
      expect(pathChanged.message).toContain('拒绝重定向');
    }

    const crossOrigin = createTransport([
      { status: 200, body: { code: 0 }, finalUrl: 'https://evil.example.com/course/api/v3/answer' },
    ]);
    const moved = await fetchAnswers('course-v2:abc', '6629e3aae0010bf', PLACEHOLDER_OPEN_ID, {
      transport: crossOrigin.transport,
    });
    expect(moved.ok).toBe(false);
    if (!moved.ok) expect(moved.code).toBe(302);
  });

  it('uses an anonymous GM request without site cookies', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const adapter: GmAdapter = {
      getValue<T>(_key: string, fallback: T): T {
        return fallback;
      },
      setValue(): void {
        // ignore
      },
      deleteValue(): void {
        // ignore
      },
      listValues(): string[] {
        return [];
      },
      registerMenuCommand(): unknown {
        return 1;
      },
      request(details) {
        requests.push(details as unknown as Record<string, unknown>);
        queueMicrotask(() => {
          details.onload?.({
            status: 200,
            statusText: 'OK',
            readyState: 4,
            responseText: '{"code":0}',
            finalUrl: details.url,
          });
        });
        return { abort: (): void => undefined };
      },
      pageWindow() {
        return null;
      },
    };
    setGmAdapterForTest(adapter);
    try {
      const response = await gmAnswerTransport()({
        url: 'https://ucontent.unipus.cn/course/api/v3/answer/x/y/default',
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeout: 5,
      });
      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0].anonymous).toBe(true);
      expect(requests[0].responseType).toBe('text');
      expect(requests[0].headers).toEqual({ Accept: 'application/json' });
    } finally {
      setGmAdapterForTest(null);
      resetGmMemoryForTest();
    }
  });
});

// --------------------------------------------------------------------------- //
// provider
// --------------------------------------------------------------------------- //

const PROVIDER_URL = 'https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/6629e3aae0010bf';
const INSTANCE = 'course-v2:abc';
const NODE = '6629e3aae0010bf';

function freshProvider(
  config: ConstructorParameters<typeof OfficialAnswerProvider>[0],
  options: ConstructorParameters<typeof OfficialAnswerProvider>[1] = {},
): OfficialAnswerProvider {
  return new OfficialAnswerProvider(config, {
    cache: new AnswerCache({ storage: createMemoryStorage() }),
    ...options,
  });
}

function successResponse(items: unknown[] = SIMPLE_ITEMS, k = K): FakeResponse {
  return { status: 200, body: { code: 0, k, data: encryptItems(items, k), publish_version: 'v1' } };
}

describe('OfficialAnswerProvider', () => {
  it('does nothing when disabled', async () => {
    const { calls, transport } = createTransport([successResponse()]);
    const provider = freshProvider(
      { answer_api_enabled: false },
      { transport },
    );
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(false);
    expect(provider.stats.requests).toBe(0);
    expect(calls).toHaveLength(0);
    expect(provider.describe()).toBe('官方答案接口已关闭');
  });

  it('prepares, exposes answers and writes cache immediately', async () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage });
    const { calls, transport } = createTransport([successResponse()]);
    const logs: string[] = [];
    const provider = freshProvider(
      { answer_api_enabled: true, answer_api_cache: true },
      { transport, cache, log: (message) => logs.push(message) },
    );
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(provider.instance).toBe(INSTANCE);
    expect(provider.node).toBe(NODE);
    expect(provider.taskUrl).toBe(PROVIDER_URL);
    expect(provider.k).toBe(K);
    expect(provider.publishVersion).toBe('v1');
    expect(provider.itemCount).toBe(2);
    expect(provider.flat).toEqual(['D', 'C', 'B']);
    expect(provider.openId).toBe(PLACEHOLDER_OPEN_ID);
    expect(provider.openIdSource).toBe('placeholder');
    expect(provider.stats).toEqual({ requests: 1, cache_hits: 0, used: 0, fallback: 0 });
    expect(provider.taskKey).toBe(`${INSTANCE}|${NODE}`);
    expect(provider.remaining).toBe(3);
    expect(provider.remainingItems).toBe(2);
    expect(provider.describe()).toContain('官方答案接口就绪');
    expect(calls).toHaveLength(1);
    expect(logs.some((line) => line.includes('官方答案已就绪'))).toBe(true);
    expect(cache.get(INSTANCE, NODE)?.k).toBe(K);

    // second provider hits cache, no request
    const second = freshProvider(
      { answer_api_enabled: true },
      { transport, cache },
    );
    await expect(second.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(second.stats.cache_hits).toBe(1);
    expect(second.stats.requests).toBe(0);
    expect(second.reason).toBe('命中本地缓存');
    expect(calls).toHaveLength(1);
  });

  it('re-fetches every time when cache is disabled', async () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage, enabled: false });
    const { calls, transport } = createTransport([successResponse(), successResponse()]);
    for (let i = 0; i < 2; i += 1) {
      const provider = freshProvider(
        { answer_api_enabled: true, answer_api_cache: false },
        { transport, cache },
      );
      await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(true);
      expect(provider.stats.cache_hits).toBe(0);
    }
    expect(calls).toHaveLength(2);
    expect(storage.map.size).toBe(0);
  });

  it('treats yesterday k as a miss and empty cache items as empty', async () => {
    const storage = createMemoryStorage();
    const cache = new AnswerCache({ storage });
    cache.put(INSTANCE, NODE, { k: '20000101', items: SIMPLE_ITEMS });
    const { calls, transport } = createTransport([successResponse()]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport, cache });
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(provider.stats.cache_hits).toBe(0);

    const cache2 = new AnswerCache({ storage: createMemoryStorage() });
    cache2.put(INSTANCE, NODE, { k: K, items: ['x', 1] as never, publish_version: null });
    const transport2 = createTransport([successResponse()]);
    const provider2 = freshProvider(
      { answer_api_enabled: true },
      { transport: transport2.transport, cache: cache2 },
    );
    // manually seed a valid entry whose items are all non-objects
    (cache2 as unknown as { _write: (entries: Record<string, unknown>) => void })._write({
      [`${INSTANCE}|${NODE}`]: { k: K, ts: 1, items: ['x', 1] },
    });
    await expect(provider2.prepare(PROVIDER_URL)).resolves.toBe(false);
    expect(provider2.reason).toBe('缓存内容为空');
    expect(provider2.stats.cache_hits).toBe(1);
    expect(transport2.calls).toHaveLength(0);
  });

  it('reports business/http errors and parse failures without throwing', async () => {
    const business = createTransport([{ status: 200, body: { code: 2 } }]);
    const provider = freshProvider(
      { answer_api_enabled: true },
      { transport: business.transport },
    );
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(false);
    expect(provider.reason).toBe(CODE_MESSAGES[2]);

    const unauthorized = createTransport([{ status: 401 }]);
    const provider2 = freshProvider(
      { answer_api_enabled: true },
      { transport: unauthorized.transport },
    );
    await expect(provider2.prepare(PROVIDER_URL)).resolves.toBe(false);
    expect(provider2.reason).toContain('401');

    const provider3 = freshProvider(
      { answer_api_enabled: true },
      { transport: business.transport },
    );
    await expect(provider3.prepare('https://ucontent.unipus.cn/pc.html#/nothing')).resolves.toBe(false);
    expect(provider3.reason).toContain('未能从当前地址解析任务');
    expect(provider3.describe()).toBe(`官方答案接口未命中（${provider3.reason}）`);
    expect(business.calls).toHaveLength(1);

    const provider4 = freshProvider(
      { answer_api_enabled: true },
      { transport: business.transport },
    );
    await expect(provider4.prepare()).resolves.toBe(false);
    expect(provider4.reason).toContain('地址为空');
    expect(business.calls).toHaveLength(1);
  });

  it('uses driver url and candidate fallback, main URL first', async () => {
    const { calls, transport } = createTransport([successResponse()]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport });
    await expect(
      provider.prepare(undefined, { current_url: PROVIDER_URL }, [
        'https://ucontent.unipus.cn/pc.html#/course-v2:other/courseware/662a129510010bf',
      ]),
    ).resolves.toBe(true);
    expect(provider.instance).toBe(INSTANCE);
    expect(provider.taskUrl).toBe(PROVIDER_URL);
    expect(calls).toHaveLength(1);

    const provider2 = freshProvider({ answer_api_enabled: true }, { transport });
    await expect(
      provider2.prepare('https://ucontent.unipus.cn/pc.html#/bad', null, [PROVIDER_URL]),
    ).resolves.toBe(true);
    expect(provider2.taskUrl).toBe(PROVIDER_URL);

    const provider3 = freshProvider({ answer_api_enabled: true }, { transport });
    await expect(
      provider3.prepare('https://ucontent.unipus.cn/pc.html#/bad1', null, [
        'https://ucontent.unipus.cn/pc.html#/bad2',
      ]),
    ).resolves.toBe(false);
    expect(provider3.reason).toContain('地址里找不到课程实例 id');
  });

  it('handles empty answers and subjective/unavailable groups', async () => {
    const empty = createTransport([{ status: 200, body: { code: 0, k: K, data: encryptItems([], K) } }]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport: empty.transport });
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(false);
    expect(provider.reason).toBe('接口返回空答案');
    expect(provider.flat).toEqual([]);
    expect(provider.remaining).toBe(0);

    const subjectiveItems = [
      { answer: JSON.stringify({ children: [{ answers: ['D'] }, { answers: ['C'] }] }) },
      { answer: JSON.stringify({ children: [{ answers: [] }, { answers: [] }] }) },
      { answer: JSON.stringify({ children: [{ answers: ['A'] }] }) },
      { answer: 'null' },
      { answer: '[1,2]' },
      { answer: '3' },
    ];
    const subjective = createTransport([{ status: 200, body: { code: 0, k: K, data: encryptItems(subjectiveItems, K) } }]);
    const provider2 = freshProvider({ answer_api_enabled: true }, { transport: subjective.transport });
    await expect(provider2.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(provider2.flat).toEqual(['D', 'C', null, null, 'A']);
    expect(provider2.answersAt(0)).toEqual([['D'], ['C']]);
    expect(provider2.answersAt(1)).toEqual([[], []]);
    expect(provider2.answersAt(-1)).toBeNull();
    expect(provider2.answersAt(99)).toBeNull();
    expect(provider2.peekAligned(3)).toBeNull();
    expect(provider2.peekAligned(0)).toBeNull();
    expect(provider2.answersFor(0, 3)).toBeNull();
    expect(provider2.answersFor(1, 2)).toBeNull();
  });

  it('aligns peeks/answers and maintains a monotonic cursor', async () => {
    const items = [
      { answer: JSON.stringify({ children: [{ answers: ['D'] }, { answers: ['C'] }] }) },
      { answer: JSON.stringify({ children: [{ answers: ['B'] }] }) },
      { answer: JSON.stringify({ children: [{ answers: [] }, { answers: [] }] }) },
    ];
    const { transport } = createTransport([{ status: 200, body: { code: 0, k: K, data: encryptItems(items, K) } }]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport });
    await provider.prepare(PROVIDER_URL);
    expect(provider.peekAligned(2)).toEqual([0, [['D'], ['C']]]);
    expect(provider.peekAligned(1)).toEqual([1, [['B']]]);
    expect(provider.peekAligned(2, 0)).toEqual([0, [['D'], ['C']]]);
    expect(provider.peekAligned(2, 3)).toEqual([0, [['D'], ['C']]]);
    expect(provider.answersFor(2, 2)).toBeNull();
    expect(provider.answersFor(2, 1)).toEqual([1, [['B']]]);
    expect(provider.answersFor(99, 2)).toEqual([0, [['D'], ['C']]]);
    expect(provider.answersFor(-1, 1)).toEqual([1, [['B']]]);
    expect(provider.answersFor(null, 1)).toEqual([1, [['B']]]);
    provider.consume(0);
    expect(provider.remaining).toBe(4);
    expect(provider.remainingItems).toBe(2);
    expect(provider.peekAligned(1, 0)).toEqual([1, [['B']]]);
    provider.consume(2);
    provider.consume(0);
    expect(provider.cursor).toBe(3);
    expect(provider.stats.used).toBe(3);
  });

  it('peekAligned can reach a subjective group within lookahead but answersFor will not', async () => {
    const items = [
      { answer: JSON.stringify({ children: [{ answers: ['A'] }] }) },
      { answer: JSON.stringify({ children: [{ answers: [] }, { answers: [] }] }) },
    ];
    const { transport } = createTransport([
      { status: 200, body: { code: 0, k: K, data: encryptItems(items, K) } },
    ]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport });
    await provider.prepare(PROVIDER_URL);
    expect(provider.peekAligned(2, 0)).toBeNull();
    expect(provider.peekAligned(2)).toEqual([1, [[], []]]);
    expect(provider.answersFor(1, 2)).toBeNull();
    provider.consume(0);
    expect(provider.peekAligned(2, 0)).toEqual([1, [[], []]]);
  });

  it('abandons, counts fallbacks and snapshots safely', async () => {
    const { transport } = createTransport([successResponse()]);
    const provider = freshProvider(
      { answer_api_enabled: true, answer_api_secret: 'super-secret-value' },
      { transport },
    );
    await provider.prepare(PROVIDER_URL);
    const snapshot = provider.snapshot();
    expect(JSON.stringify(snapshot)).not.toContain('super-secret-value');
    expect(snapshot.open_id).toBe('0000…');
    expect(snapshot.open_id_source).toBe('placeholder');
    provider.markFallback();
    expect(provider.stats.fallback).toBe(1);
    provider.abandon('本页题目无可用官方答案');
    expect(provider.abandoned).toBe(true);
    expect(provider.peekAligned(2)).toBeNull();
    expect(provider.answersFor(0, 2)).toBeNull();
    provider.reset();
    expect(provider.items).toEqual([]);
    expect(provider.active).toBe(false);
    expect(provider.stats.cache_hits).toBe(0);
    expect(provider.stats.requests).toBe(1);
  });

  it('resolves openId priority config > cookie > placeholder', async () => {
    const { transport } = createTransport([successResponse(), successResponse()]);
    const configured = freshProvider(
      { answer_api_enabled: true, answer_api_open_id: 'A'.repeat(32) },
      { transport, readOpenId: () => 'B'.repeat(32) },
    );
    await configured.prepare(PROVIDER_URL);
    expect(configured.openId).toBe('A'.repeat(32));
    expect(configured.openIdSource).toBe('config');

    const cookie = freshProvider(
      { answer_api_enabled: true, answer_api_open_id: 'invalid' },
      { transport, readOpenId: () => 'B'.repeat(32) },
    );
    await cookie.prepare(PROVIDER_URL);
    expect(cookie.openId).toBe('B'.repeat(32));
    expect(cookie.openIdSource).toBe('cookie');

    const placeholder = freshProvider(
      { answer_api_enabled: true },
      { transport, readOpenId: () => null },
    );
    await placeholder.prepare(PROVIDER_URL);
    expect(placeholder.openId).toBe(PLACEHOLDER_OPEN_ID);
  });

  it('throttles requests to at least 0.8s', async () => {
    const { transport } = createTransport([successResponse()]);
    const sleeps: number[] = [];
    const clockValues = [0.3, 0.8];
    let clockIndex = 0;
    const provider = freshProvider(
      { answer_api_enabled: true },
      {
        transport,
        sleep: async (seconds) => {
          sleeps.push(seconds);
        },
        clock: () => clockValues[clockIndex++] ?? 0.8,
      },
    );
    await provider.prepare(PROVIDER_URL);
    expect(sleeps).toEqual([0.5]);
  });

  it('resolves openId from options.openId and localStorage.__token', async () => {
    const { transport } = createTransport([successResponse(), successResponse()]);
    const provided = freshProvider(
      { answer_api_enabled: true },
      { transport, openId: 'C'.repeat(32), readOpenId: () => null },
    );
    await expect(provided.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(provided.openId).toBe('C'.repeat(32));
    expect(provided.openIdSource).toBe('options');

    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucontent.unipus.cn/pc.html',
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    const jwt = makeJwtLike({ openId: 'd'.repeat(32) });
    win.localStorage.setItem('__token', JSON.stringify({ jwt }));
    const storageProvider = freshProvider(
      { answer_api_enabled: true },
      {
        transport,
        win,
        document: win.document,
        readOpenId: () => null,
      },
    );
    await expect(storageProvider.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(storageProvider.openId).toBe('d'.repeat(32));
    expect(storageProvider.openIdSource).toBe('storage');
    win.close();

    const configured = freshProvider(
      { answer_api_enabled: true, answer_api_open_id: 'E'.repeat(32) },
      { transport, openId: 'F'.repeat(32), readOpenId: () => null },
    );
    await expect(configured.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(configured.openId).toBe('E'.repeat(32));
    expect(configured.openIdSource).toBe('config');
  });

  it('resets used / fallback counters on every prepare', async () => {
    const { transport } = createTransport([successResponse()]);
    const provider = freshProvider({ answer_api_enabled: true }, { transport });
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(true);
    provider.consume(0);
    provider.markFallback();
    expect(provider.stats.used).toBe(1);
    expect(provider.stats.fallback).toBe(1);
    await expect(provider.prepare(PROVIDER_URL)).resolves.toBe(true);
    expect(provider.stats.used).toBe(0);
    expect(provider.stats.fallback).toBe(0);
  });

  it('drills down from course-v3 parent or text-sibling node via course tree', async () => {
    const v3Instance = 'course-v3:8088a2f9300fbc5+xgkdxyy+20250620101631';
    const courseTree = {
      units: [
        {
          id: 'u4',
          url: 'u4',
          role: 'unit',
          children: [
            {
              id: 'u4g644',
              url: 'u4g644',
              role: 'node',
              name: 'Synonyms',
              externalNodeId: 'kobeUMDpwQJTaMt2',
              children: [
                {
                  id: 'u4g645',
                  url: 'u4g645',
                  role: 'group',
                  tab_type: 'text',
                  externalNodeId: 'mdtRZEFLAZY9j4R2',
                },
                {
                  id: 'u4g646',
                  url: 'u4g646',
                  role: 'group',
                  tab_type: 'task',
                  externalNodeId: 'NdffvozfBlOULLK0==DISFdDN66cQFhn4t',
                },
              ],
            },
          ],
        },
      ],
    };
    const items = [{ answer: JSON.stringify({ children: [{ answers: ['devastation'] }, { answers: ['palpable'] }] }) }];
    const calls: string[] = [];
    const transport: AnswerTransport = async (request) => {
      calls.push(request.url);
      if (request.url.includes('/course/api/course/')) {
        return { status: 200, text: JSON.stringify({ code: 0, course: JSON.stringify(courseTree) }) };
      }
      if (request.url.includes('/u4g644/default')) {
        return { status: 200, text: JSON.stringify({ code: 2, message: 'No record in db' }) };
      }
      if (request.url.includes('/u4g645/default')) {
        return { status: 200, text: JSON.stringify({ code: 2, message: 'question instance not exist!' }) };
      }
      if (request.url.includes('/u4g646/default')) {
        return {
          status: 200,
          text: JSON.stringify({ code: 0, k: K, data: encryptItems(items, K), publish_version: 1 }),
        };
      }
      return { status: 404, text: '{}' };
    };
    const provider = freshProvider(
      { answer_api_enabled: true, answer_api_cache: true },
      { transport, sleep: async () => {} },
    );

    // 场景 1：外壳 URL 落在父节点 u4g644（No record in db）→ 自动下钻到 u4g646
    const parentUrl = `https://ucontent.unipus.cn/_ipublishpc_default/pc.html#/${v3Instance}/courseware/u4/u4g644`;
    await expect(provider.prepare(parentUrl)).resolves.toBe(true);
    expect(provider.node).toBe('u4g646');
    expect(provider.flat).toEqual(['devastation', 'palpable']);

    // 场景 2：外壳 URL 落在首段题干文字节点 u4g645 → 通过父节点 u4g644 定位到唯一兄弟题组 u4g646（命中缓存）
    const siblingUrl = `https://ucontent.unipus.cn/_ipublishpc_default/pc.html#/${v3Instance}/courseware/u4/u4g644/u4g645`;
    await expect(provider.prepare(siblingUrl)).resolves.toBe(true);
    expect(provider.node).toBe('u4g646');
    expect(provider.flat).toEqual(['devastation', 'palpable']);
    // 课程树只请求一次，且 u4g646 第二次命中缓存不再发网络请求
    expect(calls.filter((u) => u.includes('/course/api/course/'))).toHaveLength(1);
    expect(calls.filter((u) => u.includes('/u4g646/default'))).toHaveLength(1);
  });

  it('resolves multi-group course-v3 sections by group externalNodeId', async () => {
    const v3Instance = 'course-v3:8088a2f9300fbc5+xgkdxyy+20250620101631';
    const courseTree = {
      units: [
        {
          id: 'u2g241',
          url: 'u2g241',
          role: 'node',
          children: [
            { id: 'u2g262', url: 'u2g262', role: 'group', tab_type: 'task', externalNodeId: 'ext-group-1' },
            { id: 'u2g263', url: 'u2g263', role: 'group', tab_type: 'task', externalNodeId: 'ext-group-2' },
          ],
        },
      ],
    };
    const items1 = [{ answer: JSON.stringify({ children: [{ answers: ['alpha'] }] }) }];
    const items2 = [{ answer: JSON.stringify({ children: [{ answers: ['beta'] }] }) }];
    const transport: AnswerTransport = async (request) => {
      if (request.url.includes('/course/api/course/')) {
        return { status: 200, text: JSON.stringify({ code: 0, course: JSON.stringify(courseTree) }) };
      }
      if (request.url.includes('/u2g241/default')) {
        return { status: 200, text: JSON.stringify({ code: 2, message: 'No record in db' }) };
      }
      if (request.url.includes('/u2g262/default')) {
        return { status: 200, text: JSON.stringify({ code: 0, k: K, data: encryptItems(items1, K) }) };
      }
      if (request.url.includes('/u2g263/default')) {
        return { status: 200, text: JSON.stringify({ code: 0, k: K, data: encryptItems(items2, K) }) };
      }
      return { status: 404, text: '{}' };
    };
    const provider = freshProvider(
      { answer_api_enabled: true, answer_api_cache: true },
      { transport, sleep: async () => {} },
    );

    const url = `https://ucontent.unipus.cn/_ipublishpc_default/pc.html#/${v3Instance}/courseware/u2/u2g241`;
    await expect(provider.prepare(url)).resolves.toBe(false);
    expect(provider.reason).toContain('多题组小节');

    const first = await provider.fetchGroupAnswers('ext-group-1');
    const second = await provider.fetchGroupAnswers('ext-group-2');
    expect(first?.node).toBe('u2g262');
    expect(second?.node).toBe('u2g263');
    expect(flattenItems(first?.items)).toEqual(['alpha']);
    expect(flattenItems(second?.items)).toEqual(['beta']);
  });

  it('aligns paired TRUE_FALSE + correction official answers (2 children per question)', () => {
    const tfQuestions = [
      question({ q_type: QuestionType.TRUE_FALSE }),
      question({ q_type: QuestionType.TRUE_FALSE }),
      question({ q_type: QuestionType.TRUE_FALSE }),
    ];
    const pairedValues = [
      ['F'],
      ['Correction for Q1'],
      ['T'],
      [],
      ['F'],
      ['Correction for Q3'],
    ];
    expect(answerApiConvert(tfQuestions, pairedValues)).toEqual(['F', 'T', 'F']);

    const provider = freshProvider({ answer_api_enabled: true });
    provider.active = true;
    provider.items = [
      {
        answer: JSON.stringify({
          children: pairedValues.map((answers) => ({ answers })),
        }),
      },
    ];
    expect(answerApiAlign(provider, tfQuestions, 0)).toEqual([0, ['F', 'T', 'F']]);
  });
});

// --------------------------------------------------------------------------- //
// answer conversion / alignment
// --------------------------------------------------------------------------- //

describe('answerApiQuestionSlots / answerApiQuestionAnswer / answerApiConvert', () => {
  const sorting = question({
    q_type: QuestionType.SORTING,
    options: ['A', 'B', 'C', 'D'].map((letter) => ({ letter, text: letter })),
  });
  const link = question({
    q_type: QuestionType.LINK_MATCH,
    link_items: [
      { side: 'right', text: 'p1' },
      { side: 'right', text: 'p2' },
      { side: 'right', text: 'p3' },
      { side: 'left', text: 'o1' },
      { side: 'left', text: 'o2' },
      { side: 'left', text: 'o3' },
    ],
  });
  const fill = question({ q_type: QuestionType.FILL_IN, blank_count: 2, inputs: [] });
  const text = question({ q_type: QuestionType.TEXT, blank_count: 3, inputs: [] });

  it('computes slot counts per type', () => {
    expect(answerApiQuestionSlots(sorting)).toBe(4);
    expect(answerApiQuestionSlots(link)).toBe(3);
    expect(answerApiQuestionSlots(fill)).toBe(2);
    expect(answerApiQuestionSlots(text)).toBe(3);
    expect(answerApiQuestionSlots(question({ q_type: QuestionType.SINGLE_CHOICE }))).toBe(1);
    expect(ANSWER_API_SUPPORTED_TYPES.has('TEXT')).toBe(true);
    expect(ANSWER_API_ITEM_KINDS.has('link_match')).toBe(true);
  });

  it('normalizes single/multiple/true-false/sorting answers', () => {
    const single = question({
      q_type: QuestionType.SINGLE_CHOICE,
      options: [
        { letter: 'A', text: 'alpha' },
        { letter: 'B', text: 'beta' },
      ],
    });
    expect(answerApiQuestionAnswer(single, ['1. b'])).toBe('B');
    expect(answerApiQuestionAnswer(single, ['beta'])).toBe('B');
    expect(answerApiQuestionAnswer(single, ['zzz'])).toBe('');

    const multiple = question({
      q_type: QuestionType.MULTIPLE_CHOICE,
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
        { letter: 'C', text: 'c' },
      ],
    });
    expect(answerApiQuestionAnswer(multiple, ['AB'])).toBe('A B');
    expect(answerApiQuestionAnswer(multiple, ['A', 'B'])).toBe('A B');
    expect(answerApiQuestionAnswer(multiple, ['Z'])).toBe('');

    const tf = question({ q_type: QuestionType.TRUE_FALSE });
    expect(answerApiQuestionAnswer(tf, ['正确'])).toBe('T');
    expect(answerApiQuestionAnswer(tf, ['不正确'])).toBe('F');

    expect(answerApiQuestionAnswer(sorting, ['b', 'a', 'c', 'd'])).toBe('B A C D');
    expect(answerApiQuestionAnswer(sorting, ['A', 'B'])).toBe('');
  });

  it('normalizes link/matching/fill sequences', () => {
    expect(answerApiQuestionAnswer(link, ['1.D', '2.C', '3.A'])).toBe('1.D 2.C 3.A');
    expect(answerApiQuestionAnswer(link, ['D', 'C', 'A'])).toBe('1.D 2.C 3.A');
    expect(answerApiQuestionAnswer(link, ['D', 'bad', 'A'])).toBe('');

    const matching = question({
      q_type: QuestionType.MATCHING,
      inputs: [null, null],
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
      ],
    });
    expect(answerApiQuestionAnswer(matching, ['1.A', '2.B'])).toBe('1.A 2.B');
    expect(answerApiQuestionAnswer(matching, ['1.A'])).toBe('');

    const singleMatching = question({
      q_type: QuestionType.PARAGRAPH_MATCH,
      inputs: [null],
      answer_count: 1,
    });
    expect(answerApiQuestionAnswer(singleMatching, ['H'])).toBe('H');

    const fillQ = question({
      q_type: QuestionType.FILL_IN,
      answer_count: 2,
      banked_blanks: [{ hint: 'im' }, { hint: '' }],
    });
    expect(answerApiQuestionAnswer(fillQ, ['import', 'test'])).toBe('1.port\n2.test');
    const singleFill = question({
      q_type: QuestionType.FILL_IN,
      answer_count: 1,
      banked_blanks: [{ hint: 'im' }],
    });
    expect(answerApiQuestionAnswer(singleFill, ['import'])).toBe('port');
  });

  it('converts chunked child answers and rejects mismatches', () => {
    const cloze = question({
      q_type: QuestionType.BANKED_CLOZE,
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
        { letter: 'C', text: 'c' },
      ],
      banked_blanks: [{}, {}, {}],
      banked_options: ['a', 'b', 'c'],
      blank_count: 3,
    });
    expect(answerApiConvert([cloze], [['a'], ['b'], ['c']])).toEqual(['1.a\n2.b\n3.c']);
    expect(answerApiConvert([cloze], [['a'], [''], ['c']])).toBeNull();
    expect(answerApiConvert([cloze], [['a']])).toBeNull();

    const single = question({ q_type: QuestionType.SINGLE_CHOICE, options: [{ letter: 'A', text: 'a' }, { letter: 'B', text: 'b' }] });
    expect(answerApiConvert([single], [['A']])).toEqual(['A']);
    expect(answerApiConvert([single], [['A'], ['B']])).toBeNull();
  });

  it('aligns by slot count then by question count', () => {
    const fillQ = question({ q_type: QuestionType.FILL_IN, blank_count: 2, inputs: [] });
    const provider = {
      answersFor: () => null,
      peekAligned: (count: number) =>
        count === 2 ? ([0, [['x'], ['y']]] as [number, string[][]] | null) : count === 1 ? ([1, [['z']]] as [number, string[][]]) : null,
    } as unknown as Pick<OfficialAnswerProvider, 'answersFor' | 'peekAligned'>;
    expect(answerApiAlign(provider, [fillQ])).toEqual([0, ['1.x\n2.y']]);

    const twoFills = [
      question({ number: 1, q_type: QuestionType.FILL_IN, blank_count: 1, inputs: [] }),
      question({ number: 2, q_type: QuestionType.FILL_IN, blank_count: 1, inputs: [] }),
    ];
    const provider2 = {
      answersFor: () => null,
      peekAligned: (count: number) =>
        count === 2 ? ([0, [['a'], ['b']]] as [number, string[][]]) : null,
    } as unknown as Pick<OfficialAnswerProvider, 'answersFor' | 'peekAligned'>;
    expect(answerApiAlign(provider2, twoFills)).toEqual([0, ['a', 'b']]);

    const provider3 = {
      answersFor: () => null,
      peekAligned: () => [0, [['a', 'b']]],
    } as unknown as Pick<OfficialAnswerProvider, 'answersFor' | 'peekAligned'>;
    expect(answerApiAlign(provider3, twoFills)).toBeNull();
  });

  it('adds a space after index for digit-leading fill answers (issue #92)', () => {
    const officialValues = [
      'illegal parking',
      'crowds',
      '14.5 million',
      '24 million',
      'pay utility bills',
      '99 percent',
      '9.6 million',
    ];
    const listening = question({
      q_type: QuestionType.LISTENING_FILL_IN,
      answer_count: officialValues.length,
      banked_blanks: officialValues.map(() => ({ hint: '' })),
    });
    expect(answerApiQuestionAnswer(listening, officialValues)).toBe(
      [
        '1.illegal parking',
        '2.crowds',
        '3. 14.5 million',
        '4. 24 million',
        '5.pay utility bills',
        '6. 99 percent',
        '7. 9.6 million',
      ].join('\n'),
    );
  });

  it('indexes section nodes and disambiguates duplicate titles by breadcrumb and occurrence', () => {
    const course = {
      units: [
        {
          id: 'u4',
          role: 'unit',
          name: 'Toward a sustainable future',
          externalNodeId: 'chap-u4',
          children: [
            {
              id: 'u4g604',
              role: 'node',
              name: 'Exploring the frontier',
              children: [
                {
                  id: 'u4g605',
                  role: 'node',
                  name: 'Reading 1',
                  children: [
                    {
                      id: 'u4g608',
                      role: 'node',
                      name: 'Reading and synthesizing',
                      children: [
                        {
                          id: 'u4g609',
                          role: 'node',
                          name: 'Global understanding',
                          externalNodeId: 'anc-r1-gu',
                          children: [{ id: 'u4g611', role: 'group', tab_type: 'task', externalNodeId: 'grp-r1-gu' }],
                        },
                      ],
                    },
                  ],
                },
                {
                  id: 'u4g653',
                  role: 'node',
                  name: 'Reading 2',
                  children: [
                    {
                      id: 'u4g656',
                      role: 'node',
                      name: 'Reading and synthesizing',
                      children: [
                        {
                          id: 'u4g657',
                          role: 'node',
                          name: 'Global understanding',
                          externalNodeId: 'anc-r2-gu',
                          children: [{ id: 'u4g659', role: 'group', tab_type: 'task', externalNodeId: 'grp-r2-gu' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          id: 'u5',
          role: 'unit',
          name: 'Seeking wonder materials',
          externalNodeId: 'chap-u5',
          children: [
            {
              id: 'u5g100',
              role: 'node',
              name: 'Global understanding',
              externalNodeId: 'anc-u5-gu',
            },
          ],
        },
      ],
    };
    const index = buildCourseNodeIndex(course);
    // 按面包屑精准区分 Reading 1 与 Reading 2 的同名小节
    const r1 = findCourseSectionNode(index, {
      unitId: 'u4',
      title: 'Global understanding',
      section: 'Exploring the frontier / Reading 1 / Reading and synthesizing',
    });
    expect(r1?.nodeId).toBe('u4g609');
    expect(r1?.externalNodeId).toBe('anc-r1-gu');
    expect(r1?.pathIds).toEqual(['u4', 'u4g604', 'u4g605', 'u4g608', 'u4g609']);

    const r2 = findCourseSectionNode(index, {
      unitId: 'u4',
      title: 'Global understanding',
      section: 'Exploring the frontier / Reading 2 / Reading and synthesizing',
    });
    expect(r2?.nodeId).toBe('u4g657');
    expect(r2?.externalNodeId).toBe('anc-r2-gu');

    // 无面包屑时按 occurrence 兜底，且不跨单元串题
    const byOcc = findCourseSectionNode(index, {
      unitId: 'u4',
      title: 'Global understanding',
      occurrence: 1,
    });
    expect(byOcc?.externalNodeId).toBe('anc-r2-gu');

    const u5 = findCourseSectionNode(index, {
      unitId: 'u5',
      title: 'Global understanding',
    });
    expect(u5?.externalNodeId).toBe('anc-u5-gu');

    expect(
      findCourseSectionNode(index, { unitId: 'u6', title: 'Global understanding' }),
    ).toBeNull();
  });

  it('extracts plain text from course-v3 Lexical rich-text JSON answers', () => {
    const lexicalSingle = JSON.stringify({
      root: {
        children: [
          {
            type: 'base-paragraph',
            children: [
              {
                detail: 0,
                format: 0,
                mode: 'normal',
                style: 'font-family: CrimsonText;font-size: calc(1.1 * var(--editor-base-font-size));',
                text: 'They are talking about audacious infrastructure projects, but could',
                type: 'text',
                version: 1,
              },
              {
                detail: 0,
                format: 8,
                mode: 'normal',
                style: 'font-family: CrimsonText;font-size: calc(1.1 * var(--editor-base-font-size));',
                text: ', if they work out,',
                type: 'text',
                version: 1,
              },
              {
                detail: 0,
                format: 0,
                mode: 'normal',
                style: 'font-family: CrimsonText;font-size: calc(1.1 * var(--editor-base-font-size));',
                text: ' have a truly transformative impact.',
                type: 'text',
                version: 1,
              },
            ],
          },
        ],
        type: 'root',
        version: 1,
      },
    });
    const lexicalMulti = JSON.stringify({
      root: {
        type: 'root',
        children: [
          { type: 'base-paragraph', children: [{ type: 'text', text: 'Title line' }] },
          {
            type: 'base-paragraph',
            children: [
              { type: 'text', text: 'First line' },
              { type: 'linebreak' },
              { type: 'text', text: 'Second line' },
            ],
          },
        ],
      },
    });

    expect(extractLexicalPlainText(lexicalSingle)).toBe(
      'They are talking about audacious infrastructure projects, but could, if they work out, have a truly transformative impact.',
    );
    expect(extractLexicalPlainText(lexicalMulti)).toBe('Title line\nFirst line\nSecond line');
    expect(extractLexicalPlainText('plain answer')).toBeNull();
    expect(extractLexicalPlainText('{"foo":"bar"}')).toBeNull();

    const parsed = childAnswers({
      answer: JSON.stringify({
        children: [{ answers: [lexicalSingle] }, { answers: [lexicalMulti] }],
      }),
    });
    expect(parsed).toEqual([
      [
        'They are talking about audacious infrastructure projects, but could, if they work out, have a truly transformative impact.',
      ],
      ['Title line\nFirst line\nSecond line'],
    ]);
  });
});
