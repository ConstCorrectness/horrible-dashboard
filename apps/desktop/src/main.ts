/**
 * Desktop shell entry for `horrible-dashboard`. Delegates to `bootstrap.ts` so
 * `apps/interp-desktop` shares the exact supervision, CDP, pop-out, and updater logic.
 */
import * as path from 'node:path';

import { startDesktopApp } from './bootstrap.js';

startDesktopApp({
  appId: 'com.horrible.dashboard',
  linuxDesktopId: 'horrible-dashboard',
  title: 'horrible-dashboard',
  appScheme: 'app',
  appHost: 'horrible',
  devUrl: process.env.HORRIBLE_DESKTOP_DEV_URL ?? 'http://localhost:5173',
  buildDir: path.join(__dirname, '..', 'build'),
});
