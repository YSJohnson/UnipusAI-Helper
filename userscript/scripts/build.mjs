import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..');
const distDir = path.join(repoRoot, 'dist');
const outFile = path.join(distDir, 'unipus-ai-helper.user.js');

const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));

// `0.1.0` → `0.1`，`0.2.0` → `0.2`，`0.1.1` 保持 `0.1.1`（去掉末尾的 `.0`）
const appVersion = String(pkg.version || '0.1').replace(/\.0$/, '');

export const USERSCRIPT_BANNER = `// ==UserScript==
// @name         UnipusAI-Helper (U校园 AI 版全功能助手)
// @namespace    https://github.com/YSJohnson/UnipusAI-Helper
// @version      ${appVersion}
// @description  轻量级 U 校园 AI 版油猴/脚本猫自动化学习助手：支持双代播放器(course-v2/v3)、官方答案接口、OpenAI 兼容大模型、全题型自动作答、虚拟麦克风口语注入、目标正确率控分与磨砂悬浮工作台。
// @author       YSJohnson
// @license      AGPL-3.0-or-later
// @homepageURL  https://github.com/YSJohnson/UnipusAI-Helper
// @supportURL   https://github.com/YSJohnson/UnipusAI-Helper/issues
// @downloadURL  https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js
// @updateURL    https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js
// @match        https://ucloud.unipus.cn/*
// @match        https://ucontent.unipus.cn/*
// @match        https://uai.unipus.cn/*
// @match        https://ipub.unipus.cn/*
// @match        https://ipublish.unipus.cn/*
// @match        https://*.unipus.cn/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      unipus.cn
// @connect      ucontent.cdn.unipus.cn
// @connect      api.deepseek.com
// @connect      api.openai.com
// @connect      openrouter.ai
// @connect      generativelanguage.googleapis.com
// @connect      dashscope.aliyuncs.com
// @connect      ark.cn-beijing.volces.com
// @connect      api.siliconflow.cn
// @connect      api.groq.com
// @connect      asr.tencentcloudapi.com
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// ==/UserScript==
`;

async function main() {
  await mkdir(distDir, { recursive: true });

  const result = await build({
    entryPoints: [path.join(projectRoot, 'src', 'index.ts')],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    platform: 'browser',
    charset: 'utf8',
    minify: false,
    sourcemap: false,
    write: false,
    legalComments: 'none',
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
  });

  const code = result.outputFiles[0].text;
  const finalScript = `${USERSCRIPT_BANNER}\n${code}`;
  await writeFile(outFile, finalScript, 'utf8');
  const kb = (Buffer.byteLength(finalScript, 'utf8') / 1024).toFixed(1);
  console.log(`[build] Generated ${outFile} (${kb} KB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[build] Failed:', err);
    process.exit(1);
  });
}
