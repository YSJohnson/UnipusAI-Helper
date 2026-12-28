import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..');
const distDir = path.join(repoRoot, 'dist');
const outFile = path.join(distDir, 'unipus-ai-helper.user.js');
const readableOutFile = path.join(distDir, 'unipus-ai-helper.readable.user.js');

const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
const faviconSvgPath = path.join(repoRoot, 'website', 'public', 'favicon.svg');
const faviconSvg = (await readFile(faviconSvgPath, 'utf8')).replace(/>\s+</g, '><').trim();
const appIconDataUri = `data:image/svg+xml;base64,${Buffer.from(faviconSvg, 'utf8').toString('base64')}`;

const appVersion = pkg.version;

function buildBanner({ includeExternalUpdateUrls }) {
  const updateUrlLines = includeExternalUpdateUrls
    ? [
        '// @downloadURL  https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js',
        '// @updateURL    https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js',
      ]
    : [];

  return (
    [
      '// ==UserScript==',
      '// @name         UnipusAI-Helper (U校园 AI 版全功能助手)',
      '// @namespace    https://github.com/YSJohnson/UnipusAI-Helper',
      `// @version      ${appVersion}`,
      '// @description  U 校园 AI 版自动化学习助手：支持双代播放器(course-v2/v3)、官方答案接口、OpenAI 兼容大模型、全题型自动作答、虚拟麦克风口语注入、学习时长模式与悬浮工作台。',
      '// @author       YSJohnson',
      '// @license      AGPL-3.0-or-later',
      `// @icon         ${appIconDataUri}`,
      '// @homepageURL  https://github.com/YSJohnson/UnipusAI-Helper',
      '// @supportURL   https://github.com/YSJohnson/UnipusAI-Helper/issues',
      ...updateUrlLines,
      '// @match        https://ucloud.unipus.cn/*',
      '// @match        https://ucontent.unipus.cn/*',
      '// @match        https://uai.unipus.cn/*',
      '// @match        https://ipub.unipus.cn/*',
      '// @match        https://ipublish.unipus.cn/*',
      '// @match        https://*.unipus.cn/*',
      '// @run-at       document-start',
      '// @grant        GM_xmlhttpRequest',
      '// @grant        GM_getValue',
      '// @grant        GM_setValue',
      '// @grant        GM_deleteValue',
      '// @grant        GM_listValues',
      '// @grant        GM_registerMenuCommand',
      '// @grant        unsafeWindow',
      '// @connect      unipus.cn',
      '// @connect      ucontent.cdn.unipus.cn',
      '// @connect      api.deepseek.com',
      '// @connect      api.openai.com',
      '// @connect      openrouter.ai',
      '// @connect      generativelanguage.googleapis.com',
      '// @connect      dashscope.aliyuncs.com',
      '// @connect      aliyuncs.com',
      '// @connect      ark.cn-beijing.volces.com',
      '// @connect      api.siliconflow.cn',
      '// @connect      api.groq.com',
      '// @connect      asr.tencentcloudapi.com',
      '// @connect      127.0.0.1',
      '// @connect      localhost',
      '// @connect      *',
      '// ==/UserScript==',
    ].join('\n') + '\n'
  );
}

export const USERSCRIPT_BANNER = buildBanner({ includeExternalUpdateUrls: true });
export const READABLE_USERSCRIPT_BANNER = buildBanner({ includeExternalUpdateUrls: false });

async function bundleVariant({ targetFile, banner, minify }) {
  const result = await build({
    entryPoints: [path.join(projectRoot, 'src', 'index.ts')],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    platform: 'browser',
    charset: 'utf8',
    minify,
    sourcemap: false,
    write: false,
    legalComments: 'none',
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
  });

  const code = result.outputFiles[0].text;
  const finalScript = `${banner}\n${code}`;
  await writeFile(targetFile, finalScript, 'utf8');
  const kb = (Buffer.byteLength(finalScript, 'utf8') / 1024).toFixed(1);
  console.log(`[build] Generated ${targetFile} (${kb} KB)`);
}

async function main() {
  await mkdir(distDir, { recursive: true });
  await Promise.all([
    bundleVariant({
      targetFile: outFile,
      banner: USERSCRIPT_BANNER,
      minify: true,
    }),
    bundleVariant({
      targetFile: readableOutFile,
      banner: READABLE_USERSCRIPT_BANNER,
      minify: false,
    }),
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[build] Failed:', err);
    process.exit(1);
  });
}
