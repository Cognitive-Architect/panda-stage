import { describe, expect, it } from 'vitest';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { ProjectSchema } from '../../src/domain';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { applyShotTakeComposition, planShotTakeComposition } from '../../src/domain/services/ShotTakeComposeService';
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
      expressions: { takeId: f.takeCId, takeName: '变脸拳声晚三帧版', fellBackToBase: false },
      audio: { takeId: f.takeAId, takeName: '原版', fellBackToBase: false },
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
});
