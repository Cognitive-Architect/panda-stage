import { areJsonValuesEqual } from '../../shared/json-value-equality';
import { LayerService } from './LayerService';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { ShotStoryboardSchema, StoryboardExceptionSchema, type ShotStoryboard, type StoryboardException } from '../models/shotStoryboard';
import { resizeShotDurationNonDestructive } from './TimelineIntelligenceService';

export function editStoryboard(project: Project, shotId: string, storyboard: ShotStoryboard): Project {
  assertShotEditable(project, shotId);
  if (!project.shots.some(shot => shot.id === shotId)) throw new Error('找不到该分镜镜头。');
  const notes = ShotStoryboardSchema.parse(storyboard);
  return ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(),
    shots: project.shots.map(shot => shot.id === shotId ? { ...shot, storyboard: notes } : shot) });
}

export function editStoryboardException(project: Project, input: StoryboardException | string): Project {
  const saved = project.storyboardExceptions ?? [];
  const grant = typeof input === 'string' ? undefined : StoryboardExceptionSchema.parse(input);
  const id = grant?.id ?? input;
  const index = saved.findIndex(row => row.id === id);
  if (grant ? index >= 0 && areJsonValuesEqual(saved[index], grant) : index < 0) return project;
  const others = saved.slice();
  if (grant) {
    if (grant.seriesId && grant.seriesId !== project.seriesTemplate?.spec.seriesId) throw new Error('系列与当前工程不符。');
    for (const target of grant.targets) {
      const shot = project.shots.find(item => item.id === target.shotId);
      if (!shot || grant.characterId && !shot.layers.some(layer =>
        layer.source.kind === 'character' && layer.source.characterId === grant.characterId))
        throw new Error('未找到导演指定的镜头或角色。');
    }
    if (index < 0) others.push(grant);
    else others[index] = grant;
  } else others.splice(index, 1);
  return ProjectSchema.parse({ ...project, storyboardExceptions: others, updatedAt: new Date().toISOString() });
}

export function planStoryboardDurations(project: Project, updates: readonly { shotId: string; durationMs: number }[]) {
  if (!updates.length || updates.length > 32 || new Set(updates.map(row => row.shotId)).size !== updates.length)
    throw new Error('每次选择 1–32 个不同的镜头。');
  let next = project;
  const rows = updates.map(({ shotId, durationMs }) => {
    const before = project.shots.find(shot => shot.id === shotId);
    try {
      if (!before) throw new Error('找不到该分镜镜头。');
      assertShotEditable(project, shotId);
      const result = resizeShotDurationNonDestructive(next, shotId, durationMs);
      next = result.project;
      const after = next.shots.find(shot => shot.id === shotId)!;
      const movedEvents = new Set(after.retainedBeyondDuration?.timelineEvents.map(event => event.id));
      const movedAudio = new Set(after.retainedBeyondDuration?.audioClips.map(clip => clip.id));
      return { shotId, title: before.name, durationMs: after.durationMs, previousMs: before.durationMs,
        retainedCount: result.retainedCount, restoredCount: result.restoredCount, conflicts: result.restoreConflicts,
        beyond: [...before.timelineEvents.filter(event => movedEvents.has(event.id))
          .map(event => ({ id: event.id, kind: event.type, timeMs: event.startMs, layerId: event.layerId })),
          ...before.audioClips.filter(clip => movedAudio.has(clip.id))
            .map(clip => ({ id: clip.id, kind: 'audio', timeMs: clip.startMs }))] };
    } catch (error) {
      return { shotId, title: before?.name ?? shotId, durationMs, previousMs: before?.durationMs ?? 0,
        message: error instanceof Error ? error.message : String(error) };
    }
  });
  return { project: next, rows };
}

/** Read-only projection for the formal Product Preview; never passed to saves or exports. */
export function storyboardPlayback(project: Project): Project {
  let next = project;
  const layers = new LayerService();
  for (const shot of project.shots) {
    const assetId = shot.storyboard?.phase === 'rough' ? shot.storyboard.sketchAssetId : undefined;
    if (!assetId || project.shotFinals?.some(row => row.shotId === shot.id) || shot.sharedSceneLink) continue;
    const oldBackgroundId = shot.backgroundLayerId;
    const added = layers.createFromAsset(next, shot.id, { type: 'asset-image', version: 2, assetId,
      position: { x: project.width / 2, y: project.height / 2 } });
    next = layers.setBackground(added.project, shot.id, added.layer.id);
    if (oldBackgroundId) next = { ...next, shots: next.shots.map(row => row.id === shot.id ? { ...row,
      layers: row.layers.map(layer => layer.id === oldBackgroundId ? { ...layer, visible: false } : layer) } : row) };
  }
  return next;
}
