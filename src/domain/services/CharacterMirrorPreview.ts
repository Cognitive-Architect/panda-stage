import { multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { type Project } from '../models/project';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { CharacterPartInstanceService } from './CharacterPartInstanceService';
import { LayerService } from './LayerService';
import { editShotTake, listShotTakes, preserveShotTakes } from './ShotTakeService';

const parity = (m: { a: number; b: number; c: number; d: number }) => {
  const det = m.a * m.d - m.b * m.c;
  return Number.isFinite(det) && Math.abs(det) > 1e-10 ? Math.sign(det) : 0;
};
const closePoint = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y) < 1e-5;

/** Two exact native frame observations, never a write or proof of continuity.
 * Whole-layer flip, Body Pose mirror and Action mirror remain separate owners.
 * The counterreflection is a disposable candidate, not a durable protection rule. */
export type CharacterMirrorInput = {
  shotId: string; layerId: string; times: readonly [number, number]; protectedPartIds: readonly string[];
};
export function previewCharacterMirror(project: Project, input: CharacterMirrorInput) {
  const { shotId, layerId, times } = input;
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  if (!shot || layer?.source.kind !== 'character' || times[0] === times[1] || times.some(t => !Number.isFinite(t) || t < 0 || t >= shot.durationMs))
    throw new Error('请选择同一镜头中的两个有效观察时刻。');
  const characterId = layer.source.characterId;
  const raw = project.characters.find(row => row.id === characterId);
  if (raw?.mode !== 'adaptive-parts') throw new Error('无法定位可分件的演员。');
  const character = resolveEffectiveRig(raw, layer);
  const mirrored = new LayerService().toggleFlipX(project, shotId, layerId);
  function read(candidate: Project, timeMs: number) {
    const current = candidate.shots.find(row => row.id === shotId)!;
    const evaluated = evaluateShotAtTime(current, timeMs, candidate).layers.find(row => row.id === layerId);
    if (!evaluated) throw new Error('此时刻没有可观察的演员。');
    const visual = resolveLayerVisualParts(candidate, current, evaluated, timeMs, undefined, { collectCandidates: false, omitTemporalEffects: true });
    const owner = resolveVisualWorldMatrix(evaluated, visual);
    return character.parts.map(part => {
      const art = visual.parts.filter(row => 'characterPartId' in row.source && row.source.characterPartId === part.partId);
      const row = art.length === 1 ? art[0] : undefined;
      const evidence = row?.source.kind === 'adaptive-part' && row.imageTransform && !row.bitmapSkin && !row.vectorSkin &&
        !row.bitmapSkinStatus && !row.compositionClips?.length && row.visible !== false && row.opacity !== 0 && !visual.headGroup?.partIds.includes(row.partId)
        && evaluated.visible !== false && evaluated.opacity !== 0 && !row.flipX && !row.rotationDeg
        ? (() => { const matrix = multiplyAffineMatrices(owner, row.imageTransform);
          return { assetId: row.source.assetId, parity: parity(matrix), center: projectAffinePoint(matrix,
            { x: row.localRect.x + row.localRect.width / 2, y: row.localRect.y + row.localRect.height / 2 }) }; })() : undefined;
      return { partId: part.partId, name: part.displayName ?? part.partId, role: character.semanticSlotRoles?.[part.partId], evidence };
    });
  }
  const original = times.map(t => read(project, t));
  const flipped = times.map(t => read(mirrored, t));
  let protectedPreview = mirrored;
  const decisions: { partId: string; status: 'trial' | 'manual'; reason?: string }[] = [];
  for (const partId of new Set(input.protectedPartIds)) {
    if (!character.parts.some(row => row.partId === partId)) throw new Error('选中的部件已不存在。');
    try {
      const candidate = new CharacterPartInstanceService().previewInheritedRigidReflection(protectedPreview, { shotId, layerId, partId });
      const verified = times.every((t, index) => {
        const find = (items: ReturnType<typeof read>) => items.find(row => row.partId === partId)?.evidence;
        const old = find(original[index]!), plain = find(flipped[index]!), corrected = find(read(candidate, t));
        return old && plain && corrected && old.assetId === plain.assetId && old.assetId === corrected.assetId &&
          old.parity !== 0 && plain.parity === -old.parity && corrected.parity === old.parity && closePoint(plain.center, corrected.center);
      });
      if (!verified) throw new Error('两个时刻无法证明同一图案手性和镜像位置均保持。');
      protectedPreview = candidate;
      decisions.push({ partId, status: 'trial' });
    } catch (error) {
      decisions.push({ partId, status: 'manual', reason: error instanceof Error ? error.message : '需手调。' });
    }
  }
  const final = times.map(t => read(protectedPreview, t));
  return { mirrored, protectedPreview, decisions, samples: times.map((timeMs, index) => ({
    timeMs, parts: original[index]!.map((row, i) => ({ ...row, flipped: flipped[index]![i]!.evidence, trial: final[index]![i]!.evidence })),
  })) };
}

/** Retain the concrete authored shot variant, not a rule for later automatic mirror changes.
 * The normal Take editor owns switching, subsequent manual adjustments and preservation of originals. */
export function retainCharacterMirrorCandidate(project: Project, input: CharacterMirrorInput) {
  const plan = previewCharacterMirror(project, input);
  const { shotId } = input;
  const prior = listShotTakes(project, shotId);
  const label = plan.decisions.some(row => row.status === 'manual') ? '镜像候选（待手调）' : '镜像候选';
  let name = label;
  for (let i = 2; prior?.some(row => row.name === name); i++) name = label + ' ' + i;
  // Fork through the native Take owner, apply the exact visible variant,
  // rebase the retained original, then return to that original as active.
  const forked = editShotTake(project, shotId, { kind: 'fork', name });
  const takes = listShotTakes(forked, shotId)!;
  const alternate = takes.find(row => row.active)!;
  const original = prior?.find(row => row.active) ?? takes.find(row => row.id !== alternate.id)!;
  const changed = preserveShotTakes(forked, { ...forked, shots: plan.protectedPreview.shots });
  return editShotTake(changed, shotId, { kind: 'switch', takeId: original.id });
}
