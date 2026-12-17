import { effectDriverTime } from '../models/effectCue';
import { LAYER_ANCHOR } from '../constants';
import { LayerSchema } from '../models/layer';
import type { Layer, Project } from '../models';
import { ProjectSchema } from '../models/project';
import { ParticleEmitterSchema, isGeometricParticleAppearance, type ParticleEmitter } from '../models/particleEmitter';
import { LayerService } from './LayerService';

export function setParticleEmitter(project: Project, shotId: string, input: {
  layerId?: string;
  assetId?: string | null;
  name?: string;
  position?: { x: number; y: number };
  emitter: ParticleEmitter | null;
}) {
  let working = project;
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) throw new Error('找不到放置发射器的镜头。');
  const emitter = input.emitter === null ? undefined : ParticleEmitterSchema.parse(input.emitter);
  if (emitter && emitter.startMs >= shot.durationMs) throw new Error('发射器起点须在镜头内。');
  if (emitter?.anchor && (emitter.anchor.layerId === input.layerId || !shot.layers.some(row => row.id === emitter.anchor?.layerId))) {
    throw new Error('发射锚点须是同一镜头中的另一个对象。');
  }
  if (emitter?.driver && effectDriverTime(shot, emitter.driver) === undefined) throw new Error('找不到发射器的时间驱动。');
  const appearance = emitter?.appearance;
  if (appearance?.kind === 'sequence' && appearance.assetIds.some(id => !project.assets.some(row => row.id === id && row.kind === 'image')))
    throw new Error('序列包含找不到的图片。');
  if (appearance?.kind === 'graphic' && !project.animations.some(row => row.id === appearance.animationId && row.frames.length && row.frames.every(frame => frame.assetId)))
    throw new Error('找不到可取帧的 Graphic 或动画。');
  let layerId = input.layerId;
  if (!layerId) {
    if (!emitter) throw new Error('请选择发射器设置。');
    if (input.assetId) {
      const created = new LayerService().createFromAsset(project, shotId, { type: 'asset-image', version: 2, assetId: input.assetId,
        position: input.position ?? { x: project.width / 2, y: project.height / 2 } });
      working = created.project;
      layerId = created.layer.id;
    } else {
      if (!isGeometricParticleAppearance(appearance)) throw new Error('纹理外观须选择图片；几何外观可直接放置。');
      const layer = LayerSchema.parse({ id: crypto.randomUUID(), name: input.name ?? '几何粒子发射器',
        source: { kind: 'particle' }, anchor: LAYER_ANCHOR, particleEmitter: emitter,
        ...(input.position ?? { x: project.width / 2, y: project.height / 2 }),
        zIndex: shot.layers.reduce((max, row) => Math.max(max, row.zIndex), -1) + 1, locked: false, flipX: false });
      return { layer, project: ProjectSchema.parse({ ...working, updatedAt: new Date().toISOString(),
        shots: working.shots.map(row => row.id === shotId ? { ...row, layers: [...row.layers, layer] } : row) }) };
    }
  }
  const currentShot = working.shots.find(row => row.id === shotId)!;
  const target = currentShot.layers.find(row => row.id === layerId);
  if (!target || target.locked || (target.source.kind !== 'asset' && target.source.kind !== 'particle') || currentShot.backgroundLayerId === target.id ||
    target.pinWarp || target.maskTargets?.length) throw new Error('请选择未锁定的普通图片图层。');
  const assetId = input.assetId === null ? undefined : input.assetId ?? (target.source.kind === 'asset' ? target.source.assetId : undefined);
  if (assetId && !working.assets.some(row => row.id === assetId && row.kind === 'image')) throw new Error('找不到发射器图片。');
  if (!assetId && !isGeometricParticleAppearance(appearance)) throw new Error('请先选择图片，再更换为非几何外观或普通图片图层。');
  const layer: Layer = { ...target, name: input.name ?? target.name,
    source: assetId ? { kind: 'asset', assetId } : { kind: 'particle' }, ...(input.position ? { ...input.position } : {}), particleEmitter: emitter };
  return { layer, project: ProjectSchema.parse({ ...working, updatedAt: new Date().toISOString(),
    shots: working.shots.map(row => row.id === shotId ? { ...row, layers: row.layers.map(item => item.id === layerId ? layer : item) } : row),
  }) };
}
