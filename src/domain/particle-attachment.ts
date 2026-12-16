import { captureCharacterPartAnimationBasis } from './character-part-animation';
import { resolveLayerCharacter } from './selectors/layerCharacterAppearance';
import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../shared/affine-matrix';
import { evaluateShotAtTime, type EvaluatedLayer } from './evaluate-shot-at-time';
import { resolveLayerAttachmentLocalMatrix } from './layer-attachment';
import { evaluatedLayerWorldMatrix, layerAttachmentWorldMatrix } from './layer-parent-space';
import { effectDriverTime } from './models/effectCue';
import type { ParticleEmitter } from './models/particleEmitter';
import type { Layer, Project, Shot } from './models';
import { sampleParticleEmitter, type ParticleSprite } from './particle-emitter';

const identity: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function anchorMatrix(project: Project, shot: Shot, layers: readonly EvaluatedLayer[], emitterLayerId: string,
  anchor: ParticleEmitter['anchor']): AffineMatrix2D | undefined {
  const child = layers.find(layer => layer.id === emitterLayerId);
  if (!anchor) return child && evaluatedLayerWorldMatrix(child);
  const owner = shot.layers.find(layer => layer.id === anchor.layerId);
  const evaluated = layers.find(layer => layer.id === anchor.layerId);
  if (!owner || !evaluated) return undefined;
  const target = anchor.target;
  let attachment: AffineMatrix2D | undefined;
  if (target.kind === 'part') attachment = resolveLayerAttachmentLocalMatrix(project, owner, evaluated, { kind: 'character-part', partId: target.partId });
  else if (target.kind === 'graphic') attachment = resolveLayerAttachmentLocalMatrix(project, owner, evaluated, { kind: 'graphic-node', identityPath: target.identityPath });
  else if (target.kind === 'bone') {
    const bone = evaluated.characterBonePose?.find(bone => bone.boneId === target.boneId)?.world;
    const character = resolveLayerCharacter(project, owner);
    if (bone && character?.mode === 'adaptive-parts') {
      const center = owner.shotMotion?.adaptiveBasis?.fixedCharacterCenter ??
        captureCharacterPartAnimationBasis(project, character, owner.id).adaptiveBasis.fixedCharacterCenter;
      attachment = { ...bone, tx: bone.tx - center.x, ty: bone.ty - center.y };
    }
  }
  else if (target.kind === 'parameter' && owner.source.kind === 'composition') {
    const compositionId = owner.source.compositionId;
    const def = project.compositions?.find(row => row.id === compositionId);
    const parameter = def?.parameters?.find(row => row.id === target.parameterId);
    const binding = parameter?.target;
    const layerId = binding && ('layerId' in binding ? binding.layerId : 'dialogueId' in binding
      ? def?.content.dialogues.find(row => row.id === binding.dialogueId)?.speakerLayerId : undefined);
    if (layerId) attachment = resolveLayerAttachmentLocalMatrix(project, owner, evaluated, { kind: 'composition-child', layerId });
  }
  if (target.kind !== 'object' && !attachment) return undefined;
  const local = multiplyAffineMatrices(attachment ?? identity, { ...identity, tx: anchor.offset?.x ?? 0, ty: anchor.offset?.y ?? 0 });
  return layerAttachmentWorldMatrix(evaluated, local, evaluated.parentSpace);
}

export function particleTextures(project: Project, spec: ParticleEmitter): { assetId: string; durationMs: number }[] {
  const look = spec.appearance;
  if (look?.kind !== 'sequence' && look?.kind !== 'graphic') return [];
  return look.kind === 'sequence' ? look.assetIds.map(assetId => ({ assetId, durationMs: 1000 / look.fps }))
    : project.animations.find(row => row.id === look.animationId)?.frames.flatMap(row => row.assetId ? [{ assetId: row.assetId, durationMs: row.durationMs }] : []) ?? [];
}

export function applyParticleTextures(samples: ParticleSprite[], textures: ReturnType<typeof particleTextures>, loop: boolean) {
  const total = textures.reduce((sum, frame) => sum + frame.durationMs, 0);
  if (!total || !textures.length) return samples;
  const ends: number[] = [];
  for (const texture of textures) ends.push((ends.at(-1) ?? 0) + texture.durationMs);
  return samples.map(sprite => {
    const time = loop ? sprite.ageMs % total : Math.min(total - 1e-7, sprite.ageMs);
    let a = 0, b = ends.length;
    while (a < b) { const i = (a + b) >>> 1; if (ends[i]! <= time) a = i + 1; else b = i; }
    return { ...sprite, assetId: textures[a]?.assetId ?? textures.at(-1)!.assetId };
  });
}

/** Project each birth from the canonical animated pose, then place it into the current Layer drawing space. */
export function sampleAttachedParticles(project: Project, shot: Shot, layer: Layer, evaluated: EvaluatedLayer, timeMs: number): ParticleSprite[] {
  const spec = layer.particleEmitter!;
  const driveTime = spec.driver ? effectDriverTime(shot, spec.driver) : undefined;
  if (spec.driver && driveTime === undefined) return [];
  const samples = sampleParticleEmitter(spec, timeMs, driveTime);
  if (!samples.length || (!spec.anchor && spec.space !== 'world')) return samples;
  const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(evaluated));
  if (!inverse) return [];
  const cache = new Map<number, AffineMatrix2D | undefined>();
  return samples.flatMap(sprite => {
    const t = spec.space === 'world' ? sprite.birthMs : timeMs;
    if (!cache.has(t)) {
      const actual = evaluateShotAtTime(shot, t, project).layers;
      const world = anchorMatrix(project, shot, actual, layer.id, spec.anchor);
      cache.set(t, world ? multiplyAffineMatrices(inverse, world) : undefined);
    }
    const transform = cache.get(t);
    if (!transform) return [];
    return [{ ...sprite, x: transform.a * sprite.x + transform.c * sprite.y + transform.tx,
      y: transform.b * sprite.x + transform.d * sprite.y + transform.ty,
      affine: { a: transform.a, b: transform.b, c: transform.c, d: transform.d } }];
  });
}
