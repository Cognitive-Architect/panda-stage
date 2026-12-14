import { describe, expect, it } from 'vitest';
import {
  ShotService,
  ProjectSchema,
  applySelectivePaste,
  captureSelectiveLayerSnapshot,
  planAutoScenes,
  partitionScenePlanExceptions,
  propagateEquivalentSceneOverride,
  parseStructuredSceneBlocks,
  resolveBackgroundMatch,
  resolveCharacterMatch,
  resolvePropMatch,
  upsertProjectRule,
} from '../../src/domain';
import { resolveHistoryShortcut } from '../../src/renderer/features/editor/useHistoryShortcuts';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { RepeatCommandStore } from '../../src/renderer/stores/repeatCommandStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildProject, IDS } from './domain/testProject';

const RULE_CHAR = '20000000-0000-4000-8000-000000000001';
const RULE_BG = '20000000-0000-4000-8000-000000000002';
const RULE_STALE = '20000000-0000-4000-8000-000000000003';
const MISSING_CHAR = '20000000-0000-4000-8000-000000000099';

describe('R002: Repeat Last semantics, shortcut separation, Genesis rules & equivalence', () => {
  it('routes Shift+R to repeat separately from Ctrl+Y/Ctrl+Shift+Z redo', () => {
    const baseEvent = {
      altKey: false,
      defaultPrevented: false,
      target: null,
      isComposing: false,
    };
    expect(
      resolveHistoryShortcut({ ...baseEvent, key: 'R', ctrlKey: false, metaKey: false, shiftKey: true }),
    ).toBe('repeat');
    expect(
      resolveHistoryShortcut({ ...baseEvent, key: 'y', ctrlKey: true, metaKey: false, shiftKey: false }),
    ).toBe('redo');
    expect(
      resolveHistoryShortcut({ ...baseEvent, key: 'z', ctrlKey: true, metaKey: false, shiftKey: true }),
    ).toBe('redo');
    expect(
      resolveHistoryShortcut({ ...baseEvent, key: 'z', ctrlKey: true, metaKey: false, shiftKey: false }),
    ).toBe('undo');
  });

  it('repeats batch-property preserving Auto Key time semantics and repeats layout-arrange on a new selection without old IDs', () => {
    const project = buildProject();
    const editor = new EditorProjectStore();
    editor.open('D:/tmp/r002.pandastage', project);
    const shots = new ShotStore(editor, new ShotService());
    shots.select(IDS.shot);
    const selection = new LayerSelectionStore(editor, shots);
    const repeat = new RepeatCommandStore(editor, shots, selection);

    // Static layer at t=500ms respects temporal guard (does not silently mutate base x)
    timelineUiStore.seek(500, 3000);
    timelineUiStore.setLayerMotionAutoKey(true);
    selection.select(IDS.layerAsset);

    repeat.record({
      kind: 'batch-property',
      label: '批量修改位置 X',
      patch: { x: { mode: 'relative', value: 40 } },
      batchProperty: 'x',
      batchMode: 'relative',
      batchValue: 40,
      preserveTimeAndAutoKey: true,
      recordedAutoKey: true,
    });

    const rejectedAtNonZero = repeat.repeatOnCurrentSelection();
    expect(rejectedAtNonZero.ok).toBe(false);

    // Enable root motion capability (depth) on layerAsset & give layerChar a distinct X so align-left moves it
    const currentProj = editor.getSnapshot()!.project;
    editor.updateProject(
      {
        ...currentProj,
        shots: currentProj.shots.map((s) => ({
          ...s,
          layers: s.layers.map((l) =>
            l.id === IDS.layerAsset
              ? { ...l, depth: 0 }
              : l.id === IDS.layerChar
                ? { ...l, x: 200 }
                : l,
          ),
        })),
      },
      'enable motion capability',
    );
    selection.select(IDS.layerAsset);

    const res = repeat.repeatOnCurrentSelection();
    expect(res).toEqual(expect.objectContaining({ ok: true }));
    const updatedLayer = editor.getSnapshot()!.project.shots[0]!.layers.find(
      (l) => l.id === IDS.layerAsset,
    )!;
    // Auto Key wrote a motion keyframe at t=500ms instead of only mutating static base x!
    const xTrack = updatedLayer.shotMotion?.tracks.find((t) => t.property === 'transform.offsetX');
    expect(xTrack?.keys.some((k) => k.timeMs === 500)).toBe(true);

    // Now test layout-arrange repeat on two layers at t=0
    timelineUiStore.setLayerMotionAutoKey(false);
    timelineUiStore.seek(0, 3000);
    selection.selectMarqueeLayers([IDS.layerChar, IDS.layerAsset]);
    repeat.record({
      kind: 'layout-arrange',
      label: '排列图层：水平居中',
      action: 'align-center-x',
    });
    const layoutRes = repeat.repeatOnCurrentSelection();
    expect(layoutRes).toEqual(expect.objectContaining({ ok: true }));
    repeat.dispose();
  });

  it('applies explicit projectRules inside Genesis sceneResolver and surfaces stale rule target feedback', () => {
    let project = buildProject();
    project = upsertProjectRule(project, {
      id: RULE_CHAR,
      kind: 'character-alias',
      matchText: '主角阿熊',
      targetKind: 'character',
      targetId: IDS.character,
    });
    project = upsertProjectRule(project, {
      id: RULE_BG,
      kind: 'background-alias',
      matchText: '竹林清晨',
      targetKind: 'asset',
      targetId: IDS.assetBg,
    });
    project = upsertProjectRule(project, {
      id: RULE_STALE,
      kind: 'character-alias',
      matchText: '已删角色别名',
      targetKind: 'character',
      targetId: MISSING_CHAR,
    });

    const charMatch = resolveCharacterMatch(project, 0, '主角阿熊');
    expect(charMatch.status).toBe('matched');
    expect(charMatch.selectedRef?.characterId).toBe(IDS.character);

    const bgMatch = resolveBackgroundMatch(project, '竹林清晨');
    expect(bgMatch.status).toBe('matched');
    expect(bgMatch.selectedRef).toEqual({ kind: 'image', assetId: IDS.assetBg });

    const staleMatch = resolveCharacterMatch(project, 0, '已删角色别名');
    expect(staleMatch.status).toBe('missing');
    expect(staleMatch.message).toContain('工程规则');

    const propMatch = resolvePropMatch(project, 0, '不存在道具');
    expect(propMatch.status).toBe('missing');
  });

  it('propagates equivalent overrides across Genesis scene blocks while preserving independent exceptions and partitioning exceptions', () => {
    const project = buildProject();
    const script = [
      '镜头：开场',
      '背景：神秘山谷',
      '出场：未知访客',
      '---',
      '镜头：续场',
      '背景：神秘山谷',
      '出场：未知访客',
      '---',
      '镜头：例外场',
      '背景：神秘山谷',
      '出场：未知访客',
    ].join('\n');

    const parsed = parseStructuredSceneBlocks(script);
    expect(parsed.blocks).toHaveLength(3);

    const initialPlan = planAutoScenes(project, parsed.blocks);
    const partitioned = partitionScenePlanExceptions(initialPlan);
    expect(partitioned.exceptionBlocks).toHaveLength(3);
    expect(partitioned.autoResolvedBlocks).toHaveLength(0);

    const b0 = parsed.blocks[0]!.index;
    const b1 = parsed.blocks[1]!.index;
    const b2 = parsed.blocks[2]!.index;

    // Correct block 0 background once -> propagates to block 1, but block 2 is marked independent exception!
    const bgProp = propagateEquivalentSceneOverride(parsed.blocks, {}, {
      role: 'background',
      sourceBlockIndex: b0,
      override: { kind: 'image', assetId: IDS.assetBg },
      localExceptionBlockIndices: [b2],
    });
    expect(bgProp.propagatedCount).toBe(2);
    expect(bgProp.overrides[b0]?.background).toEqual({ kind: 'image', assetId: IDS.assetBg });
    expect(bgProp.overrides[b1]?.background).toEqual({ kind: 'image', assetId: IDS.assetBg });
    expect(bgProp.overrides[b2]?.background).toBeUndefined();

    // Propagate character across all 3 blocks
    const charProp = propagateEquivalentSceneOverride(parsed.blocks, bgProp.overrides, {
      role: 'character',
      sourceBlockIndex: b0,
      sourceCastIndex: 0,
      override: { characterId: IDS.character },
    });
    expect(charProp.propagatedCount).toBe(3);

    const resolvedPlan = planAutoScenes(project, parsed.blocks, charProp.overrides);
    const afterPartition = partitionScenePlanExceptions(resolvedPlan);
    expect(afterPartition.autoResolvedBlocks).toHaveLength(2);
    expect(afterPartition.exceptionBlocks).toHaveLength(1);
    expect(afterPartition.exceptionBlocks[0]!.blockIndex).toBe(b2);
  });
});

it('R017 repeats successful time-aligned motion paste at the live playhead and leaves the old target alone', () => {
  const base = buildProject();
  const extraId = '20000000-0000-4000-8000-000000000066';
  const shot = base.shots[0]!;
  const assetLayer = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
  const authored = { ...assetLayer, opacity: 0.45, shotMotion: { tracks: [{
    target: { kind: 'layer', layerId: assetLayer.id }, property: 'transform.offsetX', keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 250, value: 35, interpolationToNext: 'linear' },
    ],
  }] } };
  const project = ProjectSchema.parse({ ...base, shots: [{ ...shot, layers: [
    ...shot.layers.map(layer => layer.id === authored.id ? authored : layer),
    { ...assetLayer, id: extraId, name: '复制目的图层', zIndex: 10 },
  ] }] });
  const editor = new EditorProjectStore();
  const shots = new ShotStore(editor, new ShotService());
  const selection = new LayerSelectionStore(editor, shots);
  const repeat = new RepeatCommandStore(editor, shots, selection);
  editor.open('D:/repeat-motion.pandastage', project);
  shots.select(shot.id);
  const snapshot = captureSelectiveLayerSnapshot(project, { shotId: shot.id, layerId: authored.id }, 0);
  const options = { groups: ['motionKeys', 'opacity'] as const, timeAnchor: 'align-to-target-time' as const, targetTimeMs: 500 };
  const first = editor.editProjectWithResult(current => {
    const result = applySelectivePaste(current, snapshot, [{ shotId: shot.id, layerId: IDS.layerChar }], options);
    return { project: result.project, value: result.applied.length, label: '选择性粘贴' };
  });
  expect(first.value).toBe(1);
  repeat.record({ kind: 'selective-paste', label: '选择性粘贴', snapshot, options });
  const before = editor.getSnapshot()!;
  selection.select(extraId);
  timelineUiStore.seek(1000, shot.durationMs);
  try {
    expect(repeat.repeatOnCurrentSelection()).toMatchObject({ ok: true, appliedCount: 1 });
    const current = editor.getSnapshot()!.project.shots[0]!;
    const target = current.layers.find(layer => layer.id === extraId)!;
    expect(target.shotMotion?.tracks[0]?.keys.map(key => key.timeMs)).toEqual([0, 1000, 1250]);
    expect(target.shotMotion?.tracks[0]?.keys.at(-1)?.value).toBe(35);
    expect(target.opacity).toBe(0.45);
    expect(current.layers.find(layer => layer.id === IDS.layerChar)).toEqual(before.project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar));
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    const after = editor.getSnapshot();
    expect(repeat.repeatOnCurrentSelection().ok).toBe(false);
    expect(editor.getSnapshot()).toBe(after);
    expect(editor.history.getSnapshot().undoCount).toBe(2);

    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(before.project);
  } finally { timelineUiStore.seek(0, shot.durationMs); repeat.dispose(); shots.dispose(); }
});
