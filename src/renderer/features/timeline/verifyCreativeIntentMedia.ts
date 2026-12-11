import type { CreativeIntentPlan } from '../../../domain/services/CreativeIntentService';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { inspectGenesisFiles } from '../assets/inspectGenesisFiles';
import { verifyCreativeIntentAudio } from './verifyCreativeIntentAudio';

export async function verifyCreativeIntentMedia(snapshot: EditorProjectSnapshot, instance: number, plan: CreativeIntentPlan): Promise<void> {
  if (plan.mediaAssetIds.length === 0) return;
  if (plan.intent.kind !== 'action') {
    await verifyCreativeIntentAudio(snapshot, plan.mediaAssetIds[0]!);
    return;
  }
  const { ready } = await inspectGenesisFiles(snapshot, instance, plan.mediaAssetIds);
  const missing = plan.mediaAssetIds.find(id => !ready.has(id));
  if (missing) {
    const asset = snapshot.project.assets.find(entry => entry.id === missing);
    throw new Error(`动作所需素材「${asset?.name ?? '文件'}」缺失、损坏或不可读取；待绑定安排保留。`);
  }
}
