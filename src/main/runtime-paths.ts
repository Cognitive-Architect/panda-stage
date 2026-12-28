import path from 'node:path';

// This module and both production entries live directly in dist-electron/main.
export const appRoot = path.resolve(__dirname, '../..');
export const rendererDir = path.join(appRoot, 'dist/renderer');
export const preloadDir = path.join(__dirname, '../preload');

// Node's worker loader gets a real file even when the editor runs inside ASAR.
const workerDir = path.basename(appRoot) === 'app.asar'
  ? path.join(`${appRoot}.unpacked`, 'dist-electron/main')
  : __dirname;
export const autoRigWorkerScript = path.basename(__filename) === 'bundle.js'
  ? path.join(workerDir, 'autorig-worker.js')
  : path.join(__dirname, 'services/autorig/AutoRigComputeWorker.js');
