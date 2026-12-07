#!/usr/bin/env node
/**
 * Build the native hassault client and stage it as the game server's download.
 *
 * Usage:
 *   pnpm build:hassault:download                 # build, then stage
 *   pnpm build:hassault:download -- --no-build   # stage the build(s) already there
 *
 * Writes `apps/native-fps/dist/`:
 *
 *   hAssault.exe          Windows x86_64 release build (native on win32, or
 *                         cross-compiled on Linux via cargo-xwin / mingw-w64)
 *   hAssault-linux-x64    Linux x86_64 release build (when built on Linux x64)
 *   manifest.json         { windows: { ... } | null, linux?: { ... } }
 *
 * `deploy/game-server/Dockerfile` copies that directory into the image and
 * `backend/games_server/downloads.py` serves staged binaries under `/download/`.
 * `pnpm deploy:games` runs this before `fly deploy`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const crate = path.join(repoRoot, 'apps', 'native-fps');
const outDir = path.join(crate, 'dist');
const WIN_FILE = 'hAssault.exe';
const LINUX_FILE = 'hAssault-linux-x64';

const argv = process.argv.slice(2);
const skipBuild = argv.includes('--no-build');
const rel = (p) => path.relative(repoRoot, p).replaceAll('\\', '/');

function writeManifest(manifest) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function hasCommand(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, { stdio: 'ignore' });
  return !res.error && res.status === 0;
}

/** `version = "…"` from the `[package]` table. */
function crateVersion() {
  const toml = fs.readFileSync(path.join(crate, 'Cargo.toml'), 'utf8');
  return /^version\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? '';
}

/** The commit this was built from, with `+` when the tree had changes in it. */
function commit() {
  const git = (args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const head = git(['rev-parse', '--short', 'HEAD']);
  if (head.status !== 0) return '';
  const dirty = git([
    'status',
    '--porcelain',
    '--',
    'apps/native-fps',
    'apps/web/public',
    '.cargo',
  ]);
  return head.stdout.trim() + (dirty.stdout.trim() ? '+' : '');
}

function stageFile(source, destName) {
  fs.mkdirSync(outDir, { recursive: true });
  const staged = path.join(outDir, destName);
  fs.rmSync(staged, { force: true });
  fs.copyFileSync(source, staged);

  const hash = createHash('sha256');
  hash.update(fs.readFileSync(staged));
  const sha256 = hash.digest('hex');
  const { size } = fs.statSync(staged);

  console.log(
    `hassault: staged ${rel(staged)} — ${(size / 1024 / 1024).toFixed(1)} MiB, sha256 ${sha256.slice(0, 16)}…`,
  );

  return {
    file: destName,
    version: crateVersion(),
    commit: commit(),
    sizeBytes: size,
    sha256,
    builtAt: new Date().toISOString(),
  };
}

function tryCrossBuildWindows() {
  const manifestPath = path.join(crate, 'Cargo.toml');
  if (hasCommand('cargo', ['xwin', '--version'])) {
    console.log('hassault: cross-compiling Windows client via cargo-xwin (x86_64-pc-windows-msvc)…');
    const res = spawnSync(
      'cargo',
      ['xwin', 'build', '--release', '--target', 'x86_64-pc-windows-msvc', '--manifest-path', manifestPath],
      { stdio: 'inherit' },
    );
    if (res.status === 0) {
      const candidate = path.join(crate, 'target', 'x86_64-pc-windows-msvc', 'release', 'hassault-native.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  if (hasCommand('x86_64-w64-mingw32-gcc')) {
    if (hasCommand('rustup')) {
      spawnSync('rustup', ['target', 'add', 'x86_64-pc-windows-gnu'], { stdio: 'inherit' });
    }
    console.log('hassault: cross-compiling Windows client via mingw-w64 (x86_64-pc-windows-gnu)…');
    const res = spawnSync(
      'cargo',
      ['build', '--release', '--target', 'x86_64-pc-windows-gnu', '--manifest-path', manifestPath],
      { stdio: 'inherit' },
    );
    if (res.status === 0) {
      const candidate = path.join(crate, 'target', 'x86_64-pc-windows-gnu', 'release', 'hassault-native.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function findExistingWindowsBuild() {
  const candidates = [
    path.join(crate, 'target', 'release', 'hassault-native.exe'),
    path.join(crate, 'target', 'x86_64-pc-windows-msvc', 'release', 'hassault-native.exe'),
    path.join(crate, 'target', 'x86_64-pc-windows-gnu', 'release', 'hassault-native.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

if (process.platform === 'win32') {
  fs.rmSync(path.join(outDir, LINUX_FILE), { force: true });
  if (!skipBuild) {
    const built = spawnSync(process.execPath, [path.join(here, 'build-hassault.mjs'), '--release'], {
      stdio: 'inherit',
    });
    if (built.status !== 0) process.exit(built.status ?? 1);
  }
  const source = path.join(crate, 'target', 'release', 'hassault-native.exe');
  if (!fs.existsSync(source)) {
    console.error(`hassault: ${rel(source)} is not there. Run without --no-build.`);
    process.exit(1);
  }
  const windows = stageFile(source, WIN_FILE);
  writeManifest({ windows });
  console.log('hassault: `fly deploy` will serve it at /download/hAssault.exe');
  process.exit(0);
}

if (process.platform === 'linux' && process.arch === 'x64') {
  if (!skipBuild) {
    const built = spawnSync(process.execPath, [path.join(here, 'build-hassault.mjs'), '--release'], {
      stdio: 'inherit',
    });
    if (built.status !== 0) process.exit(built.status ?? 1);
  }
  const linuxSource = path.join(crate, 'target', 'release', 'hassault-native');
  if (!fs.existsSync(linuxSource)) {
    console.error(`hassault: ${rel(linuxSource)} is not there. Run without --no-build.`);
    process.exit(1);
  }
  const linux = stageFile(linuxSource, LINUX_FILE);

  const winSource = skipBuild ? findExistingWindowsBuild() : (tryCrossBuildWindows() ?? findExistingWindowsBuild());
  let windows = null;
  if (winSource) {
    windows = stageFile(winSource, WIN_FILE);
  } else {
    fs.rmSync(path.join(outDir, WIN_FILE), { force: true });
    console.warn(
      'hassault: NOTE — no Windows cross-toolchain found on Linux; shipping Linux native binary only. ' +
        'To also ship /download/hAssault.exe from Linux, install mingw-w64 (`sudo apt install mingw-w64`) ' +
        'and run `rustup target add x86_64-pc-windows-gnu`.',
    );
  }

  writeManifest({
    windows,
    linux,
    ...(windows ? {} : { reason: 'staged on linux without Windows cross-toolchain' }),
  });
  console.log(
    `hassault: \`fly deploy\` will serve /download/${LINUX_FILE}` +
      (windows ? ` and /download/${WIN_FILE}` : ''),
  );
  process.exit(0);
}

// macOS or non-x64 Linux fallback.
fs.rmSync(path.join(outDir, WIN_FILE), { force: true });
fs.rmSync(path.join(outDir, LINUX_FILE), { force: true });
writeManifest({
  windows: null,
  reason: `staged on ${process.platform}-${process.arch}: no matching server download binary`,
});
console.warn(
  `hassault: WARNING — staging on ${process.platform}-${process.arch}. This deploy will carry NO native download.`,
);
