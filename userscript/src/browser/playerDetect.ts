/**
 * 页面类型识别与播放器 → 目录定位。
 *
 * 对应 Python：
 * - `PublishPlayer.is_publish_page`（`UnipusAI_Helper.py:7283`）
 * - `PublishPlayer.find_frame`
 * - `CourseCatalogMixin._player_directory_target`（`course_catalog.py:280`）
 */

export type PageKind =
  | 'sso'
  | 'ucloud_home'
  | 'ucloud_directory'
  | 'player_v2'
  | 'player_v3_shell'
  | 'player_v3_frame'
  | 'player_v3_quiz_frame'
  | 'other';

const PUBLISH_FRAME_SELECTORS = [
  'iframe#ipublish-pc-book-easy-iframe',
  'iframe[id*="ipublish"][id*="iframe"]',
  'iframe[src*="ipub.unipus.cn"]',
];

const UNIT_TEST_FRAME_SELECTORS = [
  '#backlayer iframe',
  'iframe[src*="uexercise.unipus.cn"]',
];

const UCLOUD_HOMEWORK_TEST_SELECTOR =
  '.question-common-abs-question-container .unipus-test-layout .question-abs-question';

const V3_MARKER_SELECTOR =
  '[data-ipublish-question-group-type], [data-ipublish-event-type="question-submit"]';

const V3_QUIZ_MARKER_SELECTOR =
  '[data-lexical-node-type="quiz-paper-link"], .quiz-paper-link';

/** 目录页 DOM 铁证：只要出现任意一个容器就按目录页处理（与 Python 一致）。 */
export const DIRECTORY_CONTAINER_SELECTOR =
  '[class*="unitTabScrollContainer"], [class*="taskItemInnerLayout"], [class*="nodeItemInnerLayout"]';

/** 旧版 U 校园课程目录（`u.unipus.cn/user/student/mycourse/courseCatalog`）。 */
export const LEGACY_MENU_CATALOG_SELECTOR =
  '#menuBox.student-menu-ucontent, [class*="menupage--menupageBox"] li.group.courseware, ul > li.group.courseware';

/** `/app/cmgt/(resource|course)-detail/<id>`（id 不再限定纯数字，允许后续路径段）。 */
export const DIRECTORY_ROUTE_RE = /\/app\/cmgt\/(?:resource|course)-detail\/([^/?#]+)/i;

export function directoryResourceId(route: string): string {
  const url = parseUrl(route);
  if (!url) return '';
  return DIRECTORY_ROUTE_RE.exec(url.pathname)?.[1] ??
    (url.searchParams.get('courseResourceId') ?? url.searchParams.get('resourceId') ?? '').trim();
}

/** SSO 登录页路径：`/sso...` 或 `/login...`。 */
export const SSO_PATH_RE = /^\/(?:sso|login)(?:\/|$)/i;

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function safeDocument(doc?: Document | null): Document | null {
  if (doc) return doc;
  return typeof document !== 'undefined' ? document : null;
}

function hasAny(doc: Document | null, selector: string): boolean {
  if (!doc) return false;
  try {
    return Boolean(doc.querySelector(selector));
  } catch {
    return false;
  }
}

/** 当前文档是否已经渲染出课程目录容器（与 URL 无关）。 */
export function hasDirectoryContainers(doc?: Document | null): boolean {
  return hasAny(safeDocument(doc), DIRECTORY_CONTAINER_SELECTOR);
}

/** 当前文档是否为旧版 U 校园课程目录列表（`#menuBox` / `li.group.courseware`）。 */
export function hasLegacyMenuCatalog(doc?: Document | null): boolean {
  return hasAny(safeDocument(doc), LEGACY_MENU_CATALOG_SELECTOR);
}

/** 页面是否真实渲染了登录表单（`#username` + `#password` 同时存在）。 */
export function hasLoginForm(doc?: Document | null): boolean {
  const target = safeDocument(doc);
  return hasAny(target, '#username') && hasAny(target, '#password');
}

/**
 * v3 外壳判定：路径含 `publishpc_default` 且 host 属于 `*.unipus.cn`。
 *
 * 对齐 Python 的纯子串规则，同时兼容 `ipublish.unipus.cn/.../publishpc_default/...`
 * 这类脚本 `@match` 覆盖但 `ucontent.unipus.cn` 独有判断会漏掉的外壳。
 */
export function isPublishShellUrl(url?: string | null): boolean {
  const route = String(url ?? '');
  if (!route.includes('publishpc_default')) return false;
  const parsed = parseUrl(route);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'unipus.cn' || host.endsWith('.unipus.cn');
}

function looksLikeQuiz(url: URL, doc: Document | null): boolean {
  if (/\/(?:testing|quiz)\//i.test(url.pathname) || /[?&](?:quiz|testing)=/i.test(url.search)) {
    return true;
  }
  if (/quiz/i.test(url.pathname)) return true;
  return hasAny(doc, V3_QUIZ_MARKER_SELECTOR);
}

/** 依次查找 v3 内容 iframe。 */
export function findPublishIframe(doc?: Document | null): HTMLIFrameElement | null {
  const target = safeDocument(doc);
  if (!target) return null;
  for (const selector of PUBLISH_FRAME_SELECTORS) {
    try {
      const frame = target.querySelector(selector);
      // 油猴沙箱里 `instanceof HTMLIFrameElement` 恒为 false，改用跨 realm 安全的判定
      if (frame && frame.nodeType === 1 && frame.tagName === 'IFRAME') {
        return frame as HTMLIFrameElement;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/** 查找 v2 单元测试（`#backlayer` / `uexercise.unipus.cn`）内容 iframe。 */
export function findUnitTestIframe(doc?: Document | null): HTMLIFrameElement | null {
  const target = safeDocument(doc);
  if (!target) return null;
  for (const selector of UNIT_TEST_FRAME_SELECTORS) {
    try {
      const frame = target.querySelector(selector);
      if (frame && frame.nodeType === 1 && frame.tagName === 'IFRAME') {
        return frame as HTMLIFrameElement;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function contentDocumentOf(frame: HTMLIFrameElement | null): Document | null {
  if (!frame) return null;
  try {
    return frame.contentDocument ?? null;
  } catch {
    return null;
  }
}

/**
 * `PublishPlayer.is_publish_page` 的 1:1 移植。
 *
 * 1. URL 含 `publishpc_default` 且 host 属于 `*.unipus.cn` → v3 外壳；
 * 2. 找到内容 iframe 后检查 v3 铁证标记。
 *
 * 浏览器跨域时无法读取 `contentDocument`，此时由调用方在 iframe 自己的
 * 文档上下文里再次调用（`ipub.unipus.cn` 下 `doc` 含标记即可）。
 */
export function isPublishPage(url?: string | null, doc?: Document | null): boolean {
  if (isPublishShellUrl(url)) return true;
  const target = safeDocument(doc);
  if (hasAny(target, V3_MARKER_SELECTOR)) return true;
  const frameDoc = contentDocumentOf(findPublishIframe(target));
  return hasAny(frameDoc, V3_MARKER_SELECTOR);
}

function documentUrl(doc?: Document | null): string {
  const target = safeDocument(doc);
  try {
    return target?.defaultView?.location?.href ?? '';
  } catch {
    return '';
  }
}

/**
 * 精准判定当前文档所在页面类型。
 *
 * 优先级约定：
 * 1. 显式 SSO / 登录路径（`/sso…`、`/login…`）一律算登录页；
 * 2. 目录页的 DOM 铁证优先于「隐藏的登录表单」——U 校园的目录页常驻一份
 *    隐藏的 `#username` / `#password`，先判表单会把目录误判成登录页；
 * 3. 其余 `*.unipus.cn` 页面只有在没有任何目录 / 播放器特征时才按登录表单判登录页。
 */
export function classifyPage(url?: string | null, doc?: Document | null): PageKind {
  const route = String(url ?? documentUrl(doc));
  const parsed = parseUrl(route);
  if (!parsed) return 'other';
  const host = parsed.hostname.toLowerCase();
  const target = safeDocument(doc);
  const unipusHost = host === 'unipus.cn' || host.endsWith('.unipus.cn');

  // 显式登录路径：不受目录容器影响（`sso.unipus.cn/sso/login`、`ucontent…/cas-auth/login`）。
  if (
    unipusHost &&
    (SSO_PATH_RE.test(parsed.pathname) || /\/login(?:\/|$)/i.test(parsed.pathname))
  ) {
    return 'sso';
  }

  // U 校园 AI 版（uai）与 U 云（ucloud）同域族：登录态首页 / 课程目录也可能在 uai 下，
  // 因此只有真实登录表单才算登录页，且必须排在目录容器判断之后（优先级不可调换）。
  if (host === 'uai.unipus.cn' || host === 'ucloud.unipus.cn') {
    // Python 完全不看 URL：DOM 里出现目录容器即目录页，URL 仅作提示
    if (hasDirectoryContainers(target)) return 'ucloud_directory';
    if (
      host === 'ucloud.unipus.cn' &&
      /^\/app\/homework\/my-homework\/do\/[^/]+$/i.test(parsed.pathname) &&
      hasAny(target, UCLOUD_HOMEWORK_TEST_SELECTOR)
    ) {
      return 'player_v2';
    }
    if (hasLoginForm(target)) return 'sso';
    if (DIRECTORY_ROUTE_RE.test(parsed.pathname)) return 'ucloud_directory';
    return 'ucloud_home';
  }

  if (host === 'u.unipus.cn') {
    if (hasLegacyMenuCatalog(target) || /\/courseCatalog\b/i.test(parsed.pathname)) {
      return 'ucloud_directory';
    }
    if (hasLoginForm(target)) return 'sso';
    return 'other';
  }

  // 任意带 `publishpc_default` 的 `*.unipus.cn` 外壳（含 ipublish.unipus.cn）
  if (isPublishShellUrl(route)) return 'player_v3_shell';

  if (host === 'ipub.unipus.cn') {
    return looksLikeQuiz(parsed, target) ? 'player_v3_quiz_frame' : 'player_v3_frame';
  }

  if (host === 'ucontent.unipus.cn') {
    if (hasAny(target, V3_MARKER_SELECTOR)) {
      return looksLikeQuiz(parsed, target) ? 'player_v3_quiz_frame' : 'player_v3_frame';
    }
    if (findPublishIframe(target)) return 'player_v3_shell';
    const hash = (() => {
      try {
        return decodeURIComponent(parsed.hash || '');
      } catch {
        return parsed.hash || '';
      }
    })();
    if (hash.includes('/course-v3:') || hash.includes('course-v3:')) {
      return 'player_v3_shell';
    }
    if (
      hash.includes('/course-v2:') ||
      hash.includes('course-v2:') ||
      /(?:^|\/)pc\.html$/i.test(parsed.pathname) ||
      parsed.searchParams.has('courseResourceId')
    ) {
      return 'player_v2';
    }
  }

  // 兜底：其余 `*.unipus.cn` 页面只要真实渲染了登录表单就仍算登录页。
  if (unipusHost && hasLoginForm(target)) return 'sso';

  return 'other';
}

function nonEmptyParam(params: URLSearchParams, name: string): string {
  return (params.get(name) ?? '').trim();
}

/**
 * `_player_directory_target` 的 1:1 移植（含 `sourceCallBackUrl` 递归提取）。
 *
 * 返回 `[courseResourceId, 当前单元 id]`；不匹配时返回 `['', '']`。
 */
export function playerDirectoryTarget(route: string): [string, string] {
  const parsed = parseUrl(String(route ?? ''));
  if (!parsed || parsed.hostname !== 'ucontent.unipus.cn') return ['', ''];

  let resource = nonEmptyParam(parsed.searchParams, 'courseResourceId');
  let callback = nonEmptyParam(parsed.searchParams, 'sourceCallBackUrl');
  let guard = 0;
  while (!resource && callback && guard < 4) {
    guard += 1;
    let nested: URL | null = null;
    try {
      nested = new URL(callback, parsed.href);
    } catch {
      break;
    }
    resource = nonEmptyParam(nested.searchParams, 'courseResourceId');
    callback = nonEmptyParam(nested.searchParams, 'sourceCallBackUrl');
  }

  if (!/^\d+$/.test(resource)) return ['', ''];

  let fragment = parsed.hash.replace(/^#/, '');
  try {
    fragment = decodeURIComponent(fragment);
  } catch {
    // 保留原始 fragment
  }
  const match = /\/courseware\/([^/]+)/.exec(fragment);
  return [resource, match ? match[1] : ''];
}
