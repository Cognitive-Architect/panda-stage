import { effectDriverTime } from '../models/effectCue';
import type { Layer, Project } from '../models';
import { ProjectSchema } from '../models/project';
import { ParticleEmitterSchema, type ParticleEmitter } from '../models/particleEmitter';
import { LayerService } from './LayerService';

export function setParticleEmitter(project: Project, shotId: string, input: {
  layerId?: string;
  assetId?: string;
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
    if (!input.assetId || !emitter) throw new Error('请为新发射器选择一张图片。');
    const created = new LayerService().createFromAsset(project, shotId, { type: 'asset-image', version: 2, assetId: input.assetId,
      position: input.position ?? { x: project.width / 2, y: project.height / 2 } });
    working = created.project;
    layerId = created.layer.id;
  }
  const currentShot = working.shots.find(row => row.id === shotId)!;
  const target = currentShot.layers.find(row => row.id === layerId);
  if (!target || target.locked || target.source.kind !== 'asset' || currentShot.backgroundLayerId === target.id ||
    target.pinWarp || target.maskTargets?.length) throw new Error('请选择未锁定的普通图片图层。');
  const assetId = input.assetId ?? target.source.assetId;
  if (!working.assets.some(row => row.id === assetId && row.kind === 'image')) throw new Error('找不到发射器图片。');
  const layer: Layer = { ...target, name: input.name ?? target.name,
    source: { kind: 'asset', assetId }, ...(input.position ? { ...input.position } : {}), particleEmitter: emitter };
  return { layer, project: ProjectSchema.parse({ ...working, updatedAt: new Date().toISOString(),
    shots: working.shots.map(row => row.id === shotId ? { ...row, layers: row.layers.map(item => item.id === layerId ? layer : item) } : row),
  }) };
}
