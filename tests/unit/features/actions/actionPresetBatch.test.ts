import { afterEach, describe, expect, it } from 'vitest';
import { ACTION_PRESETS, ProjectSchema, evaluateShotAtTime, evaluatedLayerWorldMatrix,
  transformActionPresetBatchApplication, type ActionPresetBatchInput, type Project, type TimelineEvent } from '../../../../src/domain';
import { evaluateFormalExportFrame } from '../../../../src/export-renderer/evaluateExportShotAtTime';
import { actionPresetStore } from '../../../../src/renderer/features/actions/actionPresetStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../../domain/testProject';

function open(project: Project) {
  editorProjectStore.open('action-batch.pandastage', project);
  shotStore.select(IDS.shot);
  return editorProjectStore.getProjectInstanceId()!;
}

function request(changes: Partial<ActionPresetBatchInput> = {}): ActionPresetBatchInput {
  return { shotId: IDS.shot, layerIds: [IDS.layerAsset, IDS.layerChar], presetId: 'scale-emphasis',
    params: { startMs: 500, durationMs: 500 }, ...changes };
}

function at(project: Project, atMs: number, layerId: string) {
  return evaluateShotAtTime(project.shots[0]!, atMs, project).layers.find(({ id }) => id === layerId)!;
}

function move(layerId: string, startMs: number, endMs: number, easing: 'linear' | 'ease-in-out' = 'linear'): TimelineEvent {
  return { id: crypto.randomUUID(), type: 'move', layerId, startMs, endMs, from: { x: 500, y: 600 },
    to: { x: 1400, y: 850 }, easing };
}

afterEach(() => editorProjectStore.clear());

describe('#1655 explicit native action transactions', () => {
  it('previews each target basis, skips locked/foreign targets, and commits both valid rows in one Undo', () => {
    const original = buildProject();
    const lockedId = crypto.randomUUID();
    const asset = original.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    original.shots[0]!.layers.push({ ...asset, name: 'Locked', id: lockedId, zIndex: 9, locked: true });
    const missingId = crypto.randomUUID();
    const projectInstanceId = open(original);
    const before = editorProjectStore.getSnapshot()!;
    const input = { ...request({ layerIds: [IDS.layerChar, lockedId, IDS.layerAsset, IDS.layerChar, missingId] }),
      projectInstanceId };
    const preview = actionPresetStore.previewBatch(input);
    expect(preview).toMatchObject({ ok: true, appliedLayerIds: [IDS.layerChar, IDS.layerAsset],
      skipped: [{ layerId: lockedId, name: 'Locked', code: 'locked' }, { layerId: missingId, code: 'missing' }] });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    const result = actionPresetStore.applyBatch(input);
    expect(result.ok).toBe(true);
    const applied = result.project!;
    expect(at(applied, 1000, IDS.layerChar).scaleX).toBeCloseTo(0.65);
    expect(at(applied, 1000, IDS.layerAsset).scaleX).toBeCloseTo(1.3);
    expect(at(applied, 1000, lockedId).scaleX).toBe(1);
    for (const time of [499, 500, 750, 1000, 1500]) {
      for (const id of [IDS.layerChar, IDS.layerAsset]) {
        const authored = at(applied, time, id);
        expect(authored).toEqual(at(preview.project!, time, id));
        expect(evaluateFormalExportFrame(applied, applied.shots[0]!, time, []).evaluatedShot.layers
          .find(({ id: layerId }) => layerId === id)).toEqual(authored);
      }
    }
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    expect(editorProjectStore.redo()).toBe(true);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(applied)))).toEqual(editorProjectStore.getSnapshot()!.project);
  });

  it('reports an incompatible expression row without leaking the Character reference', () => {
    const project = buildProject();
    const result = transformActionPresetBatchApplication(project, request({
      presetId: 'expression-switch', params: { startMs: 500, durationMs: 500, expressionId: IDS.expressionAngry },
    }));
    expect(result).toMatchObject({ ok: true, appliedLayerIds: [IDS.layerChar],
      skipped: [{ layerId: IDS.layerAsset, code: 'incompatible' }] });
    if (!result.ok) throw new Error(result.errors.join(' '));
    expect(at(result.project, 500, IDS.layerChar).currentExpressionId).toBe(IDS.expressionAngry);
    expect(project.shots[0]!.timelineEvents).toHaveLength(0);
  });

  it('preserves same-property conflicts until explicitly replacing a range, keeping both linear tails and independent opacity', () => {
    const project = buildProject();
    const originalMove = move(IDS.layerAsset, 300, 1600);
    const opacity: TimelineEvent = { id: crypto.randomUUID(), layerId: IDS.layerAsset, type: 'opacity',
      startMs: 400, endMs: 1500, from: 1, to: 0.3, easing: 'linear' };
    project.shots[0]!.timelineEvents = [originalMove, opacity];
    const input = request({ presetId: 'move-to', params: { startMs: 500, durationMs: 500, targetX: 300, targetY: 600 } });
    const preserved = transformActionPresetBatchApplication(project, input);
    expect(preserved).toMatchObject({ ok: true, appliedLayerIds: [IDS.layerChar],
      skipped: [{ layerId: IDS.layerAsset, code: 'conflict' }] });
    const replaced = transformActionPresetBatchApplication(project, { ...input, conflict: 'replace' });
    expect(replaced).toMatchObject({ ok: true, appliedLayerIds: [IDS.layerAsset, IDS.layerChar], skipped: [] });
    if (!replaced.ok) throw new Error(replaced.errors.join(' '));
    expect(at(replaced.project, 800, IDS.layerAsset).x).toBeLessThan(at(project, 800, IDS.layerAsset).x);
    for (const time of [0, 299, 300, 499, 1000, 1025, 1234, 1600, 1700]) {
      expect(at(replaced.project, time, IDS.layerAsset).x).toBeCloseTo(at(project, time, IDS.layerAsset).x, 10);
      expect(at(replaced.project, time, IDS.layerAsset).y).toBeCloseTo(at(project, time, IDS.layerAsset).y, 10);
    }
    expect(replaced.project.shots[0]!.timelineEvents).toContainEqual(opacity);
    expect(project.shots[0]!.timelineEvents).toEqual([originalMove, opacity]);
  });

  it('restores the original expression at the exact end of a partial replacement', () => {
    const project = buildProject();
    const original: TimelineEvent = { id: crypto.randomUUID(), layerId: IDS.layerChar, type: 'expression',
      startMs: 250, endMs: 1500, expressionId: IDS.expressionAngry };
    project.shots[0]!.timelineEvents = [original];
    const input = request({
      presetId: 'expression-switch', layerIds: [IDS.layerChar],
      params: { startMs: 625, durationMs: 500, expressionId: IDS.expressionNormal },
    });
    expect(transformActionPresetBatchApplication(project, input)).toMatchObject({
      ok: false, skipped: [{ layerId: IDS.layerChar, code: 'conflict' }],
    });
    const moved = transformActionPresetBatchApplication(project, {
      ...input, params: { ...input.params, startMs: 1750 },
    });
    expect(moved).toMatchObject({ ok: true, skipped: [] });
    if (!moved.ok) throw new Error(moved.errors.join(' '));
    expect(moved.project.shots[0]!.timelineEvents).toContainEqual(original);
    const replaced = transformActionPresetBatchApplication(project, { ...input, conflict: 'replace' });
    if (!replaced.ok) throw new Error(replaced.errors.join(' '));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced.project)));
    expect([624, 625, 1124, 1125, 1500, 1550].map((time) => at(reopened, time, IDS.layerChar).currentExpressionId))
      .toEqual([IDS.expressionAngry, IDS.expressionNormal, IDS.expressionNormal,
        IDS.expressionAngry, IDS.expressionAngry, IDS.expressionAngry]);
    expect(project.shots[0]!.timelineEvents).toEqual([original]);
  });

  it('restores the previous held value after replacing an entirely contained legacy opacity event', () => {
    const project = buildProject();
    const original: TimelineEvent = { id: crypto.randomUUID(), layerId: IDS.layerAsset, type: 'opacity',
      startMs: 600, endMs: 880, from: 1, to: 0.4, easing: 'ease-in-out' };
    project.shots[0]!.timelineEvents = [original];
    const result = transformActionPresetBatchApplication(project, request({ presetId: 'fade-out', conflict: 'replace',
      layerIds: [IDS.layerAsset] }));
    if (!result.ok) throw new Error(result.errors.join(' '));
    expect(at(result.project, 750, IDS.layerAsset).opacity).not.toBe(at(project, 750, IDS.layerAsset).opacity);
    expect(at(result.project, 1000, IDS.layerAsset).opacity).toBe(0.4);
    expect(at(result.project, 2000, IDS.layerAsset).opacity).toBe(0.4);
  });

  it('protects an in-progress native root curve and an unsliceable quadratic event locally', () => {
    const project = buildProject();
    const layer = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 1500, value: 200, interpolationToNext: 'linear' }] }] };
    project.shots[0]!.timelineEvents = [move(IDS.layerChar, 300, 1600, 'ease-in-out')];
    const result = transformActionPresetBatchApplication(project, request({ presetId: 'move-to', conflict: 'replace' }));
    expect(result).toMatchObject({ ok: false,
      skipped: [{ layerId: IDS.layerAsset, code: 'conflict' }, { layerId: IDS.layerChar, code: 'conflict' }] });
    expect(project.shots[0]!.timelineEvents).toHaveLength(1);
    const coexist = transformActionPresetBatchApplication(project, request({ presetId: 'fade-out' }));
    expect(coexist).toMatchObject({ ok: true, appliedLayerIds: [IDS.layerAsset, IDS.layerChar] });
    if (!coexist.ok) throw new Error(coexist.errors.join(' '));
    expect(coexist.project.shots[0]!.layers[1]!.shotMotion).toEqual(layer.shotMotion);
  });

  it('requires an explicit shot extension and rejects requests from the old open instance', () => {
    const project = buildProject();
    const projectInstanceId = open(project);
    const input = { ...request({ params: { startMs: 2900, durationMs: 500 } }), projectInstanceId };
    const before = editorProjectStore.getSnapshot()!;
    expect(actionPresetStore.applyBatch(input)).toMatchObject({ ok: false, requiredDurationMs: 3400 });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(actionPresetStore.previewBatch({ ...input, extendShot: true }).project?.shots[0]!.durationMs).toBe(3400);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(actionPresetStore.applyBatch({ ...input, extendShot: true }).project?.shots[0]!.durationMs).toBe(3400);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.durationMs).toBe(3000);

    open(project);
    expect(actionPresetStore.applyBatch({ ...input, extendShot: true })).toMatchObject({ ok: false });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });

  it('orders move-to in stage coordinates under an existing parent transform', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const parent = shot.layers.find(({ id }) => id === IDS.layerAsset)!;
    const child = shot.layers.find(({ id }) => id === IDS.layerChar)!;
    parent.scaleX = 1.25;
    parent.scaleY = 1.25;
    parent.rotationDeg = 18;
    child.parentLayerId = parent.id;
    const result = transformActionPresetBatchApplication(project, request({
      presetId: 'move-to', layerIds: [child.id], params: { startMs: 500, durationMs: 500, targetX: 920, targetY: 518 },
    }));
    if (!result.ok) throw new Error(result.errors.join(' '));
    const anchor = evaluatedLayerWorldMatrix(at(result.project, 1000, IDS.layerChar));
    expect(anchor.tx).toBeCloseTo(920);
    expect(anchor.ty).toBeCloseTo(518);
  });

  it('resolves a batch stage destination against the selected parent’s candidate transform', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const child = shot.layers.find(({ id }) => id === IDS.layerChar)!;
    child.parentLayerId = IDS.layerAsset;
    const result = transformActionPresetBatchApplication(project, request({
      presetId: 'move-to', layerIds: [child.id, IDS.layerAsset],
      params: { startMs: 500, durationMs: 500, targetX: 920, targetY: 518 },
    }));
    if (!result.ok) throw new Error(result.errors.join(' '));
    for (const id of [child.id, IDS.layerAsset]) {
      const anchor = evaluatedLayerWorldMatrix(at(result.project, 1000, id));
      expect(anchor.tx).toBeCloseTo(920);
      expect(anchor.ty).toBeCloseTo(518);
    }
  });

  it.each(ACTION_PRESETS)('generates a native $label event at a nonzero GUI start', ({ id }) => {
    const project = buildProject();
    const batch = transformActionPresetBatchApplication(project, request({
      presetId: id, layerIds: [IDS.layerChar], params: { startMs: 890, durationMs: 400,
        targetX: 1200, targetY: 200, expressionId: IDS.expressionAngry },
    }));
    if (!batch.ok) throw new Error(batch.errors.join(' '));
    expect(batch.project.shots[0]!.timelineEvents[0]).toMatchObject({ startMs: 890, endMs: 1290 });
  });
});
