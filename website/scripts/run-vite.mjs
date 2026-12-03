import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Vite/esbuild need a writable OS temp directory, and some Windows setups
 * (restricted TEMP, endpoint protection, CI sandboxes) deny esbuild cleanup
 * there. Pin all temporary files inside the already-ignored node_modules
 * cache instead, then delegate to the real Vite CLI.
 */
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDir = resolve(root, 'node_modules/.cache/tmp');
mkdirSync(tempDir, { recursive: true });

const env = {
  ...process.env,
  TEMP: tempDir,
  TMP: tempDir,
  TMPDIR: tempDir,
};

const command = process.argv[2];
const extraArgs = process.argv.slice(3);
const executable = process.execPath;

function run(args) {
  const result = spawnSync(executable, args, {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (command === 'build') {
  run([resolve(root, 'node_modules/typescript/bin/tsc'), '--noEmit']);
}

if (!['dev', 'build', 'preview'].includes(command)) {
  console.error(`Unknown command: ${command ?? '(missing)'}`);
  process.exit(1);
}

run([
  resolve(root, 'node_modules/vite/bin/vite.js'),
  ...(command === 'build' ? ['build'] : [command]),
  ...extraArgs,
]);
