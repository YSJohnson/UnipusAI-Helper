import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const REPO_URL = 'https://github.com/YSJohnson/UnipusAI-Helper';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将裸写的 `#123` / `issue #123` / `PR #123` 规范转换为可点击的 GitHub 链接，
 * 跳过已经处于 Markdown 链接或反引号代码中的引用。
 */
export function linkifyIssueRefs(markdown, repoUrl = REPO_URL) {
  const parts = markdown.split(/(`[^`]*`|\[[^\]]*\]\([^)]*\))/g);
  return parts
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment.replace(
        /\b(PR)\s+#(\d+)\b|\b(issue)\s+#(\d+)\b|(^|[^\w/[])#(\d+)\b/gi,
        (_, prLabel, prNum, issueLabel, issueNum, prefix, bareNum) => {
          if (prNum) return `[${prLabel} #${prNum}](${repoUrl}/pull/${prNum})`;
          if (issueNum) return `[${issueLabel} #${issueNum}](${repoUrl}/issues/${issueNum})`;
          return `${prefix}[#${bareNum}](${repoUrl}/issues/${bareNum})`;
        },
      );
    })
    .join('');
}

/**
 * 从 CHANGELOG.md 提取指定 Userscript 版本章节正文（不含顶层 `## ` 标题行）。
 */
export function extractUserscriptChangelog(changelogText, appVersion) {
  const normalized = String(changelogText).replace(/\r\n/g, '\n');
  const headingRe = new RegExp(
    `^##\\s+Userscript\\s+v${escapeRegExp(appVersion)}(?:\\b|[（(\\s]).*$`,
    'm',
  );
  const match = headingRe.exec(normalized);
  if (!match) return null;

  const afterHeading = normalized.slice(match.index + match[0].length);
  const nextBoundary = afterHeading.search(/\n---\s*(?:\n|$)|\n##\s+/);
  const rawBody = (nextBoundary >= 0 ? afterHeading.slice(0, nextBoundary) : afterHeading).trim();
  if (!rawBody) return null;
  return linkifyIssueRefs(rawBody);
}

/**
 * 组装最终用于 GitHub Release 页面的完整 Markdown 说明。
 */
export function buildReleaseNotes(changelogText, appVersion, tag) {
  const body = extractUserscriptChangelog(changelogText, appVersion);
  if (!body) return null;
  const downloadUrl = `${REPO_URL}/releases/download/${tag}/unipus-ai-helper.user.js`;
  return [
    `## 更新内容`,
    '',
    body,
    '',
    '---',
    '',
    '### 安装与更新',
    `- **直接安装 / 覆盖更新**：下载本页附件 [\`unipus-ai-helper.user.js\`](${downloadUrl})，拖入 Chrome / Edge 的篡改猴（Tampermonkey）或脚本猫（ScriptCat）即可完成安装或升级。`,
    `- **完整更新日志**：查看 [CHANGELOG.md](${REPO_URL}/blob/main/CHANGELOG.md)`,
    '',
  ].join('\n');
}

async function main() {
  const versionArg = process.argv[2];
  const outArg = process.argv[3] || path.join(repoRoot, 'dist', 'release-notes.md');
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'userscript', 'package.json'), 'utf8'));
  const appVersion = String(versionArg || pkg.version || '0.1').replace(/^v/i, '').replace(/\.0$/, '');
  const tag = process.argv[4] || `userscript-v${appVersion}`;

  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
  const changelogText = await readFile(changelogPath, 'utf8');
  const notes = buildReleaseNotes(changelogText, appVersion, tag);

  if (!notes) {
    console.warn(`[release-notes] 未在 CHANGELOG.md 找到 "Userscript v${appVersion}" 章节，跳过生成。`);
    process.exit(2);
  }

  const outPath = path.resolve(repoRoot, outArg);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, notes, 'utf8');
  console.log(`[release-notes] Generated ${outPath} for ${tag} (${Buffer.byteLength(notes, 'utf8')} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[release-notes] Failed:', err);
    process.exit(1);
  });
}
