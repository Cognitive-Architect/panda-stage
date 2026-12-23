import { resolveCharacterPartVisualSource } from '../../../domain/models/character';
import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import type { AssetCanvasImageReadRequest, AssetCanvasImageReadResponse } from '../../../shared/asset-canvas-image-api';
import type { CharacterAppearanceInput } from '../../../domain/services/CharacterAppearanceService';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export async function validateCharacterAppearanceFiles(
  snapshot: EditorProjectSnapshot,
  input: CharacterAppearanceInput,
  assertLive: () => void,
  read: (request: AssetCanvasImageReadRequest) => Promise<AssetCanvasImageReadResponse> =
    request => window.pandaStage.assets.readCanvasImage(request),
): Promise<void> {
  assertLive();
  const donor = input.rigDonorId ? snapshot.project.characters.find(character => character.id === input.rigDonorId) : undefined;
  const borrowed = donor?.mode === 'adaptive-parts' ? resolveEffectiveRig(donor, {}).parts.flatMap(part => {
    if (input.rigSupplement && !input.rigSupplement.partIds.includes(part.partId)) return [];
    const visual = resolveCharacterPartVisualSource(part);
    return visual.kind === 'image' ? [visual.assetId] : [];
  }) : [];
  for (const assetId of new Set([...borrowed, ...input.choices.map(choice => choice.assetId),
    ...Object.values(input.legacyFaceChoices ?? {}).filter(value => value !== 'default')])) {
    const asset = snapshot.project.assets.find(asset => asset.kind === 'image' && asset.id === assetId);
    if (!asset?.sha256) throw new Error('候选图片已不在项目中或缺少来源校验。');
    const result = await read({ projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 });
    assertLive();
    if (!result.ok) throw new Error(`无法读取“${asset.name}”。请检查素材是否仍在项目中。`);
  }
}
