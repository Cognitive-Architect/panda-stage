import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        // Keep the first dependency separate. Inlining it into main would
        // notify Electron only after the large shared contracts had run.
        startEditor: path.resolve(__dirname, 'src/renderer/start-main.ts'),
        bridge: path.resolve(__dirname, 'bridge.html'),
        main: path.resolve(__dirname, 'index.html'),
        hidden: path.resolve(__dirname, 'hidden.html'),
        flaParser: path.resolve(__dirname, 'fla-parser.html'),
        flaStaticSnapshot: path.resolve(__dirname, 'fla-static-snapshot.html'),
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
