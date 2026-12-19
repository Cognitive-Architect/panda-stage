import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';

export type PartSourceImageReader = Pick<PandaStageBridge['assets'], 'readCanvasImage'>;

export async function verifyPartSourceFile(
  api: PartSourceImageReader | undefined, projectRoot: string, assetId: string, sha256: string,
): Promise<boolean> {
  if (!api) return false;
  try { return (await api.readCanvasImage({ projectRoot, assetId, sha256 })).ok; } catch { return false; }
}
