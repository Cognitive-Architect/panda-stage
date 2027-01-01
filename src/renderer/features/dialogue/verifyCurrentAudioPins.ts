import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

/** Check only named pinned recording bytes through the formal Main reader. */
export async function verifyCurrentAudioPins(snapshot: EditorProjectSnapshot,
  pins: readonly { assetId: string; sha256?: string }[], media: Pick<PandaStageBridge['assets'], 'readAudio'>, live: () => boolean) {
  const distinct = [...new Map(pins.map(row => [JSON.stringify([row.assetId, row.sha256]), row])).values()];
  for (const pin of distinct) {
    if (!live()) throw new Error('工程或会话已经改变。');
    const row = snapshot.project.assets.find(asset => asset.id === pin.assetId);
    if (!pin.sha256 || row?.kind !== 'audio' || row.sha256 !== pin.sha256) throw new Error('录音版本不符，不改写工程。');
    editorProjectStore.assertAssetNotDeleting(pin.assetId);
    const verified = await media.readAudio({ projectRoot: snapshot.projectRoot, assetId: pin.assetId, sha256: pin.sha256 });
    if (!verified.ok || verified.assetId !== pin.assetId) throw new Error(`录音“${row.name}”已缺失、变动或无法核验，不改写工程。`);
  }
  if (!live()) throw new Error('素材核验后工程已改变，不改写工程。');
  for (const pin of distinct) editorProjectStore.assertAssetNotDeleting(pin.assetId);
}
