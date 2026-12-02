import react from '@vitejs/plugin-react';
import { horribleModules } from '@horribledashboard/sdk/vite-modules';
import { existsSync } from 'node:fs';
import { Agent } from 'node:http';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const rootEnv = resolve(__dirname, '../../.env');
if (existsSync(rootEnv)) {
  try {
    process.loadEnvFile(rootEnv);
  } catch (e) {
    console.warn('⚠️ Failed to load root .env file:', e);
  }
}

export default defineConfig({
  plugins: [react(), horribleModules({ root: resolve(__dirname, '../../modules') })],
  optimizeDeps: {
    entries: ['index.html'],
    include: [
      '@codemirror/state',
      '@codemirror/view',
      '@codemirror/commands',
      '@codemirror/language',
      '@codemirror/autocomplete',
      '@codemirror/lint',
      '@codemirror/theme-one-dark',
      '@codemirror/lang-python',
      '@codemirror/lang-markdown',
      '@codemirror/lang-javascript',
      'codemirror',
      '@horrible/core > @mui/material',
      '@horrible/core > @emotion/react',
      '@horrible/core > @emotion/styled',
    ],
  },
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('vite/preload-helper') || id.includes('commonjsHelpers')) {
            return 'runtime';
          }
          if (id.includes('node_modules/three') || id.includes('three/examples')) {
            return 'vendor-three';
          }
          if (id.includes('node_modules/@mui') || id.includes('node_modules/@emotion')) {
            return 'vendor-mui';
          }
          if (
            id.includes('node_modules/codemirror') ||
            id.includes('node_modules/@codemirror') ||
            id.includes('node_modules/@lezer')
          ) {
            return 'vendor-codemirror';
          }
          if (id.includes('node_modules/@xterm')) {
            return 'vendor-xterm';
          }
          if (id.includes('node_modules/pdfjs-dist')) {
            return 'vendor-pdfjs';
          }
          if (id.includes('node_modules/@xyflow')) {
            return 'vendor-xyflow';
          }
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'vendor-react';
          }
        },
      },
    },
  },
  server: {
    host: process.env.HORRIBLE_DEV_HOST || '127.0.0.1',
    port: Number(process.env.PORT) || 5174,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.HORRIBLE_INTERP_BACKEND_PORT || '8010'}`,
        agent: new Agent({ keepAlive: true }),
        xfwd: true,
      },
      '/ws': {
        target: `ws://127.0.0.1:${process.env.HORRIBLE_INTERP_BACKEND_PORT || '8010'}`,
        ws: true,
      },
    },
  },
});
