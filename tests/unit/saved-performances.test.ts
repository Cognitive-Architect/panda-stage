import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { collectSavedPerformances, savedPerformances } from '../../src/main/services/saved-performances';
import { reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { buildProject, IDS } from './domain/testProject';

const motion = new LayerMotionService();
const landing = { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 958 };
const pose = (x: number) => motion.applyKeys(buildProject(), landing, { 'transform.offsetX': x });

describe('actions from earlier formal saves', () => {
  it('takes back just a landing after reopening with a new recording and a second pose', () => {
    const before = pose(20);
    const after = motion.applyKeys(before, landing, { 'transform.offsetX': 43 });
    const [old] = savedPerformances(before, after, 1000);
    expect(old?.title).toContain('道具');
    const current = motion.applyKeys(after, { ...landing, timeMs: 1208 }, { 'transform.offsetX': 60 });
    const assetId = crypto.randomUUID();
    const reopened = ProjectSchema.parse({ ...current, assets: [...current.assets, {
      id: assetId, kind: 'audio', name: '重录', relativePath: 'assets/new.wav', mimeType: 'audio/wav', durationMs: 1000,
    }], shots: [{ ...current.shots[0]!, audioClips: [{ id: crypto.randomUUID(), name: '再来一条',
      role: 'dialogue', assetId, startMs: 100, endMs: 800, offsetMs: 0, volume: 0.8 }] }] });
    const { project, conflicts } = reverseDirectorReview(reopened, JSON.parse(JSON.stringify(old)));
    expect(conflicts).toHaveLength(0);
    expect(project.shots).toEqual(motion.applyKeys(reopened, landing, { 'transform.offsetX': 20 }).shots);
    expect(project.shots[0]!.audioClips[0]?.name).toBe('再来一条');
  });

  it('does not overwrite a later artist landing, even if it involves the same prop', () => {
    const before = pose(8);
    const saved = motion.applyKeys(before, landing, { 'transform.offsetX': 33 });
    const [old] = savedPerformances(before, saved, 5);
    const latest = motion.applyKeys(saved, landing, { 'transform.offsetX': 77 });
    const result = reverseDirectorReview(latest, old!);
    expect(result.project).toBe(latest);
    expect(result.conflicts).not.toHaveLength(0);
    expect(savedPerformances(latest, structuredClone(latest), 6)).toHaveLength(0);
  });

  it('restores the old look without pulling a new body pose back with it', () => {
    const before = buildProject();
    before.shots[0]!.timelineEvents.push({ id: crypto.randomUUID(), type: 'expression', expressionId: IDS.expressionAngry,
      layerId: IDS.layerChar, startMs: 542, endMs: 542 });
    const after = structuredClone(before);
    const event = after.shots[0]!.timelineEvents[0]!;
    event.startMs = event.endMs = 458;
    const body = after.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
    body.x += 60;
    const history = savedPerformances(before, after, 2000);
    expect(history).toHaveLength(2);
    const look = history.find(row => row.savedPerformance?.kind === 'expression')!;
    const next = reverseDirectorReview(ProjectSchema.parse(after), look);
    expect(next.conflicts).toEqual([]);
    expect(next.project.shots[0]!.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
    expect(next.project.shots[0]!.layers).toEqual(after.shots[0]!.layers);
  });
});

it('reports an oversized old expression delta while preserving ordinary motion history', () => {
  const before = buildProject();
  const after = structuredClone(before);
  after.shots[0]!.timelineEvents.push(...Array.from({ length: 513 }, () => ({
    id: crypto.randomUUID(), type: 'expression' as const, expressionId: IDS.expressionAngry,
    layerId: IDS.layerChar, startMs: 542, endMs: 542,
  })));
  after.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.x += 20;
  const { receipts, omitted } = collectSavedPerformances(before, after, 1000);
  expect(omitted).toEqual([IDS.shot]);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.savedPerformance?.layerId).toBe(IDS.layerAsset);
});
