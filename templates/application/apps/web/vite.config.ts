import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const webDir = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = path.resolve(webDir, '../..');

export default defineConfig(({ command }) => ({
  root: webDir,
  base: command === 'serve' ? '/' : './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    fs: { allow: [projectRoot] },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:' + (process.env.PORT ?? '8787'),
        changeOrigin: true,
      },
      '/config.js': {
        target: 'http://127.0.0.1:' + (process.env.PORT ?? '8787'),
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.join(projectRoot, 'dist', 'web'),
    emptyOutDir: true,
    sourcemap: true,
    cssMinify: false,
  },
}));
