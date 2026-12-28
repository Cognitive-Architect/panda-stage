import { runAutoRigTask } from './AutoRigWorkerClient';
import { readPsdFile } from './LayeredPsdImport';

export async function previewPsd(source: string, sourceVersion: string, layerImages: boolean, signal: AbortSignal) {
  const bytes = await readPsdFile(source, sourceVersion);
  signal.throwIfAborted();
  return runAutoRigTask('psd-preview', [bytes, layerImages], { signal, transferList: [bytes.buffer] });
}
