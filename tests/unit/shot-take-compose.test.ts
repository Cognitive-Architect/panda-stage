import { describe, expect, it } from 'vitest';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { ProjectSchema } from '../../src/domain';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import {
  applyShotTakeComposition,
  planOccurrenceTakeComposition,
  planShotTakeComposition,
} from '../../src/domain/services/ShotTakeComposeService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { resolveEditorialAudioMix } from '../../src/domain/selectors/editorialMix';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildShot9ThreeTakesFixture() {
  const base = buildProject();
  const exprId = '30000000-0000-4000-8000-000000006001';
  const punchClipId = '20000000-0000-4000-8000-000000006001';
  const twangClipId = '20000000-0000-4000-8000-000000006002';
  const voice1ClipId = '20000000-0000-4000-8000-000000006003';
  const voice2ClipId = '20000000-0000-4000-8000-000000006004';
  const d1Id = '40000000-0000-4000-8000-000000006001';
  const d2Id = '40000000-0000-4000-8000-000000006002';
  const punchAssetId = '10000000-0000-4000-8000-000000006001';
  const twangAssetId = '10000000-0000-4000-8000-000000006002';
  const voice1AssetId = '10000000-0000-4000-8000-000000006003';
  const voice2AssetId = '10000000-0000-4000-8000-000000006004';
  const audioAssets = [
    { id: punchAssetId, name: '拳', durationMs: 550 },
    { id: twangAssetId, name: '弹', durationMs: 590 },
    { id: voice1AssetId, name: '21精灵', durationMs: 2438 },
    { id: voice2AssetId, name: '22狗蛋', durationMs: 3012 },
  ].map(row => ({
    ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'f'.repeat(64),
  }));

  let project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, ...audioAssets],
    shots: base.shots.map((s, i) => i !== 0 ? s : {
      ...s,
      name: '09 职业病',
      durationMs: 7792,
      dialogues: [
        { id: d1Id, characterId: base.characters[0]!.id, voiceProfileId: base.voiceProfiles[0]!.id, subtitleStyleId: base.subtitleStyles[0]!.id,
          audioClipId: voice1ClipId, speakerLayerId: IDS.layerChar, startMs: 0, endMs: 2438, text: 'Ex……cel 修真辅助系统！' },
        { id: d2Id, characterId: base.characters[0]!.id, voiceProfileId: base.voiceProfiles[0]!.id, subtitleStyleId: base.subtitleStyles[0]!.id,
          audioClipId: voice2ClipId, speakerLayerId: IDS.layerChar, startMs: 2438, endMs: 5450, text: '到异世界了，还逃不过打工的命吗？' },
      ],
      audioClips: [
        { id: voice1ClipId, name: '21精灵', assetId: voice1AssetId, startMs: 0, endMs: 2438, offsetMs: 0, volume: 1, role: 'dialogue' as const },
        { id: voice2ClipId, name: '22狗蛋', assetId: voice2AssetId, startMs: 2438, endMs: 5450, offsetMs: 0, volume: 1, role: 'dialogue' as const },
        { id: punchClipId, name: '拳', assetId: punchAssetId, startMs: 1417, endMs: 1967, offsetMs: 0, volume: 1, role: 'sfx' as const },
        { id: twangClipId, name: '弹', assetId: twangAssetId, startMs: 1750, endMs: 2340, offsetMs: 0, volume: 1, role: 'sfx' as const },
      ],
      timelineEvents: [
        { id: exprId, type: 'expression' as const, layerId: IDS.layerChar, startMs: 1208, endMs: 1208, expressionId: base.characters[0]!.expressions![0]!.id },
      ],
    }),
  });

  // Fork Take B: 只晚三帧变脸版 (expr 1208 -> 1333, punch still 1417)
  project = editShotTake(project, IDS.shot, { kind: 'fork', name: '晚三帧变脸版' });
  const takeAId = listShotTakes(project, IDS.shot)!.find(t => t.name === '原版')!.id;
  const takeBId = listShotTakes(project, IDS.shot)!.find(t => t.name === '晚三帧变脸版')!.id;
  project = preserveShotTakes(project, ProjectSchema.parse({
    ...project,
    shots: project.shots.map(s => s.id !== IDS.shot ? s : {
      ...s,
      timelineEvents: s.timelineEvents.map(e => e.id === exprId ? { ...e, startMs: 1333, endMs: 1333 } : e),
    }),
  }));

  // Fork Take C: 变脸和拳声都晚三帧 + 停顿版 (expr 1333, punch 1542, d2 shifted +125ms to 2563..5575)
  project = editShotTake(project, IDS.shot, { kind: 'fork', name: '变脸拳声晚三帧版' });
  const takeCId = listShotTakes(project, IDS.shot)!.find(t => t.name === '变脸拳声晚三帧版')!.id;
  project = preserveShotTakes(project, ProjectSchema.parse({
    ...project,
    shots: project.shots.map(s => s.id !== IDS.shot ? s : {
      ...s,
      dialogues: s.dialogues.map(d => d.id === d2Id ? { ...d, startMs: 2563, endMs: 5575 } : d),
      audioClips: s.audioClips.map(c => c.id === punchClipId
        ? { ...c, startMs: 1542, endMs: 2092 }
        : c.id === voice2ClipId
          ? { ...c, startMs: 2563, endMs: 5575 }
          : c),
    }),
  }));

  // Switch back to 原版 as active
  project = editShotTake(project, IDS.shot, { kind: 'switch', takeId: takeAId });
  return { project, shotId: IDS.shot, takeAId, takeBId, takeCId, exprId, punchClipId, twangClipId, d1Id, d2Id };
}

it('checks the destination expression layer and locked sound independently (#2153)', () => {
  const f = buildShot9ThreeTakesFixture();
  const shot = f.project.shots[0]!;
  const target = crypto.randomUUID();
  shot.layers.push({ ...shot.layers.find(l => l.id === IDS.layerChar)!, id: target, zIndex: 99, locked: true });
  const copy = structuredClone(shot);
  copy.timelineEvents.find(e => e.id === f.exprId)!.layerId = target;
  f.project.shotTakes![0]!.takes.find(t => t.id === f.takeBId)!.overrides = shotTakeOverrides(shot, copy);
  const expressions = planShotTakeComposition(f.project, { shotId: f.shotId, selections: { expressions: f.takeBId } });
  expect(expressions.conflicts).toMatchObject([{ channel: 'expressions', eventId: f.exprId }]);
  const locked = bindEffectCue(f.project, f.shotId, { name: '拳', driver: { kind: 'event', id: f.exprId, edge: 'start' },
    audioClipIds: [f.punchClipId], lockedAudioClipIds: [f.punchClipId], eventIds: [], layerIds: [] });
  const audio = planShotTakeComposition(locked.project, { shotId: f.shotId, selections: { audio: f.takeCId } });
  expect(audio.conflicts).toMatchObject([{ channel: 'audio' }]);
  expect(audio.canApply).toBe(false);
});

describe('cross-take partial composition (#2137)', () => {
  it('composes late expression from Take C with original sound from Take A (expr 1333ms, punch 1417ms, twang 1750ms) and preserves provenance', () => {
    const f = buildShot9ThreeTakesFixture();
    const plan = planShotTakeComposition(f.project, {
      shotId: f.shotId,
      baseTakeId: f.takeAId,
      selections: { expressions: f.takeCId, audio: f.takeAId, pauses: f.takeAId },
    });
    expect(plan.canApply).toBe(true);
    expect(plan.conflicts).toEqual([]);
    expect(plan.sources).toEqual({
      pauses: { takeId: f.takeAId, takeName: '原版', fellBackToBase: false },
      voice: { takeId: f.takeAId, takeName: '原版', fellBackToBase: false },
      expressions: { takeId: f.takeCId, takeName: '变脸拳声晚三帧版', fellBackToBase: false },
      audio: { takeId: f.takeAId, takeName: '原版', fellBackToBase: false },
      motion: { takeId: f.takeAId, takeName: '原版', fellBackToBase: false },
    });
    const composedShot = plan.candidateProject!.shots[0]!;
    expect(composedShot.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1333, endMs: 1333 });
    expect(composedShot.audioClips.find(c => c.id === f.punchClipId)).toMatchObject({ startMs: 1417, endMs: 1967 });
    expect(composedShot.audioClips.find(c => c.id === f.twangClipId)).toMatchObject({ startMs: 1750, endMs: 2340 });
    expect(composedShot.camera).toEqual(f.project.shots[0]!.camera);
    expect(composedShot.dialogues).toEqual(f.project.shots[0]!.dialogues);

    // Three distinct takes for pauses (C), expressions (B), and audio (A)
    const threeWay = planShotTakeComposition(f.project, {
      shotId: f.shotId,
      baseTakeId: f.takeAId,
      selections: { pauses: f.takeCId, expressions: f.takeBId, audio: f.takeAId },
    });
    expect(threeWay.canApply).toBe(true);
    expect(threeWay.sources.pauses.takeName).toBe('变脸拳声晚三帧版');
    expect(threeWay.sources.expressions.takeName).toBe('晚三帧变脸版');
    expect(threeWay.sources.audio.takeName).toBe('原版');
    expect(threeWay.candidateProject!.shots[0]!.dialogues.find(d => d.id === f.d2Id)).toMatchObject({ startMs: 2563, endMs: 5575 });
    expect(threeWay.candidateProject!.shots[0]!.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1333 });
    expect(threeWay.candidateProject!.shots[0]!.audioClips.find(c => c.id === f.punchClipId)).toMatchObject({ startMs: 1417 });
  });

  it('flags locked dialogue conflict on pauses and allows falling back that channel while auditioning remaining choices, plus save/reopen & single undo', () => {
    const f = buildShot9ThreeTakesFixture();
    // Blocked without fallback
    const blocked = planShotTakeComposition(f.project, {
      shotId: f.shotId,
      baseTakeId: f.takeAId,
      selections: { pauses: f.takeCId, expressions: f.takeBId, audio: f.takeAId },
      lockedDialogueIds: [f.d2Id],
    });
    expect(blocked.canApply).toBe(false);
    expect(blocked.candidateProject).toBeNull();
    expect(blocked.conflicts).toEqual([expect.objectContaining({ channel: 'pauses', dialogueId: f.d2Id })]);

    // With fallbackConflictingChannels: pauses reverts to base, expressions + audio still compose cleanly
    const partial = planShotTakeComposition(f.project, {
      shotId: f.shotId,
      baseTakeId: f.takeAId,
      selections: { pauses: f.takeCId, expressions: f.takeBId, audio: f.takeAId },
      lockedDialogueIds: [f.d2Id],
      fallbackConflictingChannels: true,
    });
    expect(partial.canApply).toBe(true);
    expect(partial.sources.pauses).toEqual({ takeId: f.takeAId, takeName: '原版', fellBackToBase: true });
    expect(partial.candidateProject!.shots[0]!.dialogues.find(d => d.id === f.d2Id)).toMatchObject({ startMs: 2438, endMs: 5450 });
    expect(partial.candidateProject!.shots[0]!.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1333 });

    // Adopt as new named take, persist roundtrip, keep all 3 original takes intact, single undo reverts composition
    editorProjectStore.open('C:/synthetic-take-compose.pandastage', f.project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => applyShotTakeComposition(project, {
        shotId: f.shotId,
        baseTakeId: f.takeAId,
        selections: { pauses: f.takeCId, expressions: f.takeBId, audio: f.takeAId },
        saveAsTakeName: '导演合版',
      }).project, '合成跨版创作方案');
      const adopted = editorProjectStore.getSnapshot()!.project;
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
      const takes = listShotTakes(reopened, f.shotId)!;
      expect(takes.map(t => t.name)).toEqual(['原版', '晚三帧变脸版', '变脸拳声晚三帧版', '导演合版']);
      expect(takes.find(t => t.name === '导演合版')!.active).toBe(true);
      // Original takes remain independent and switchable
      const switchedBack = editShotTake(reopened, f.shotId, { kind: 'switch', takeId: f.takeAId });
      expect(switchedBack.shots[0]!.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1208 });
      // Single undo restores prior state cleanly
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.shots);
      expect(listShotTakes(editorProjectStore.getSnapshot()!.project, f.shotId)!.length).toBe(3);
    } finally {
      editorProjectStore.clear();
    }
  });

  it('scopes composition strictly to the second occurrence in 16 -> 17 -> 16 (120 frames), keeping F17 and cut points fixed while changing F89 (#2138)', () => {
    const f = buildShot9ThreeTakesFixture();
    const shot17Id = '50000000-0000-4000-8000-000000006017';
    const seqId = '60000000-0000-4000-8000-000000006001';
    const occ1Id = '60000000-0000-4000-8000-000000006011';
    const occMidId = '60000000-0000-4000-8000-000000006012';
    const occ2Id = '60000000-0000-4000-8000-000000006013';

    const shot17 = {
      ...f.project.shots[0]!,
      id: shot17Id,
      name: '17 藏了什么',
      durationMs: 4000,
      dialogues: [],
      audioClips: [],
      timelineEvents: [],
    };
    const project = ProjectSchema.parse({
      ...f.project,
      fps: 24,
      shots: [f.project.shots[0]!, shot17],
      activeEditorialSequenceId: seqId,
      editorialSequences: [{
        id: seqId,
        name: '16-17-16 试剪',
        occurrences: [
          { id: occ1Id, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 2000 },
          { id: occMidId, shotId: shot17Id, sourceInMs: 1000, sourceOutMs: 3000, rate: 2 },
          { id: occ2Id, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 2000 },
        ],
      }],
    });

    const beforeClock = editorialClock(project);
    expect(beforeClock.durationMs).toBe(5000); // 120 frames @ 24fps
    expect(beforeClock.spans.map(s => [s.startMs, s.endMs])).toEqual([[0, 2000], [2000, 3000], [3000, 5000]]);

    // Preview read-only first
    const planned = planOccurrenceTakeComposition(project, {
      sequenceId: seqId,
      occurrenceId: occ2Id,
      selections: { expressions: f.takeBId, audio: f.takeCId },
      saveAsTakeName: '第二次出场独立合版',
    });
    expect(planned.plan.canApply).toBe(true);
    expect(planned.candidateProject).not.toBeNull();

    // Adopt as single undoable transaction
    editorProjectStore.open('C:/synthetic-occ-compose.pandastage', project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const expectedRevision = editorProjectStore.getSnapshot()!.revision;
      const run = (kind: 'plan' | 'apply') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: {
          name: 'editorial.occurrence.compose.' + kind, session, expectedRevision, sequenceId: seqId, occurrenceId: occ2Id,
          selections: { expressions: f.takeBId, audio: f.takeCId }, saveAsTakeName: '第二次出场独立合版',
          ...(kind === 'plan' ? { previewInEditor: true } : {}),
        },
      }), (view, shotId, range, geometry) => {
        expect([shotId, range, geometry?.startTimeMs]).toEqual([f.shotId, 'project', 3000]);
        expect(resolveEditorialAudioMix(view)!.clips.filter(c => c.name === '拳').map(c => c.startMs)).toEqual([1417, 4542]);
        return true;
      });
      expect(run('plan')).toMatchObject({ ok: true, data: { canApply: true, previewed: true } });
      expect(editorProjectStore.getSnapshot()!.project).toBe(before);
      expect(run('apply')).toMatchObject({ ok: true, data: { takeId: expect.any(String), sources: { audio: { takeId: f.takeCId } } } });

      const adopted = editorProjectStore.getSnapshot()!.project;
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
      const afterClock = editorialClock(reopened);
      // Cut points F47/48 (2000ms) and F71/72 (3000ms) remain fixed
      expect(afterClock.durationMs).toBe(5000);
      expect(afterClock.spans.map(s => [s.startMs, s.endMs])).toEqual([[0, 2000], [2000, 3000], [3000, 5000]]);
      // First occurrence (F17) and live source shot stay unchanged (expr 1208ms, punch 1417ms)
      expect(afterClock.spans[0]!.shot.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1208 });
      expect(afterClock.spans[0]!.shot.audioClips.find(c => c.id === f.punchClipId)).toMatchObject({ startMs: 1417 });
      expect(reopened.shots[0]!.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1208 });
      // Second occurrence (F89) reflects ONLY the composed expression (1333ms) and single-offset punch (1542ms)
      expect(afterClock.spans[2]!.shot.timelineEvents.find(e => e.id === f.exprId)).toMatchObject({ startMs: 1333 });
      expect(afterClock.spans[2]!.shot.audioClips.find(c => c.id === f.punchClipId)).toMatchObject({ startMs: 1542 });
      // Audio mix reflects different punch timestamps for occurrence 1 (1417ms) vs occurrence 2 (3000 + 1542 = 4542ms)
      const mix = resolveEditorialAudioMix(reopened)!;
      const punchClips = mix.clips.filter(c => c.name === '拳').sort((a, b) => a.startMs - b.startMs);
      expect(punchClips.map(c => c.startMs)).toEqual([1417, 4542]);

      // Single undo restores both occurrences and all source takes
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(before.editorialSequences);
      expect(listShotTakes(editorProjectStore.getSnapshot()!.project, f.shotId)!.length).toBe(3);
    } finally {
      editorProjectStore.clear();
    }
  });
});

it('combines recording and pause timing by dialogue ID (#2153 R4)', () => {
  const f = buildShot9ThreeTakesFixture();
  const plan = planShotTakeComposition(f.project, { shotId: f.shotId, baseTakeId: f.takeAId,
    selections: { voice: f.takeBId, pauses: f.takeCId } });
  const shot = plan.candidateProject!.shots[0]!;
  const line = shot.dialogues.find(d => d.id === f.d2Id)!;
  expect(line.startMs).toBe(2563);
  expect(shot.audioClips.find(c => c.id === line.audioClipId)?.startMs).toBe(2563);
});

it.each(['missing', 'text', 'timing'])('keeps the locked second line when voice is %s (#2153 R5)', kind => {
  const f = buildShot9ThreeTakesFixture();
  const shot = f.project.shots[0]!;
  const copy = structuredClone(shot);
  const line = copy.dialogues.find(row => row.id === f.d2Id)!;
  if (kind === 'missing') {
    copy.dialogues = copy.dialogues.filter(row => row.id !== line.id);
    copy.audioClips = copy.audioClips.filter(row => row.id !== line.audioClipId);
  } else if (kind === 'text') line.text += '改';
  else line.endMs += 125;
  f.project.shotTakes![0]!.takes.find(row => row.id === f.takeBId)!.overrides = shotTakeOverrides(shot, copy);
  const plan = planShotTakeComposition(f.project, { shotId: f.shotId, baseTakeId: f.takeAId,
    selections: { voice: f.takeBId, expressions: f.takeCId }, lockedDialogueIds: [f.d2Id], fallbackConflictingChannels: true });
  expect(plan.sources.voice.fellBackToBase).toBe(true);
  expect(plan.sources.expressions.takeId).toBe(f.takeCId);
  expect(plan.candidateProject!.shots[0]!.dialogues).toEqual(shot.dialogues);
});

it('reports the retained recording timing when pauses cannot fit (#2153 R4)', () => {
  const f = buildShot9ThreeTakesFixture();
  const shot = f.project.shots[0]!;
  const copy = structuredClone(shot);
  const line = copy.dialogues.find(row => row.id === f.d2Id)!;
  line.endMs -= 80;
  copy.audioClips.find(c => c.id === line.audioClipId)!.endMs -= 80;
  f.project.shotTakes![0]!.takes.find(row => row.id === f.takeBId)!.overrides = shotTakeOverrides(shot, copy);
  const plan = planShotTakeComposition(f.project, { shotId: f.shotId, selections: { voice: f.takeBId, pauses: f.takeCId },
    fallbackConflictingChannels: true });
  expect(plan.sources.pauses).toMatchObject({ takeId: f.takeBId, fellBackToBase: true });
  expect(plan.conflicts).toMatchObject([{ channel: 'pauses', dialogueId: f.d2Id }]);
  expect(plan.candidateProject!.shots[0]!.dialogues).toEqual(copy.dialogues);
});

it.each([true, false])('uses the actual pause source when base timing is explicitly selected: %s', explicit => {
  const f = buildShot9ThreeTakesFixture();
  const plan = planShotTakeComposition(f.project, {
    shotId: f.shotId, baseTakeId: f.takeAId,
    selections: { voice: f.takeCId, ...(explicit ? { pauses: f.takeAId } : {}) },
  });
  expect(plan.conflicts).toEqual([]);
  const shot = plan.candidateProject!.shots[0]!;
  const line = shot.dialogues.find(d => d.id === f.d2Id)!;
  const start = explicit ? 2438 : 2563;
  expect(line.startMs).toBe(start);
  expect(shot.audioClips.find(c => c.id === line.audioClipId)?.startMs).toBe(start);
  expect(plan.sources.pauses.takeId).toBe(explicit ? f.takeAId : f.takeCId);
  expect(plan.sources.voice.takeId).toBe(f.takeCId);
});
