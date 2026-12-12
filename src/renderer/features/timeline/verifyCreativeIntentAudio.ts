import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

/** Read the selected real file through Main's existing path/signature/hash checks. */
export async function verifyCreativeIntentAudio(snapshot: EditorProjectSnapshot, assetId: string): Promise<void> {
  const asset = snapshot.project.assets.find(candidate => candidate.id === assetId && candidate.kind === 'audio');
  if (!asset?.sha256 || !window.pandaStage?.assets?.readAudio) throw new Error('无法验证音频原件，安排未更改。');
  const result = await window.pandaStage.assets.readAudio({ projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 });
  if (!result.ok || result.assetId !== assetId) throw new Error('音频原件缺失、损坏或尚未同步。安排未更改。');
}
