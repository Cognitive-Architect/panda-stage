import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { applyEnsembleRhythm } from '../../src/domain/actions/ensemble-rhythm';
import { setEffectMarker } from '../../src/domain/services/EffectCueService';
import { ProjectSchema } from '../../src/domain';
import { SHOT_TIMELINE_MARKER_LIMIT } from '../../src/domain/models/shot';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject } from '../unit/domain/testProject';

it('adapts exact authored beats to a voiced new dialogue without touching the new performance or original production', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-'));
  const root = path.join(folder, 'rhythm.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(root, { name: '新对白只借节奏' });
    const fixture = buildProject();
    const source = fixture.shots[0]!;
    const targetId = randomUUID(), recipeId = randomUUID(), newDialogue = randomUUID(), shortDialogue = randomUUID();
    const sameClock = randomUUID();
    const sourceAudio = randomUUID(), newAudio = randomUUID(), clipId = randomUUID(), originalMarker = randomUUID();
    const camera = { mode: 'manual' as const, keys: [{
      timeMs: 0, centerX: 400, centerY: 350, zoom: 1.3, rotationDeg: 0, interpolationToNext: 'linear' as const,
    }] };
    const actor = source.layers.find(layer => layer.source.kind === 'character')!;
    const target = { ...source, id: targetId, name: '新戏', durationMs: 5_000, camera,
      layers: [{ ...actor, id: randomUUID(), name: '新镜角色', x: 777, scaleX: 1.25 }], timelineEvents: [], backgroundLayerId: null,
      timelineMarkers: [{ id: originalMarker, name: '新戏自己的落点', timeMs: 500 }],
      audioClips: [{ id: clipId, role: 'dialogue' as const, name: '新声', assetId: newAudio, offsetMs: 125,
        startMs: 500, endMs: 4_000, volume: 0.4 }],
      dialogues: [
        { id: newDialogue, speakerType: 'narrator' as const, subtitleStyleId: source.defaultSubtitleStyleId, text: '新对白，三秒半', startMs: 500, endMs: 4_000, audioClipId: clipId },
        { id: shortDialogue, speakerType: 'narrator' as const, subtitleStyleId: source.defaultSubtitleStyleId, text: '太短', startMs: 4_200, endMs: 4_550 },
        { id: sameClock, speakerType: 'narrator' as const, subtitleStyleId: source.defaultSubtitleStyleId, text: '两秒', startMs: 0, endMs: 2_000 },
      ],
    };
    const assets = [...fixture.assets, ...[sourceAudio, newAudio].map((id, index) => ({
      id, name: index ? '新声' : '原声', kind: 'audio' as const, mimeType: 'audio/wav' as const,
      relativePath: `assets/line-${index}.wav`, durationMs: 5_000,
    }))];
    await files.save(root, { ...fixture, id: created.project.id, assets, shots: [source, target], actionRecipes: [{
      id: recipeId, name: '原来两秒', steps: [], ensemble: {
        roles: [{ id: 'first', label: '先说', kind: 'actor' }, { id: 'second', label: '回应', kind: 'actor' }],
        markers: [{ id: 'hold', label: '停顿', offsetMs: 300 }, { id: 'release', label: '揭晓', offsetMs: 700 },
          { id: 'reply', label: '反应', offsetMs: 1_300 }],
        steps: [
          { id: randomUUID(), slot: 'first', kind: 'dialogue', text: '原对白', audioAssetId: sourceAudio, offsetMs: 0, durationMs: 2_000 },
          { id: randomUUID(), slot: 'first', kind: 'camera', preset: 'push-in', offsetMs: 200, durationMs: 400 },
          { id: randomUUID(), slot: 'second', kind: 'expression', preferredName: '原表情', offsetMs: 1_300, durationMs: 100 },
        ],
      },
    }] });
    editor.open(root, (await files.openReadOnly(root)).project);
    const sessionId = randomUUID();
    const run = (name: string, selection: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { name: 'recipe.ensemble.rhythm.' + name, shotId: targetId, selection,
        session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), () => { throw new Error('Timing plan is not a media preview.'); });
    const selection = { recipeId, targetDialogueId: newDialogue, sourceDurationMs: 2_000,
      markerIds: ['reply', 'hold', 'release'], lockedIntervals: [{ fromMarkerId: 'hold', toMarkerId: 'release' }] };
    const before = editor.getSnapshot()!;
    expect(run('plan', { ...selection, targetDialogueId: shortDialogue })).toMatchObject({ ok: true,
      data: { plan: { canApply: false, blockers: [{ code: 'target-too-short' }], withoutLocks: { marks: expect.any(Array) } } } });
    expect(run('apply', { ...selection, targetDialogueId: shortDialogue })).toMatchObject({ ok: true,
      data: { plan: { canApply: false }, markerIds: [] } });
    expect(run('plan', { ...selection, lockedIntervals: [{ fromMarkerId: 'release', toMarkerId: 'hold' }] })).toMatchObject({ ok: true,
      data: { plan: { canApply: false, blockers: [{ code: 'invalid-lock' }] } } });
    expect(run('plan', { ...selection, lockedIntervals: [{ fromMarkerId: 'hold', toMarkerId: 'reply' }] })).toMatchObject({ ok: true,
      data: { plan: { canApply: false, blockers: [{ code: 'invalid-lock' }] } } });
    expect(run('plan', { ...selection, targetDialogueId: sameClock, lockedIntervals: [] })).toMatchObject({ ok: true,
      data: { plan: { canApply: true, marks: [
        { sourceFrame: 7, targetFrame: 7 }, { sourceFrame: 17, targetFrame: 17 }, { sourceFrame: 31, targetFrame: 31 },
      ] } } });
    const manual = setEffectMarker(before.project, targetId, { name: '原来两秒 · 停顿', timeMs: 1_042 }).project;
    const blocked = applyEnsembleRhythm(manual, targetId, selection);
    expect(blocked).toMatchObject({ markerIds: [], plan: { canApply: false, blockers: [{ code: 'marker-conflict' }] } });
    expect(blocked.project).toBe(manual);
    expect(run('plan', selection)).toMatchObject({ ok: true, data: { plan: { canApply: true,
      mode: 'timing-markers-only', targetRange: { startMs: 500, endMs: 4_000 },
      marks: [{ sourceMarkerId: 'hold', sourceFrame: 7, targetFrame: 25, timeMs: 1_042 },
        { sourceMarkerId: 'release', sourceFrame: 17, targetFrame: 35, timeMs: 1_458 },
        { sourceMarkerId: 'reply', sourceFrame: 31, targetFrame: 63, timeMs: 2_625 }],
      lockedIntervals: [{ fromMarkerId: 'hold', toMarkerId: 'release', frames: 10 }],
    } } });
    expect(editor.getSnapshot()).toBe(before);
    const applied = run('apply', selection);
    expect(applied).toMatchObject({ ok: true, data: { markerIds: [expect.any(String), expect.any(String), expect.any(String)] } });
    expect(run('apply', selection)).toMatchObject({ ok: true, data: { changed: false } });
    const native = editor.getSnapshot()!.project;
    const ownedMarker = native.shots[1]!.timelineMarkers!.find(row => row.name === '原来两秒 · 停顿')!;
    const adjusted = setEffectMarker(native, targetId, { id: ownedMarker.id, name: ownedMarker.name, timeMs: 1_250 }).project;
    expect(applyEnsembleRhythm(adjusted, targetId, selection)).toMatchObject({
      markerIds: [], plan: { canApply: false, blockers: [{ code: 'marker-conflict' }] },
    });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await files.save(root, editor.getSnapshot()!.project);
    const restored = (await files.openReadOnly(root)).project;
    expect(restored.shots[0]).toEqual(before.project.shots[0]);
    expect(restored.shots[1]).toEqual({ ...before.project.shots[1], timelineMarkers: [
      ...before.project.shots[1]!.timelineMarkers!, expect.objectContaining({ name: '原来两秒 · 停顿', timeMs: 1_042 }),
      expect.objectContaining({ name: '原来两秒 · 揭晓', timeMs: 1_458 }),
      expect.objectContaining({ name: '原来两秒 · 反应', timeMs: 2_625 }),
    ] });
    expect(restored.actionRecipes).toEqual(before.project.actionRecipes);
    expect(restored.assets).toEqual(before.project.assets);

    const withCapacity = (open: number) => ProjectSchema.parse({ ...before.project,
      shots: before.project.shots.map(shot => shot.id !== targetId ? shot : { ...shot,
        timelineMarkers: Array.from({ length: SHOT_TIMELINE_MARKER_LIMIT - open }, (_, index) => ({
          id: randomUUID(), name: '导演原标记 ' + index, timeMs: index,
        })),
      }),
    });
    editor.open(root, withCapacity(2));
    const fullSoon = editor.getSnapshot()!;
    expect(run('plan', selection)).toMatchObject({ ok: true, data: { plan: {
      canApply: false, newMarkers: 3, availableSlots: 2, blockers: [{ code: 'marker-capacity' }],
    } } });
    expect(run('apply', selection)).toMatchObject({ ok: true, data: { markerIds: [], changed: false } });
    expect(editor.getSnapshot()).toBe(fullSoon);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    editor.open(root, withCapacity(3));
    expect(run('plan', selection)).toMatchObject({ ok: true, data: { plan: { canApply: true } } });
    expect(run('apply', selection)).toMatchObject({ ok: true, data: { changed: true } });
    const exactlyFull = editor.getSnapshot()!;
    expect(exactlyFull.project.shots[1]!.timelineMarkers).toHaveLength(SHOT_TIMELINE_MARKER_LIMIT);
    expect(run('apply', selection)).toMatchObject({ ok: true, data: { markerIds: expect.any(Array), changed: false } });
    expect(editor.getSnapshot()).toBe(exactlyFull);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});
