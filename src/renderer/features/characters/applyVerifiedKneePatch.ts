import { planKneeAudition } from '../../../domain/services/KneeAuditionService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { validateCharacterAppearanceFiles } from './validateCharacterAppearanceFiles';

type Plan = Extract<ReturnType<typeof planKneeAudition>, { status: 'compatible' }>;
export async function applyVerifiedKneePatch(snapshot: EditorProjectSnapshot, projectInstanceId: number, shotId: string, layerId: string,
  plan: Plan, assertAllowed: () => void, readImage?: Parameters<typeof validateCharacterAppearanceFiles>[3]): Promise<void> {
  const layer = snapshot.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character') throw new Error('目标角色已变化。');
  const guard = { snapshot, projectInstanceId, onStale: () => new Error('项目或关节候选已变化；未采用补图。') };
  const assertLive = () => {
    assertAllowed();
    editorProjectStore.assertSnapshotCurrent(guard);
    editorProjectStore.assertAssetNotDeleting(plan.donorAssetId);
  };
  await validateCharacterAppearanceFiles(snapshot, {
    characterId: layer.source.characterId, scope: { kind: 'instance', shotId, layerId },
    choices: [{ slot: { kind: 'part', partId: plan.partId }, assetId: plan.donorAssetId }],
  }, assertLive, readImage);
  assertLive();
  editorProjectStore.editProject(() => plan.project, { guard, label: '采纳兼容膝关节补图' });
}
