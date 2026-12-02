import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (existsSync('.env')) {
  try {
    process.loadEnvFile('.env');
  } catch (e) {
    console.warn('⚠️ Failed to load .env file:', e);
  }
}

function writableOrFallback(candidate, fallback) {
  try {
    if (existsSync(candidate)) {
      accessSync(candidate, constants.W_OK);
      return candidate;
    }
  } catch {
    return fallback;
  }
  return candidate;
}

function pnpmEnv() {
  const home = homedir();
  const defaultPnpmHome = process.env.PNPM_HOME || join(home, '.local', 'share', 'pnpm');
  const defaultXdg = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
  const extra = {};
  if (process.platform !== 'win32') {
    const safePnpm = writableOrFallback(defaultPnpmHome, '/tmp/pnpm');
    const safeXdg = writableOrFallback(defaultXdg, '/tmp/xdg');
    if (safePnpm !== defaultPnpmHome) extra.PNPM_HOME = safePnpm;
    if (safeXdg !== defaultXdg) extra.XDG_DATA_HOME = safeXdg;
  }
  return extra;
}

function linuxSandboxUnavailable() {
  if (process.platform !== 'linux') return false;
  if (process.getuid?.() === 0) return true;
  const read = (p) => {
    try {
      return readFileSync(p, 'utf8').trim();
    } catch {
      return null;
    }
  };
  const usernsBlocked =
    read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' ||
    read('/proc/sys/kernel/unprivileged_userns_clone') === '0' ||
    read('/proc/sys/user/max_user_namespaces') === '0';
  if (!usernsBlocked) return false;
  try {
    const electronDir = dirname(
      createRequire(join(process.cwd(), 'apps', 'interp-desktop', 'package.json')).resolve(
        'electron/package.json',
      ),
    );
    const helper = statSync(join(electronDir, 'dist', 'chrome-sandbox'));
    const setuidRoot = helper.uid === 0 && (helper.mode & 0o4000) !== 0;
    return !setuidRoot;
  } catch {
    return true;
  }
}

async function waitForUrl(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await globalThis.fetch(url);
      if (res.ok || res.status < 500) return true;
    } catch {
      // Vite still booting.
    }
    await delay(250);
  }
  return false;
}

const isDesktop = process.argv.includes('--desktop');
const useShell = process.platform === 'win32';
const env = {
  ...process.env,
  ...pnpmEnv(),
  HORRIBLE_APP_PROFILE: 'interp',
  HORRIBLE_BUS: 'off',
  HORRIBLE_INTERP_BACKEND_PORT: process.env.HORRIBLE_INTERP_BACKEND_PORT || '8010',
  npm_config_manage_package_manager_versions: 'false',
};

if (existsSync('pyproject.toml')) {
  spawnSync('uv', ['sync', '--inexact'], { stdio: 'inherit', shell: useShell, env });
}

const children = [];

function shutdown(code = 0) {
  for (const child of children) {
    if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }
  }
  process.exit(code);
}

if (isDesktop) {
  const web = spawn('pnpm', ['--filter', '@horrible/interp-web', 'dev'], {
    stdio: 'inherit',
    shell: useShell,
    env,
  });
  children.push(web);

  const built = spawnSync('pnpm', ['--filter', '@horrible/interp-desktop', 'build'], {
    stdio: 'inherit',
    shell: useShell,
    env,
  });
  if (built.status !== 0) shutdown(built.status ?? 1);

  const devUrl = env.HORRIBLE_INTERP_DEV_URL || 'http://127.0.0.1:5174';
  const ready = await waitForUrl(devUrl, 15_000);
  if (!ready) {
    console.error(`❌ Timed out waiting for Vite dev server at ${devUrl}`);
    shutdown(1);
  }

  const desktopDir = join(process.cwd(), 'apps', 'interp-desktop');
  const electronBinary = createRequire(join(desktopDir, 'package.json'))('electron');
  const shellArgs = linuxSandboxUnavailable() ? ['--no-sandbox'] : [];
  const electron = spawn(electronBinary, ['.', ...shellArgs], {
    cwd: desktopDir,
    stdio: 'inherit',
    env,
  });
  children.push(electron);
  electron.on('exit', (code) => shutdown(code ?? 0));
  web.on('exit', (code) => shutdown(code ?? 1));
} else {
  const backendPort = env.HORRIBLE_INTERP_BACKEND_PORT;
  const backend = spawn(
    'uv',
    [
      'run',
      'uvicorn',
      'backend.interp_app:app',
      '--reload',
      '--reload-dir',
      'backend',
      '--reload-exclude',
      'logs*/*',
      '--port',
      backendPort,
    ],
    { stdio: 'inherit', shell: useShell, env },
  );
  const web = spawn('pnpm', ['--filter', '@horrible/interp-web', 'dev'], {
    stdio: 'inherit',
    shell: useShell,
    env,
  });
  children.push(backend, web);
  for (const child of children) {
    child.on('exit', (code) => shutdown(code ?? 0));
  }
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
