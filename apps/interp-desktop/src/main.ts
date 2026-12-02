import * as path from 'node:path';

import { startDesktopApp } from '../../desktop/src/bootstrap.js';

startDesktopApp({
  appId: 'com.horrible.interp',
  linuxDesktopId: 'horrible-interp',
  title: 'Horrible Interp',
  appScheme: 'app',
  appHost: 'horrible-interp',
  devUrl: process.env.HORRIBLE_INTERP_DEV_URL ?? 'http://localhost:5174',
  buildDir: path.resolve(__dirname, '..', '..', '..', 'build'),
  supervisorOptions: {
    defaultPort: 8010,
    uvicornApp: 'backend.interp_app:app',
    healthMarker: '"horrible-interp"',
    extraEnv: {
      HORRIBLE_APP_PROFILE: 'interp',
      HORRIBLE_BUS: 'off',
    },
  },
});
