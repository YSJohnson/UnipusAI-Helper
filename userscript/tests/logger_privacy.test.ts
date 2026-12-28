import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { capturePageStructureSnapshot } from '../src/browser/domSnapshot';
import { getGmAdapter, resetGmMemoryForTest, setGmAdapterForTest } from '../src/core/gm';
import {
  CONFIG_SECRET_KEYS,
  extractConfigSecrets,
  isSensitiveLogKey,
  Logger,
  redactLogText,
} from '../src/core/logger';
import { redactErrorText } from '../src/core/py';

const SYNTH = {
  auth: 'SYNTH_AUTHORIZATION_TOKEN_9f8e7d',
  cookie: 'SYNTH_COOKIE_SESSION_VALUE_ab12cd',
  appUserId: 'SYNTH_APP_USER_ID_778899',
  ssoId: 'SYNTH_SSO_ID_445566',
  accessToken: 'SYNTH_ACCESS_TOKEN_VALUE_102938',
  refreshToken: 'SYNTH_REFRESH_TOKEN_VALUE_564738',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USCJ9.SYNTH_JWT_SIGNATURE',
  sig: 'SYNTH_SIGNATURE_99887766',
  ossKey: 'SYNTH_OSS_ACCESS_KEY_ID',
  apiKey: 'SYNTH_API_KEY_VALUE_001122',
  extra: 'SYNTH_EXTRA_SECRET_9988',
};

const ALL_SYNTH_SECRETS = Object.values(SYNTH);

function expectNoPlaintext(text: string, values: readonly string[] = ALL_SYNTH_SECRETS): void {
  for (const value of values) {
    expect(text).not.toContain(value);
  }
}

describe('Logger privacy redaction', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('keeps CONFIG_SECRET_KEYS interface and configured/extra secret masking', () => {
    expect([...CONFIG_SECRET_KEYS]).toEqual([
      'api_key',
      'token_full',
      'answer_api_secret',
      'stt_api_key',
      'stt_tencent_secret_id',
      'stt_tencent_secret_key',
      'tts_api_key',
    ]);
    const config = {
      api_key: SYNTH.apiKey,
      token_full: 'SYNTH_TOKEN_FULL_ABC',
    };
    expect(extractConfigSecrets(config)).toEqual(expect.arrayContaining([SYNTH.apiKey, 'SYNTH_TOKEN_FULL_ABC']));

    const logger = new Logger({ config, secrets: [SYNTH.extra] });
    const entry = logger.info(`api_key=${SYNTH.apiKey} token_full=SYNTH_TOKEN_FULL_ABC extra=${SYNTH.extra}`);
    expectNoPlaintext(entry?.message ?? '', [SYNTH.apiKey, 'SYNTH_TOKEN_FULL_ABC', SYNTH.extra]);
    expect(entry?.message).toContain('••••');
  });

  it('redacts Authorization, Cookie, Set-Cookie, Bearer/Basic and JWT across log outputs', () => {
    const seen: string[] = [];
    const logger = new Logger();
    logger.subscribe((entry) => seen.push(entry.message));
    const samples = [
      `Authorization: {{BEARER_TOKEN}}; 得分 88`,
      `{"headers":{"Authorization":"{{BEARER_TOKEN}}","Cookie":"sid=SYNTH_COOKIE_123; uid=77"}}`,
      `'authorization': '{{BEARER_TOKEN}}', 'set-cookie': 'sid=SYNTH_COOKIE_123; uid=77'`,
      `Cookie: sid=SYNTH_COOKIE_123; theme=dark; app=1\nSet-Cookie: sid=${SYNTH.cookie}; Path=/`,
      `认证失败 bearer ${SYNTH.accessToken} 请重试`,
      `响应片段 ${SYNTH.jwt} 解析失败`,
    ];
    for (const sample of samples) logger.error('请求异常', sample);

    for (const entry of logger.snapshot()) {
      expectNoPlaintext(entry.message);
    }
    expectNoPlaintext(logger.entries.map((e) => e.message).join('\n'));
    expectNoPlaintext(seen.join('\n'));
    expect(seen.join('\n')).toContain('得分 88');
    expect(seen[3]).toContain('Set-Cookie');
  });

  it('redacts appUserId/ssoId and common token keys while keeping progress text', () => {
    const logger = new Logger();
    const entry = logger.info(
      `appUserId=${SYNTH.appUserId}&ssoId=${SYNTH.ssoId}&nodeId=u19 第 2/10 题 progress=50%`,
    );
    const jsonEntry = logger.info(
      JSON.stringify({
        app_user_id: SYNTH.appUserId,
        sso_id: SYNTH.ssoId,
        access_token: SYNTH.accessToken,
        refreshToken: SYNTH.refreshToken,
        token: SYNTH.auth,
        apiKey: SYNTH.apiKey,
      }),
    );
    const text = `${entry?.message ?? ''}\n${jsonEntry?.message ?? ''}`;
    expectNoPlaintext(text);
    expect(entry?.message).toContain('第 2/10 题');
    expect(entry?.message).toContain('progress=50%');
    expect(entry?.message).toContain('nodeId=u19');
  });

  it('redacts URL query params and sensitive hash tokens including signed links', () => {
    const signed = `https://bucket.test/object/video.mp4?Expires=1700000000&OSSAccessKeyId=${SYNTH.ossKey}&Signature=${SYNTH.sig}&token=${SYNTH.auth}`;
    const out = redactLogText(`播放失败 ${signed}（已保留进度）`, []);
    expectNoPlaintext(out, [SYNTH.ossKey, SYNTH.sig, SYNTH.auth, '1700000000']);
    expect(out).toContain('https://bucket.test/object/video.mp4');
    expect(out).toContain('（已保留进度）');

    const hashOut = redactLogText(`https://app.test/player#access_token=${SYNTH.auth} 以及 #u1`, []);
    expect(hashOut).not.toContain(SYNTH.auth);
    expect(hashOut).toContain('#u1');

    const bareQuery = redactLogText(`?appUserId=${SYNTH.appUserId}&ssoId=${SYNTH.ssoId}&sign=${SYNTH.sig}`, []);
    expectNoPlaintext(bareQuery);
  });

  it('redacts logs before GM persistence and keeps all entries on storage', () => {
    const persistKey = 'logger-p3-write-test';
    const logger = new Logger({
      persist: true,
      persistKey,
      persistScope: 'tab-a',
      config: { api_key: SYNTH.apiKey },
    });
    logger.info(`任务一完成 appUserId=${SYNTH.appUserId}`);
    logger.warn(`Authorization: {{BEARER_TOKEN}} 警告`);
    logger.info(`普通进度 30% api_key=${SYNTH.apiKey}`);

    const raw = getGmAdapter().getValue(persistKey, null);
    const rawJson = JSON.stringify(raw);
    expectNoPlaintext(rawJson, [SYNTH.appUserId, SYNTH.auth, SYNTH.cookie, SYNTH.apiKey]);
    expect(rawJson).toContain('普通进度 30%');

    const restored = new Logger({ persist: true, persistKey, persistScope: 'tab-a' });
    expect(restored.size).toBe(3);
    expectNoPlaintext(restored.snapshot().map((e) => e.message).join('\n'));
  });

  it('redacts legacy persisted plaintext on load and read without deleting history', () => {
    const persistKey = 'logger-p3-legacy-test';
    const now = 1_700_000_000_000;
    getGmAdapter().setValue(persistKey, {
      version: 2,
      scopes: {
        'tab-hist': {
          updatedAt: now,
          entries: [
            { id: 4, time: '10:00:01', date: '2023-11-14', level: 'info', message: `历史1 Cookie: sid=SYNTH_COOKIE_123; theme=dark` },
            { id: 5, time: '10:00:02', date: '2023-11-14', level: 'info', message: `历史2 ssoId=${SYNTH.ssoId} 进度 60%` },
            { id: 6, time: '10:00:03', date: '2023-11-14', level: 'info', message: `历史3 https://cdn.test/a?Signature=${SYNTH.sig}` },
          ],
        },
      },
    });

    const logger = new Logger({ persist: true, persistKey, persistScope: 'tab-hist', now: () => now });
    expect(logger.size).toBe(3);
    const snap = logger.snapshot();
    expect(snap.map((e) => e.id)).toEqual([4, 5, 6]);
    expect(snap.map((e) => e.time)).toEqual(['10:00:01', '10:00:02', '10:00:03']);
    expectNoPlaintext(snap.map((e) => e.message).join('\n'));
    expect(snap[1].message).toContain('进度 60%');

    // GM 存储中的历史条目同样被就地脱敏，没有被清空或删除
    type StoreShape = { scopes: Record<string, { entries: unknown[] }> };
    const rawAfter = getGmAdapter().getValue<StoreShape | null>(persistKey, null);
    expect(rawAfter?.scopes['tab-hist'].entries).toHaveLength(3);
    expectNoPlaintext(JSON.stringify(rawAfter), [SYNTH.cookie, SYNTH.ssoId, SYNTH.sig]);

    // 后续写盘也不回退成明文
    logger.info('新的一条日志');
    const rawAfterWrite = getGmAdapter().getValue(persistKey, null);
    expectNoPlaintext(JSON.stringify(rawAfterWrite), [SYNTH.cookie, SYNTH.ssoId, SYNTH.sig]);
    expect(
      (rawAfterWrite as { scopes: Record<string, { entries: unknown[] }> } | null)?.scopes['tab-hist'].entries,
    ).toHaveLength(4);
  });

  it('re-applies redaction on history read when config secrets are updated later', () => {
    const persistKey = 'logger-p3-late-secret-test';
    const logger = new Logger({ persist: true, persistKey, persistScope: 'tab-late' });
    logger.info(`响应回显包含稍后配置的密钥 ${SYNTH.apiKey} 完成`);
    expect(logger.snapshot()[0].message).toContain(SYNTH.apiKey);

    logger.setConfig({ api_key: SYNTH.apiKey });
    expect(logger.snapshot()[0].message).not.toContain(SYNTH.apiKey);
    expect(logger.entries[0].message).not.toContain(SYNTH.apiKey);

    logger.info('触发一次持久化');
    const raw = JSON.stringify(getGmAdapter().getValue(persistKey, null));
    expect(raw).not.toContain(SYNTH.apiKey);
  });

  it('does not over-redact ordinary progress messages and is idempotent', () => {
    const logger = new Logger();
    const ordinary = [
      '任务 3/20 已完成，进度 50%',
      '得分 92.5（客观题正确 9/10）',
      'token 有效期未知，稍后重试',
      'Cookie 缺失或未生效，仍继续尝试',
      '学习记录：nodeId=u19&id=20001311084 匹配完成',
      '目录地址 https://ucloud.unipus.cn/app/cmgt/resource-detail/20001311084 有效',
      '播放器 https://ucontent.unipus.cn/pc.html#u1 已就绪',
    ];
    for (const msg of ordinary) {
      expect(logger.info(msg)?.message).toBe(msg);
    }

    const sensitive = `Authorization: {{BEARER_TOKEN}} appUserId=${SYNTH.appUserId} https://a.test/x?token=${SYNTH.auth} ${SYNTH.jwt}`;
    const once = redactLogText(sensitive);
    expect(redactLogText(once)).toBe(once);
  });
});

describe('Logger & structure export extra privacy coverage', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('redacts openId, full CONFIG_SECRET_KEYS names, JSON numeric values, comma/semicolon URLs and Digest', () => {
    const out = redactLogText(
      [
        `openId=SYNTH_OPEN_991 open_id=SYNTH_OPEN_992`,
        `{"answer_api_secret":"SYNTH_ANS_SEC","stt_tencent_secret_id":"SYNTH_STT_ID","stt_tencent_secret_key":"SYNTH_STT_KEY","tts_api_key":"SYNTH_TTS_KEY"}`,
        `{"appUserId": 123456789, "ssoId": 987654321, "openId": 135790, "nodeId": "u19"}`,
        `下载 https://cdn.test/v.mp4?token=SYNTH_Q_COMMA_1,MORE;part=2 后续步骤`,
        `Authorization: Digest username="SYNTH_USER_9", realm="r", nonce="SYNTH_NONCE_123", uri="/x", response="SYNTH_DIGEST_RESP_99"`,
        `{"Cookie":"sid=SYNTH_MIX_C1; token=SYNTH_MIX_C2","appUserId":"SYNTH_MIX_UID_77"}`,
      ].join('\n'),
    );
    const forbidden = [
      'SYNTH_OPEN_991', 'SYNTH_OPEN_992', 'SYNTH_ANS_SEC', 'SYNTH_STT_ID', 'SYNTH_STT_KEY', 'SYNTH_TTS_KEY',
      '123456789', '987654321', '135790', 'SYNTH_Q_COMMA_1', 'part=2', 'SYNTH_USER_9', 'SYNTH_NONCE_123',
      'SYNTH_DIGEST_RESP_99', 'SYNTH_MIX_C1', 'SYNTH_MIX_C2', 'SYNTH_MIX_UID_77',
    ];
    for (const item of forbidden) expect(out).not.toContain(item);
    expect(out).toContain('nodeId');
    expect(out).toContain('https://cdn.test/v.mp4');
    expect(out).toContain('后续步骤');
    expect(redactLogText(out)).toBe(out);
  });

  it('applies shared redaction to structure export keys/attrs, inputs, textareas, embedded UI and secrets', () => {
    const doc = document.implementation.createHTMLDocument('合成标题');
    doc.title = '结构诊断页';
    const container = doc.createElement('div');
    container.className = 'layout-container';
    container.innerHTML =
      '<div data-ipublish-question-group-type="single_choice_group" data-question-id="Q-STRUCT-42" ' +
      'data-app-user-id="SYNTH_DOM_APPID_1" data-sso-id="SYNTH_DOM_SSO_1" data-open-id="SYNTH_DOM_OPEN_1" ' +
      'data-api-key="SYNTH_DOM_KEY_1">题目结构块</div>' +
      '<input type="password" name="pwdField" value="SYNTH_INPUT_PWD_1" />' +
      '<input name="api_key" value="SYNTH_INPUT_KEY_1" />' +
      '<input type="hidden" name="csrfToken" value="SYNTH_CSRF_VALUE_1" />' +
      '<input name="normalAnswer" value="普通填空作答" />' +
      '<textarea name="ssoId">SYNTH_TEXTAREA_SSO</textarea>' +
      '<textarea class="answer-text">普通作答文本保留</textarea>' +
      '<iframe src="https://cdn.test/embed?X-Amz-Signature=SYNTH_FRAME_SIG_1&Expires=1"></iframe>' +
      '<div>文本内 appUserId=SYNTH_TEXT_UID_1</div>' +
      '<div id="unipus-ai-helper-host"><div class="uph-panel">SYNTH_UI_PANEL_TEXT</div></div>' +
      '<div data-unipus-helper-ui="1">SYNTH_UI_ATTR_TEXT</div>';
    doc.body.appendChild(container);

    const snap = capturePageStructureSnapshot({
      doc,
      pageKind: 'player_v2',
      secrets: ['SYNTH_CFG_SECRET_XYZ'],
      officialAnswer: {
        appUserId: 'SYNTH_OBJ_APPID',
        ssoId: 'SYNTH_OBJ_SSO',
        openId: 'SYNTH_OBJ_OPEN',
        api_key: 'SYNTH_OBJ_APIKEY',
        nested: { stt_tencent_secret_id: 'SYNTH_OBJ_STT' },
        k: 'SYNTH_OBJ_K',
        note: '普通说明',
      },
      logs: [
        { id: 1, time: '10:00:00', level: 'info', message: 'appUserId=SYNTH_LOG_UID openId=SYNTH_LOG_OPEN' },
      ],
    });

    const html = snap.sanitizedHtml;
    for (const secret of [
      'SYNTH_DOM_APPID_1', 'SYNTH_DOM_SSO_1', 'SYNTH_DOM_OPEN_1', 'SYNTH_DOM_KEY_1',
      'SYNTH_INPUT_PWD_1', 'SYNTH_INPUT_KEY_1', 'SYNTH_CSRF_VALUE_1', 'SYNTH_TEXTAREA_SSO',
      'SYNTH_FRAME_SIG_1', 'SYNTH_TEXT_UID_1', 'SYNTH_UI_PANEL_TEXT', 'SYNTH_UI_ATTR_TEXT',
      'SYNTH_OBJ_APPID', 'SYNTH_OBJ_SSO', 'SYNTH_OBJ_OPEN', 'SYNTH_OBJ_APIKEY', 'SYNTH_OBJ_STT', 'SYNTH_OBJ_K',
      'SYNTH_LOG_UID', 'SYNTH_LOG_OPEN',
    ]) {
      expect(html).not.toContain(secret);
      expect(JSON.stringify(snap)).not.toContain(secret);
    }

    // 保留结构诊断信息与 <redacted> 标记
    expect(html).toContain('data-question-id="Q-STRUCT-42"');
    expect(html).toContain('data-app-user-id=');
    expect(html).toContain('data-ipublish-question-group-type="single_choice_group"');
    expect(html).toContain('普通作答文本保留');
    expect(html).toContain('普通填空作答');
    expect(html).toContain('https://cdn.test/embed');
    expect(html).not.toContain('id="unipus-ai-helper-host"');
    expect(snap.officialAnswer?.appUserId).toBe('<redacted>');
    expect(snap.officialAnswer?.ssoId).toBe('<redacted>');
    expect(snap.officialAnswer?.openId).toBe('<redacted>');
    expect(snap.officialAnswer?.api_key).toBe('<redacted>');
    expect(snap.officialAnswer?.k).toBe('<redacted>');
    expect((snap.officialAnswer?.nested as Record<string, unknown>)?.stt_tencent_secret_id).toBe('<redacted>');
    expect(snap.officialAnswer?.note).toBe('普通说明');
  });

  it('covers TC3/Token auth, quoted Cookie boundary, escaped JSON, hyphenated headers, new keys and proto-relative URLs', () => {
    const tc3 =
      'Authorization: TC3-HMAC-SHA256 Credential=AKID_SYNTH_123/2026-12-29/asr/tc3_request, SignedHeaders=content-type;host, Signature=SYNTH_TC3_SIG_99, next log';
    const tc3Out = redactLogText(tc3);
    expect(tc3Out).not.toContain('AKID_SYNTH_123');
    expect(tc3Out).not.toContain('SYNTH_TC3_SIG_99');
    expect(tc3Out).toContain(', next log');

    const tokenAuth = redactLogText('Authorization: Token SYNTH_SCHEME_TOKEN_88 retrying');
    expect(tokenAuth).not.toContain('SYNTH_SCHEME_TOKEN_88');
    expect(tokenAuth).toContain('retrying');

    const cookieOut = redactLogText('Cookie: a="1"; b=SYNTH_COOKIE_VAL_42, retrying in 3s');
    expect(cookieOut).not.toContain('SYNTH_COOKIE_VAL_42');
    expect(cookieOut).toContain(', retrying in 3s');

    const escapedJson = JSON.stringify({
      nested: JSON.stringify({
        api_key: 'SYNTH_ESC_API_KEY_99',
        'x-api-key': 'SYNTH_X_API_KEY_77',
        'x-auth-token': 'SYNTH_X_AUTH_TOKEN_66',
        Authorization: 'Bearer SYNTH_ESC_BEARER_55',
        Cookie: 'a="1"; b=SYNTH_ESC_COOKIE_44',
        answer_api_open_id: 'SYNTH_ANS_OPEN_ID_33',
        stt_tencent_app_id: 'SYNTH_TC_APP_ID_22',
        note: 'ok',
      }),
    });
    const escapedOut = redactLogText(escapedJson);
    for (const secret of [
      'SYNTH_ESC_API_KEY_99',
      'SYNTH_X_API_KEY_77',
      'SYNTH_X_AUTH_TOKEN_66',
      'SYNTH_ESC_BEARER_55',
      'SYNTH_ESC_COOKIE_44',
      'SYNTH_ANS_OPEN_ID_33',
      'SYNTH_TC_APP_ID_22',
    ]) {
      expect(escapedOut).not.toContain(secret);
    }
    expect(escapedOut).toContain('ok');

    expect(isSensitiveLogKey('x-api-key')).toBe(true);
    expect(isSensitiveLogKey('x-auth-token')).toBe(true);
    expect(isSensitiveLogKey('answer_api_open_id')).toBe(true);
    expect(isSensitiveLogKey('stt_tencent_app_id')).toBe(true);

    const protoRel = redactLogText('加载失败 //cdn.test/path?token=SYNTH_PROTO_TOK&sig=SYNTH_PROTO_SIG // comment');
    expect(protoRel).not.toContain('SYNTH_PROTO_TOK');
    expect(protoRel).not.toContain('SYNTH_PROTO_SIG');
    expect(protoRel).toContain('//cdn.test/path?••••');
    expect(protoRel).toContain('// comment');

    // 短密钥门槛 >= 6 不误伤正常文本；Basic 不误伤英文词；Digest 不吞后续日志
    expect(redactLogText('result ok, code 1, lang en', ['ok', '1', 'en'])).toBe(
      'result ok, code 1, lang en',
    );
    expect(redactLogText('basic information and basic auth failed')).toBe(
      'basic information and basic auth failed',
    );
    expect(redactLogText('Basic dXNlcjpwYXNz')).toBe('Basic ••••');
    expect(redactLogText('Authorization: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz');

    const digestTrailing = redactLogText(
      'Authorization: Digest username="SYNTH_DG_USER", nonce="SYNTH_DG_NONCE", response="SYNTH_DG_RESP", retrying in 2s',
    );
    expect(digestTrailing).not.toContain('SYNTH_DG_USER');
    expect(digestTrailing).not.toContain('SYNTH_DG_NONCE');
    expect(digestTrailing).not.toContain('SYNTH_DG_RESP');
    expect(digestTrailing).toContain(', retrying in 2s');

    // py.ts redactErrorText 委托共享引擎
    const errOut = redactErrorText(
      'Authorization: Token SYNTH_ERR_TOK_99 //cdn.test/a?sig=SYNTH_ERR_SIG ok',
      ['ok', 'SYNTH_ERR_KEY'],
    );
    expect(errOut).not.toContain('SYNTH_ERR_TOK_99');
    expect(errOut).not.toContain('SYNTH_ERR_SIG');
    expect(errOut).toContain('ok');
  });

  it('redacts HTML comments, id/autocomplete/placeholder inputs, circular objects and data URIs in snapshots', () => {
    const doc = document.implementation.createHTMLDocument('快照回归');
    const container = doc.createElement('div');
    container.className = 'layout-container';
    container.innerHTML =
      '<!-- debug token=SYNTH_COMMENT_TOK data:image/png;base64,SYNTH_COMMENT_B64 -->' +
      '<input id="user_api_key" value="SYNTH_ID_KEY_VAL" />' +
      '<input autocomplete="current-password" value="SYNTH_AC_PWD_VAL" />' +
      '<input placeholder="请输入令牌" value="SYNTH_PH_VAL" />' +
      '<textarea aria-label="access token">SYNTH_TA_ARIA_VAL</textarea>' +
      '<input name="normalText" value="保留正常答案" />';
    doc.body.appendChild(container);

    const circular: Record<string, unknown> = {
      note: 'data:text/plain;base64,SYNTH_OBJ_DATA_URI ok',
    };
    circular.self = circular;

    const snap = capturePageStructureSnapshot({
      doc,
      pageKind: 'player_v2',
      officialAnswer: circular,
    });
    const serialized = JSON.stringify(snap);
    for (const secret of [
      'SYNTH_COMMENT_TOK',
      'SYNTH_COMMENT_B64',
      'SYNTH_ID_KEY_VAL',
      'SYNTH_AC_PWD_VAL',
      'SYNTH_PH_VAL',
      'SYNTH_TA_ARIA_VAL',
      'SYNTH_OBJ_DATA_URI',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(snap.sanitizedHtml).toContain('<data-uri>');
    expect(snap.sanitizedHtml).toContain('保留正常答案');
    expect(snap.officialAnswer?.self).toBe('[Circular]');
    expect(snap.officialAnswer?.note).toBe('<data-uri> ok');
  });

  it('does not globally redact ordinary hidden input values while still masking hidden attrs, sensitive names, and JWT values', () => {
    const doc = document.implementation.createHTMLDocument('隐藏字段回归');
    const container = doc.createElement('div');
    container.className = 'layout-container';
    container.innerHTML =
      '<input type="hidden" name="section" value="reading" />' +
      '<input type="hidden" name="csrf_token" value="tok_secret_123456" />' +
      '<input type="hidden" name="state" value="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456" />' +
      '<div class="question-text">Please finish the reading exercise. Ref=tok_secret_123456 Jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456</div>';
    doc.body.appendChild(container);

    const snap = capturePageStructureSnapshot({
      doc,
      pageKind: 'player_v2',
    });
    const serialized = JSON.stringify(snap);

    expect(snap.sanitizedHtml).toContain('name="section" value="<redacted>"');
    expect(snap.sanitizedHtml).toContain('Please finish the reading exercise.');
    expect(serialized).not.toContain('tok_secret_123456');
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456');
  });
});
