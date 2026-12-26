import { planEditorialCueRetime } from '../../src/domain/services/EditorialCueRetimeService';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { describe, expect, it } from 'vitest';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { ProjectSchema, type Project } from '../../src/domain';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import {
  applyShotTakeComposition,
  planOccurrenceTakeComposition,
  planOccurrenceKeyRework,
  inspectOccurrenceKeyNeighborhood,
  compareOccurrenceKeyNeighborhood,
  planShotTakeComposition,
} from '../../src/domain/services/ShotTakeComposeService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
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

it('rebuilds an old permitted second appearance key on the latest take, preserving independent hand edits', async () => {
  const f = buildShot9ThreeTakesFixture();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), middle = crypto.randomUUID(), last = crypto.randomUUID();
  const property = 'transform.offsetX' as const;
  const track = { target: { kind: 'layer' as const, layerId: IDS.layerAsset }, property,
    keys: [0, 500, 708, 1000, 2000].map(timeMs => ({ timeMs, value: 440, interpolationToNext: 'linear' as const })) };
  const marker = { id: crypto.randomUUID(), name: '落地', timeMs: 1417 };
  const cue = { id: crypto.randomUUID(), name: '砸门板', driver: { kind: 'marker', id: marker.id },
    lastDriverMs: marker.timeMs, layerIds: [IDS.layerAsset], eventIds: [], audioClipIds: [f.punchClipId],
    audioSyncOffsets: [{ clipId: f.punchClipId, offsetMs: 0 }] };
  const live = ProjectSchema.parse({ ...f.project, shotTakes: [], shots: [
    { ...f.project.shots[0]!, timelineMarkers: [marker], effectCues: [cue], layers: f.project.shots[0]!.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [track] } } : layer) },
    { ...f.project.shots[0]!, id: crypto.randomUUID(), name: '17' },
  ] });
  const shotId = live.shots[0]!.id;
  const scoped = ProjectSchema.parse({ ...live, activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '16→17→16', occurrences: [
    { id: first, shotId, sourceInMs: 0, sourceOutMs: 2000 },
    { id: middle, shotId: live.shots[1]!.id, sourceInMs: 0, sourceOutMs: 2000, rate: 2 },
    { id: last, shotId, sourceInMs: 0, sourceOutMs: 2000 },
  ] }] });
  const request = { projectId: scoped.id, sequenceId, occurrenceId: last, shotId, layerId: IDS.layerAsset, property, keyTimeMs: 708, startMs: 500, endMs: 1001, value: 460 };
  // Reject old or newly introduced incoming overlap, and outgoing overlap too.
  const incoming = ProjectSchema.parse({ ...scoped, editorialSequences: scoped.editorialSequences!.map(sequence => ({
    ...sequence, occurrences: sequence.occurrences.map(occurrence => occurrence.id === last ? {
      ...occurrence, transitionIn: { kind: 'dissolve', durationMs: 900 },
    } : occurrence),
  })) });
  expect(planOccurrenceKeyRework(incoming, incoming, request)).toMatchObject({ status: 'conflict' });
  expect(inspectOccurrenceKeyNeighborhood(incoming, request)).toBeUndefined();
  expect(inspectOccurrenceKeyNeighborhood(scoped, { ...request, occurrenceId: middle })).toBeUndefined();
  expect(planOccurrenceKeyRework(scoped, incoming, request)).toMatchObject({ status: 'conflict' });
  expect(planOccurrenceKeyRework(incoming, scoped, request)).toMatchObject({ status: 'conflict' });
  const outgoing = ProjectSchema.parse({ ...scoped, editorialSequences: scoped.editorialSequences!.map(sequence => ({
    ...sequence, occurrences: sequence.occurrences.map(occurrence => occurrence.id === first ? {
      ...occurrence, sourceOutMs: 1500,
    } : occurrence.id === middle ? { ...occurrence, transitionIn: { kind: 'dissolve', durationMs: 900 } } : occurrence),
  })) });
  expect(planOccurrenceKeyRework(outgoing, outgoing, { ...request, occurrenceId: first })).toMatchObject({ status: 'conflict' });
  const edited = ProjectSchema.parse({ ...scoped, shots: scoped.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, timelineEvents: shot.timelineEvents.map(event => event.id === f.exprId ? { ...event, startMs: 1292, endMs: 1292 } : event),
  }) });
  const result = planOccurrenceKeyRework(scoped, edited, request);
  expect(result.status).toBe('ready');
  if (result.status !== 'ready') throw Error('expected rebase');
  const spans = editorialClock(result.candidateProject).spans;
  expect(spans[0]!.shot).toEqual(edited.shots[0]);
  expect(spans[2]!.shot.effectCues).toEqual(edited.shots[0]!.effectCues);
  expect(spans[2]!.shot.audioClips).toEqual(edited.shots[0]!.audioClips);
  for (const change of ['marker', 'clip', 'offset', 'unbind']) {
    const modified = structuredClone(edited);
    const shot = modified.shots[0]!;
    if (change === 'marker') shot.timelineMarkers![0]!.timeMs = 1500;
    if (change === 'clip') shot.audioClips.find(c => c.id === f.punchClipId)!.startMs = 1500;
    if (change === 'offset') shot.effectCues![0]!.audioSyncOffsets![0]!.offsetMs = -125;
    if (change === 'unbind') shot.effectCues = [];
    expect(planOccurrenceKeyRework(scoped, modified, request)).toMatchObject({ status: 'conflict', reason: expect.stringContaining('联动') });
  }
  expect(spans[2]!.shot.timelineEvents).toEqual(edited.shots[0]!.timelineEvents);
  expect(spans[2]!.shot.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys[2]?.value).toBe(460);
  expect(edited.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys[2]?.value).toBe(440);
  const collision = ProjectSchema.parse({ ...edited, shots: edited.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{ ...track,
      keys: track.keys.map(key => key.timeMs === 500 ? { ...key, value: 450 } : key) }] } } : layer),
  }) });
  expect(planOccurrenceKeyRework(scoped, collision, request)).toMatchObject({ status: 'conflict' });
  const verticalTrack = { ...track, property: 'transform.offsetY' as const };
  const withTracks = (project: Project, tracks: typeof track[] | (typeof track | typeof verticalTrack)[]) => ProjectSchema.parse({
    ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : { ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks } } : layer),
    }),
  });
  const oldMulti = withTracks(scoped, [track, verticalTrack]);
  const liveX = { ...track, keys: track.keys.map(key => key.timeMs === 2000 ? { ...key, timeMs: 1917, value: 490 } : key) };
  const liveY = { ...verticalTrack, keys: verticalTrack.keys.map(key => key.timeMs === 708 ? { ...key, value: 470 } : key) };
  const independent = withTracks(edited, [liveX, liveY]);
  const rebased = planOccurrenceKeyRework(oldMulti, independent, request);
  if (rebased.status !== 'ready') throw Error(rebased.reason);
  const rebasedShot = editorialClock(rebased.candidateProject).spans[2]!.shot;
  expect(rebasedShot.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks).toEqual([
    { ...liveX, keys: liveX.keys.map(key => key.timeMs === 708 ? { ...key, value: 460 } : key) }, liveY,
  ]);
  expect(editorialClock(rebased.candidateProject).spans[0]!.shot).toEqual(independent.shots[0]);
  const insertedNeighbor = { ...track, keys: [...track.keys, { timeMs: 625, value: 441, interpolationToNext: 'linear' as const }]
    .sort((a, b) => a.timeMs - b.timeMs) };
  expect(planOccurrenceKeyRework(oldMulti, withTracks(edited, [insertedNeighbor, liveY]), request)).toMatchObject({ status: 'conflict' });
  const pinned = crypto.randomUUID(), active = crypto.randomUUID();
  const scopedPin = ProjectSchema.parse({ ...scoped, shotTakes: [{ shotId, activeId: active,
    takes: [{ id: active, name: '原版', overrides: [] }, { id: pinned, name: '第二出场', overrides: [] }] }],
    editorialSequences: scoped.editorialSequences!.map(seq => ({ ...seq, occurrences: seq.occurrences.map(occ =>
      occ.id === last ? { ...occ, takeId: pinned } : occ) })),
  });
  const pinnedLive = ProjectSchema.parse({ ...scopedPin, shotTakes: scopedPin.shotTakes!.map(set => ({
    ...set, takes: set.takes.map(take => take.id === pinned ? { ...take,
      overrides: shotTakeOverrides(scoped.shots[0]!, edited.shots[0]!) } : take),
  })) });
  const pinnedResult = planOccurrenceKeyRework(scopedPin, pinnedLive, request);
  if (pinnedResult.status !== 'ready') throw Error(pinnedResult.reason);
  const pinnedSpans = editorialClock(pinnedResult.candidateProject).spans;
  expect(pinnedSpans[0]!.shot).toEqual(scoped.shots[0]);
  expect(pinnedSpans[2]!.shot.timelineEvents).toEqual(edited.shots[0]!.timelineEvents);
  expect(pinnedResult.candidateProject.shotTakes!.find(set => set.shotId === shotId)?.takes.slice(0, 2)).toEqual(pinnedLive.shotTakes![0]!.takes);
  // Earlier takes stored the early clip placement but inherited the source offset.
  const sound = structuredClone(scopedPin);
  const original = sound.shots[0]!;
  original.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.at(-1)!.timeMs = 1292;
  const clip = original.audioClips.find(row => row.id === f.punchClipId)!;
  Object.assign(clip, { startMs: 838, endMs: 1258, syncPointSourceMs: 120 });
  original.timelineMarkers![0]!.timeMs = original.effectCues![0]!.lastDriverMs = 958;
  const early = structuredClone(original);
  Object.assign(early.audioClips.find(row => row.id === clip.id)!, { startMs: 713, endMs: 1133 });
  sound.shotTakes![0]!.takes[1]!.overrides = shotTakeOverrides(original, early);
  const repaired = planOccurrenceKeyRework(sound, sound, request);
  if (repaired.status !== 'ready') throw Error(repaired.reason);
  const moved = planEditorialCueRetime(repaired.candidateProject, { sequenceId, occurrenceId: last, cueId: cue.id, deltaFrames: 1 });
  const shifted = editorialClock(moved.project).spans[2]!.shot;
  expect(shifted.timelineMarkers![0]!.timeMs).toBe(1000);
  expect(shifted.audioClips.find(row => row.id === clip.id)).toMatchObject({ startMs: 755, syncPointSourceMs: 120 });
  expect(editorialClock(moved.project).spans[0]!.shot).toEqual(original);
  const sameKey = ProjectSchema.parse({ ...edited, shots: edited.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{ ...track,
      keys: track.keys.map(key => key.timeMs === 708 ? { ...key, value: 470 } : key) }] } } : layer),
  }) });
  expect(planOccurrenceKeyRework(scoped, sameKey, request)).toMatchObject({ status: 'conflict' });
  expect(planOccurrenceKeyRework(scoped, edited, { ...request, startMs: 600 })).toMatchObject({ status: 'conflict' });
  expect(planOccurrenceKeyRework(scoped, edited, { ...request, protectedRanges: [{ startMs: 750, endMs: 775 }] }))
    .toMatchObject({ status: 'conflict', reason: expect.stringMatching(/「.+」横移 708 ms.*保护区间 750–775 ms.*重叠/) });
  expect(planOccurrenceKeyRework(scoped, edited, { ...request, protectedRanges: [{ startMs: 1100, endMs: 1200 }] })).toMatchObject({ status: 'ready' });
  const folder = await mkdtemp(join(tmpdir(), 'panda-occurrence-rework-'));
  editorProjectStore.open(folder, scoped);
  try {
    let session = { sessionId: crypto.randomUUID(), projectId: scoped.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const previewTimes: number[] = [];
    const run = (action: object, rehearsalDraft?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      rehearsalDraft, sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), (project, actualShotId, range, geometry) => {
      expect(actualShotId).toBe(shotId);
      expect(range).toBe('project');
      expect(geometry?.startPaused).toBe(true);
      expect(geometry?.readOnlySource).toBe(editorProjectStore.getSnapshot()!.project);
      previewTimes.push(geometry!.startTimeMs!);
      // Read-only preview uses actual selected occurrence with hand editing preserved.
      expect(editorialClock(project).spans[2]!.shot.timelineEvents).toEqual(edited.shots[0]!.timelineEvents);
      return true;
    });
    const currentRevision = () => editorProjectStore.getSnapshot()!.revision;
    const started = run({ kind: 'occurrence-key-start', input: request, expectedRevision: currentRevision() });
    if (!started.ok) throw Error(started.message);
    expect(started.data.status).toBe('occurrence-key-proposed');
    const setId = started.data.setId;
    expect(run({ kind: 'occurrence-key-find', expectedRevision: currentRevision(), sequenceId, occurrenceId: last }))
      .toMatchObject({ ok: true, data: { rows: [{ setId, scope: request }] } });
    expect(run({ kind: 'occurrence-key-find', expectedRevision: currentRevision(), sequenceId, occurrenceId: first }))
      .toMatchObject({ ok: true, data: { rows: [] } });
    // Explicit hand change through the same history owner before proposal review.
    editorProjectStore.editProject(() => edited, '导演手调');
    const liveBefore = editorProjectStore.getSnapshot()!.project;
    const reviewed = run({ kind: 'occurrence-key-review', setId, preview: 'candidate', expectedRevision: currentRevision() });
    if (!reviewed.ok) throw Error(reviewed.message);
    expect(reviewed.data).toMatchObject({ status: 'occurrence-key-reviewed', previewed: true, neighborhood: {
      window: { startMs: 500, endMs: 1001 }, outputWindow: { startFrame: 84, endFrame: 97 }, keys: [{ sourceTimeMs: 500, output: { frame: 84, timeMs: 3500 } },
        { sourceTimeMs: 708, output: { frame: 89, timeMs: 3708 } }, { sourceTimeMs: 1000, output: { frame: 96, timeMs: 4000 } }],
      frames: [{ offset: -1, sample: { frame: 88, timeMs: 3666 } }, { offset: 0, sample: { frame: 89, timeMs: 3708 } },
        { offset: 1, sample: { frame: 90, timeMs: 3750 } }],
    } });
    expect(previewTimes).toEqual([3708]);
    for (const frame of [88, 90]) for (const preview of ['original', 'candidate']) {
      expect(run({ kind: 'occurrence-key-review', setId, preview, expectedRevision: currentRevision(),
        comparison: { candidateTakeId: reviewed.data.candidateTakeId, frame } })).toMatchObject({
        ok: true, data: { status: 'occurrence-key-reviewed', previewed: true, comparisonSample: { frame } },
      });
    }
    expect(previewTimes).toEqual([3708, 3666, 3666, 3750, 3750]);
    expect(run({ kind: 'occurrence-key-review', setId, preview: 'candidate', expectedRevision: currentRevision(),
      comparison: { candidateTakeId: reviewed.data.candidateTakeId, frame: 10 } })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(run({ kind: 'occurrence-key-review', setId, preview: 'candidate', expectedRevision: currentRevision(),
      comparison: { candidateTakeId: crypto.randomUUID(), frame: 89 } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(previewTimes).toHaveLength(5);
    expect(editorProjectStore.getSnapshot()!.project).toBe(liveBefore);
    const confirmed = run({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId,
      confirm: true, expectedRevision: currentRevision() });
    expect(confirmed).toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted', takeId: reviewed.data.candidateTakeId } });
    const adopted = editorProjectStore.getSnapshot()!.project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
    expect(editorialClock(reopened).spans[0]!.shot).toEqual(liveBefore.shots[0]);
    expect(editorialClock(reopened).spans[2]!.shot.timelineEvents).toEqual(edited.shots[0]!.timelineEvents);
    expect(editorialClock(reopened).spans[2]!.shot.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys[2]?.value).toBe(460);
    expect(run({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId,
      confirm: true, expectedRevision: currentRevision() })).toMatchObject(confirmed);
    expect(editorProjectStore.getSnapshot()!.project).toBe(adopted);
    expect(run({ kind: 'occurrence-key-accept', setId, candidateTakeId: crypto.randomUUID(),
      confirm: true, expectedRevision: currentRevision() })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    if (!confirmed.ok) throw Error(confirmed.message);
    const automatic = RehearsalDraftSchema.parse(confirmed.data.retainedDraft);
    expect(automatic).toMatchObject({ id: setId, occurrenceKeyArchive: { decision: 'accepted', takeId: reviewed.data.candidateTakeId } });
    const retained = run({ kind: 'retain', setId, candidateId: setId, expectedRevision: currentRevision() });
    if (!retained.ok) throw Error(retained.message);
    const draft = RehearsalDraftSchema.parse(retained.data.retainedDraft);
    expect(draft.occurrenceKeyArchive).toMatchObject({ decision: 'accepted', takeId: reviewed.data.candidateTakeId,
      input: request });
    expect(await createRehearsalDraftStore(folder).retain(scoped.id, folder, draft)).toBe('stored');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(liveBefore);
    const historicalDecision = run({ kind: 'occurrence-key-review', setId, expectedRevision: currentRevision(), preview: 'candidate' });
    expect(historicalDecision).toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted',
      takeId: reviewed.data.candidateTakeId, currentPinMatches: false, currentRevision: currentRevision() } });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(liveBefore);
    expect(run({ kind: 'release', setId })).toMatchObject({ ok: true });
    editorProjectStore.clear(); editorProjectStore.open(folder, reopened);
    session = { ...session, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
    const reloaded = await createRehearsalDraftStore(folder).resume(scoped.id, folder, draft.id);
    const archive = run({ kind: 'resume', draftId: draft.id, expectedRevision: currentRevision() }, reloaded);
    expect(archive).toMatchObject({ ok: true, data: { status: 'occurrence-key-archive', archive: draft.occurrenceKeyArchive } });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(reopened);
  } finally { editorProjectStore.clear(); await rm(folder, { recursive: true, force: true }); }

  const dependencies = (change: (layers: typeof scoped.shots[number]['layers']) => typeof scoped.shots[number]['layers']) =>
    ProjectSchema.parse({ ...scoped, shots: scoped.shots.map(shot => shot.id === shotId ? { ...shot, layers: change(shot.layers) } : shot) });
  const onTarget = (change: Partial<typeof scoped.shots[number]['layers'][number]>) =>
    dependencies(layers => layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, ...change } : layer));
  const emitter = { ...DEFAULT_PARTICLE_EMITTER, space: 'world' as const };
  const anchoredParticles = dependencies(layers => [...layers, {
    ...layers.find(layer => layer.id === IDS.layerAsset)!, id: crypto.randomUUID(), name: '粒子',
    shotMotion: undefined, particleEmitter: { ...emitter, anchor: { layerId: IDS.layerAsset, target: { kind: 'object' } } },
    zIndex: 99,
  }]);
  const masked = dependencies(layers => [...layers, {
    ...layers.find(layer => layer.id === IDS.layerAsset)!, id: crypto.randomUUID(), name: '遮罩',
    shotMotion: undefined, maskTargets: [IDS.layerAsset], zIndex: 99,
  }]);
  const nowMoves = ProjectSchema.parse({ ...edited, shots: edited.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, timelineEvents: [...shot.timelineEvents, { id: crypto.randomUUID(), layerId: IDS.layerAsset,
      type: 'move', startMs: 500, endMs: 900, from: { x: 0, y: 0 }, to: { x: 20, y: 0 }, easing: 'linear' }],
  }) });
  expect(planOccurrenceKeyRework(scoped, nowMoves, request)).toMatchObject({ status: 'conflict' });
  const authorOwned = (fields: object) => ProjectSchema.parse({ ...scopedPin,
    editorialSequences: scopedPin.editorialSequences!.map(seq => ({ ...seq, occurrences:
      seq.occurrences.map(occ => occ.id !== last ? occ : { ...occ, ...fields }) })),
  });
  const chosen = authorOwned({ selectionReason: '手调确认', selectionReasonTakeId: pinned });
  const drafted = authorOwned({ rehearsalDraft: { draftId: crypto.randomUUID(), takeId: pinned } });
  const cueChosen = authorOwned({ cueRetimeSelection: { sequenceId, occurrenceId: last, takeId: pinned, activeTakeId: active,
    previousTakeId: active, takeDigest: 'a'.repeat(64), priorDigest: 'b'.repeat(64) } });
  for (const protectedOccurrence of [chosen, drafted, cueChosen]) {
    expect(planOccurrenceKeyRework(protectedOccurrence, protectedOccurrence, request)).toMatchObject({ status: 'conflict' });
  }
  for (const complex of [onTarget({ maskTargets: [] }), onTarget({ particleEmitter: emitter }), anchoredParticles, masked]) {
    expect(planOccurrenceKeyRework(complex, complex, request)).toMatchObject({ status: 'conflict' });
  }
});

it('E2 keeps conflicting short-span keys together and adopts independently approved expression in repeated occurrence', async () => {
  const f = buildShot9ThreeTakesFixture();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), last = crypto.randomUUID(), restore = crypto.randomUUID(), listener = crypto.randomUUID();
  const track = { target: { kind: 'layer' as const, layerId: IDS.layerAsset }, property: 'transform.offsetX' as const,
    keys: [0, 500, 708, 833, 1000, 2000].map(timeMs => ({ timeMs, value: 440, interpolationToNext: 'linear' as const })) };
  const source = f.project.shots[0]!;
  const actor = source.layers.find(layer => layer.id === IDS.layerChar)!;
  const [neutral, reaction] = f.project.characters[0]!.expressions!;
  const event = { id: crypto.randomUUID(), type: 'expression' as const, layerId: listener, startMs: 500, endMs: 500, expressionId: neutral!.id };
  const shot = { ...source, layers: [...source.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [track] } } : layer),
    { ...actor, id: listener, name: '听者', zIndex: actor.zIndex + 10 }], timelineEvents: [...source.timelineEvents, event,
    { ...event, id: restore, startMs: 1000, endMs: 1000 }] };
  const frozen = ProjectSchema.parse({ ...f.project, shotTakes: [], shots: [shot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两次', occurrences: [first, last].map(id => ({ id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 2000 })) }] });
  const current = structuredClone(frozen);
  current.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value = 470;
  const request = { projectId: frozen.id, sequenceId, occurrenceId: last, shotId: shot.id,
    property: 'selection' as const, layerId: IDS.layerAsset, keyTimeMs: 708, startMs: 500, endMs: 1001,
    items: [{ kind: 'motion' as const, layerId: IDS.layerAsset, keys: [{ timeMs: 708, value: 460 }, { timeMs: 833, value: 450 }] },
      { kind: 'expression' as const, eventId: event.id, layerId: listener, expressionId: reaction!.id }], protectedRanges: [] };
  const plan = planOccurrenceKeyRework(frozen, current, request);
  expect(plan.status).toBe('ready');
  if (plan.status !== 'ready') throw Error(plan.reason);
  expect(plan.items?.map(row => row.status)).toEqual(['conflict', 'ready']);
  expect(editorialClock(plan.candidateProject).spans[0]!.shot).toEqual(current.shots[0]);
  const repaired = editorialClock(plan.candidateProject).spans[1]!.shot;
  expect(repaired.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]!.keys.map(key => key.value)).toEqual([440,440,470,440,440,440]);
  expect(repaired.timelineEvents.find(row => row.id === event.id)).toMatchObject({ expressionId: reaction!.id });
  expect(repaired.audioClips).toEqual(current.shots[0]!.audioClips);
  const clean = planOccurrenceKeyRework(frozen, frozen, request);
  if (clean.status !== 'ready') throw Error(clean.reason);
  expect(clean.items?.map(row => row.status)).toEqual(['ready','ready']);
  expect(editorialClock(clean.candidateProject).spans[1]!.shot.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(key => key.value)).toEqual([440,440,460,450,440,440]);
  // The next authored switch is not necessarily an effective restore. In particular,
  // a controller-local bake without a matching unbound interval never restores
  // the neutral expression; edited reaction must not leak into the protected pose.
  const protectedAfter = { ...request, protectedRanges: [{ startMs: 1001, endMs: 1500 }] };
  const ordinaryRestore = planOccurrenceKeyRework(frozen, frozen, protectedAfter);
  if (ordinaryRestore.status !== 'ready') throw Error(ordinaryRestore.reason);
  expect(ordinaryRestore.items?.map(row => row.status)).toEqual(['ready', 'ready']);
  expect(evaluateShotAtTime(editorialClock(ordinaryRestore.candidateProject).spans[1]!.shot, 1200, ordinaryRestore.candidateProject)
    .layers.find(row => row.id === listener)?.currentExpressionId).toBe(neutral!.id);
  for (const specialRestore of [
    { localControllerBakeId: crypto.randomUUID() },
    { switchClock: 'frame' as const },
  ]) {
    const altered = ProjectSchema.parse({ ...frozen, shots: [{ ...shot, timelineEvents: shot.timelineEvents.map(row =>
      row.id === restore ? { ...row, ...specialRestore } : row) }] });
    const partial = planOccurrenceKeyRework(altered, altered, protectedAfter);
    if (partial.status !== 'ready') throw Error(partial.reason);
    const alteredShot = editorialClock(partial.candidateProject).spans[1]!.shot;
    expect(evaluateShotAtTime(alteredShot, 1200, partial.candidateProject).layers.find(row => row.id === listener)?.currentExpressionId)
      .toBe(evaluateShotAtTime(altered.shots[0]!, 1200, altered).layers.find(row => row.id === listener)?.currentExpressionId);
    expect(partial.items?.map(row => row.status)).toEqual(['ready', 'conflict']);
  }
  const ambiguous = ProjectSchema.parse({ ...frozen, shots: [{ ...shot, timelineEvents: [...shot.timelineEvents,
    { ...event, id: crypto.randomUUID(), startMs: 1000, endMs: 1000, expressionId: reaction!.id }] }] });
  const unbound = ProjectSchema.parse({ ...frozen, shots: [{ ...shot, layers: shot.layers.map(row => row.id === listener ?
    { ...row, controllerUnboundRanges: [{ controllerId: crypto.randomUUID(), startMs: 1000, endMs: 1200 }] } : row) }] });
  for (const altered of [ambiguous, unbound]) {
    expect(planOccurrenceKeyRework(altered, altered, protectedAfter)).toMatchObject({ status: 'ready',
      items: [{ status: 'ready' }, { status: 'conflict' }] });
  }
  // A protected expression can be returned while a distinct, valid range survives.
  const protectedPlan = planOccurrenceKeyRework(frozen, frozen, { ...request,
    startMs: 0, endMs: 2000, protectedRanges: [{ startMs: 500, endMs: 501 }] });
  expect(protectedPlan.status).toBe('conflict'); // both true affected ranges touch the protection
  const conflictExpression = structuredClone(frozen);
  // A manual expression change is not overwritten even if it happens to
  // equal the proposed value; motion is still eligible.
  const changedEvent = conflictExpression.shots[0]!.timelineEvents.find(row => row.id === event.id)!;
  if (changedEvent.type !== 'expression') throw Error('fixture');
  changedEvent.expressionId = reaction!.id;
  const motionOnly = planOccurrenceKeyRework(frozen, conflictExpression, request);
  if (motionOnly.status !== 'ready') throw Error(motionOnly.reason);
  expect(motionOnly.items?.map(row => row.status)).toEqual(['ready', 'conflict']);
  // Agent uses the actual existing session and frozen candidate lifecycle.
  const folder = await mkdtemp(join(tmpdir(), 'panda-e2-rework-'));
  editorProjectStore.open(folder, frozen);
  try {
    const session = { sessionId: crypto.randomUUID(), projectId: frozen.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const previews: Project[] = [];
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), project => { previews.push(project); return true; });
    const revision = () => editorProjectStore.getSnapshot()!.revision;
    const start = run({ kind: 'occurrence-key-start', input: request, expectedRevision: revision() });
    if (!start.ok) throw Error(start.message);
    expect(start.data.status).toBe('occurrence-key-proposed');
    const setId = start.data.setId;
    editorProjectStore.editProject(() => current, '导演精修');
    const liveBefore = editorProjectStore.getSnapshot()!.project;
    for (const preview of ['original', 'current', 'candidate']) {
      expect(run({ kind: 'occurrence-key-review', setId, expectedRevision: revision(), preview }))
        .toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed', previewed: true,
          items: [{ status: 'conflict' }, { status: 'ready' }] } });
      expect(editorProjectStore.getSnapshot()!.project).toBe(liveBefore);
    }
    expect(editorialClock(previews[0]!).spans[1]!.shot.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value).toBe(440);
    expect(editorialClock(previews[1]!).spans[1]!.shot.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value).toBe(470);
    expect(editorialClock(previews[2]!).spans[1]!.shot.timelineEvents.find(row => row.id === event.id)).toMatchObject({ expressionId: reaction!.id });
    const reviewed = run({ kind: 'occurrence-key-review', setId, expectedRevision: revision() });
    if (!reviewed.ok) throw Error(reviewed.message);
    const confirmed = run({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId, expectedRevision: revision(), confirm: true });
    expect(confirmed).toMatchObject({ ok: true, data: { status: 'occurrence-key-accepted', takeId: reviewed.data.candidateTakeId,
      retainedDraft: { occurrenceKeyArchive: { selectionItems: [{ status: 'conflict' }, { status: 'ready' }] } } } });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
    expect(editorialClock(saved).spans[0]!.shot).toEqual(liveBefore.shots[0]);
    expect(editorialClock(saved).spans[1]!.shot.timelineEvents.find(row => row.id === event.id)).toMatchObject({ expressionId: reaction!.id });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(liveBefore);
  } finally { editorProjectStore.clear(); await rm(folder, { recursive: true, force: true }); }
});

it.each([
  { times: [0, 42, 83, 250], rate: 6, sourceInMs: 0, sourceSample: 246, mappedFrame: 25, frame: 25, comparisonSource: 246, endFrame: 26 },
  { times: [0, 42, 83, 125], rate: 8, sourceInMs: 0, sourceSample: undefined, mappedFrame: undefined, frame: undefined, comparisonSource: undefined, endFrame: undefined },
  { times: [0, 42, 83, 125], rate: 8, sourceInMs: 42, sourceSample: 42, mappedFrame: 24, frame: undefined, comparisonSource: undefined, endFrame: 25 },
  { times: [0, 42, 83, 167], rate: 2, sourceInMs: 42, sourceSample: 42, mappedFrame: 24, frame: 25, comparisonSource: 124, endFrame: 26 },
])('reviews only an actual changed output sample for compressed source keys $times at $rate, trim $sourceInMs', ({ times, rate, sourceInMs, sourceSample, mappedFrame, frame, comparisonSource, endFrame }) => {
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const shotId = IDS.shot, property = 'transform.offsetX' as const;
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer', layerId: layer.id }, property,
      keys: times.map(timeMs => ({ timeMs, value: 440, interpolationToNext: 'linear' })),
    }] } } : layer),
  })), activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: 'subframe', occurrences: [first, second].map(id => ({
    id, shotId, sourceInMs: id === second ? sourceInMs : 0, sourceOutMs: 1000, ...(id === second && { rate }),
  })) }] });
  const input = { projectId: project.id, sequenceId, occurrenceId: second, shotId, layerId: IDS.layerAsset, property,
    keyTimeMs: times[2]!, startMs: times[1]!, endMs: times[3]! + 1, value: 460 };
  const neighborhood = inspectOccurrenceKeyNeighborhood(project, input)!;
  expect(neighborhood.frames[1]!.sample?.frame).toBe(mappedFrame);
  expect(neighborhood.frames[1]!.sample?.sourceTimeMs).toBe(sourceSample);
  expect(neighborhood.outputWindow).toEqual(mappedFrame === undefined ? undefined : { startFrame: mappedFrame, endFrame });
  editorProjectStore.open('subframe-neighbor.pandastage', project);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const viewTimes: number[] = [];
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action: { expectedRevision: before.revision, ...action } },
    }), (_project, _shotId, _range, geometry) => { viewTimes.push(geometry!.startTimeMs!); return true; });
    const started = run({ kind: 'occurrence-key-start', input });
    expect(started).toMatchObject({ ok: true, data: { status: 'occurrence-key-proposed' } });
    if (!started.ok) throw Error(started.message);
    const setId = started.data.setId;
    const reviewed = run({ kind: 'occurrence-key-review', setId, preview: 'candidate' });
    expect(reviewed).toMatchObject({ ok: true, data: { status: 'occurrence-key-reviewed', previewed: true,
      candidatePreviewRequested: frame !== undefined, ...(frame === undefined && { comparisonUnavailable: true }) } });
    if (!reviewed.ok) throw Error(reviewed.message);
    if (frame !== undefined) {
      expect(reviewed.data.comparisonSample).toMatchObject({ frame, sourceTimeMs: comparisonSource });
      expect(viewTimes).toEqual([1041]);
    } else {
      expect(reviewed.data.comparisonSample).toBeUndefined();
      expect(viewTimes).toEqual([1000 + Math.round((times[2]! - sourceInMs) / rate)]); // explicit source-only fallback, not a verified output picture
      expect(run({ kind: 'occurrence-key-accept', setId, candidateTakeId: reviewed.data.candidateTakeId, confirm: true }))
        .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    // Net-zero native property changes cannot provide a verified comparison sample.
    expect(compareOccurrenceKeyNeighborhood(project, project, input)?.frames[1]!.sample).toBeUndefined();
  } finally { editorProjectStore.clear(); }
});
