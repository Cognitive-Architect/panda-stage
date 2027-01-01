const { build } = require('vite');

// Build separately so the worker never shares chunks with Electron Main.
async function bundle(entry, file) {
  await build({
    configFile: false,
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: 'node22',
      outDir: 'dist-electron/main',
      emptyOutDir: false,
      copyPublicDir: false,
      minify: true,
      rolldownOptions: {
        external: [
          'electron', 'onnxruntime-node', '@resvg/resvg-wasm', '@resvg/resvg-js',
          '@ffmpeg-installer/win32-x64', '@ffprobe-installer/win32-x64',
          // Paper loads runtime-specific adapters relative to its own package.
          'paper/dist/paper-core',
        ],
        output: { format: 'cjs', codeSplitting: false, entryFileNames: file },
      },
    },
  });
}

async function main() {
  await bundle('src/main/windows/start-editor.ts', 'start-editor.js');
  await bundle('scripts/panda-stage-main.cjs', 'bundle.js');
  await bundle('src/main/services/autorig/AutoRigComputeWorker.ts', 'autorig-worker.js');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
