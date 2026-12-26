/** Only for an exclusive IPC copy after its last consumer has finished. */
export function releaseExportBuffer(bytes: Uint8Array): void {
  const buffer = bytes.buffer;
  if (!(buffer instanceof ArrayBuffer) || !bytes.byteLength || buffer.byteLength !== bytes.byteLength ||
      !('transfer' in buffer) || typeof buffer.transfer !== 'function') return;
  try { buffer.transfer(0); }
  catch { /* Non-detachable buffers can be reclaimed normally. */ }
}
