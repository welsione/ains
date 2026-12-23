import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const webDir = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = path.resolve(webDir, '..');

export default defineConfig(({ command }) => ({
  root: webDir,
  // Tunnel publishing lives under a subpath (/ai-platform-demo/); relative assets work at
  // both '/' locally and '/<tunnel>/' publicly. Dev server stays root-based for HMR.
  base: command === 'serve' ? '/' : './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.join(projectRoot, 'dist'),
    emptyOutDir: true,
    sourcemap: true,
    // Amis 6.x ships an old IE CSS hack (`@media ... 0\\0`) that LightningCSS rejects.
    // Keeping CSS unminified is acceptable for this local demo.
    cssMinify: false,
  },
}));
