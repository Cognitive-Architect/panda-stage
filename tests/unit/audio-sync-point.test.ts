import { AudioClipService, ImpactTrimConflict } from '../../src/domain/services/AudioClipService';
import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import {
  bindEffectCue,
  planAlignAudioClipSyncPointToCue,
  planAudioClipTrimWithCueSync,
  resolveClipSyncPoint,
  setAudioClipSyncPoint,
  setEffectCueAudioTiming,
  setEffectMarker,
} from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildShot16Fixture() {
  const base = buildProject();
  const bagAssetId = '10000000-0000-4000-8000-000000005001';
  const doorAssetId = '10000000-0000-4000-8000-000000005002';
  const fallAssetId = '10000000-0000-4000-8000-000000005003';
  const crackAssetId = '10000000-0000-4000-8000-000000005004';
  const voiceAssetId = '10000000-0000-4000-8000-000000005005';
  const bagClipId = '20000000-0000-4000-8000-000000005001';
  const doorClipId = '20000000-0000-4000-8000-000000005002';
  const fallClipId = '20000000-0000-4000-8000-000000005003';
  const crackClipId = '20000000-0000-4000-8000-000000005004';
  const voiceClipId = '20000000-0000-4000-8000-000000005005';
  const dialogueId = '30000000-0000-4000-8000-000000005001';

  const audioAssets = [
    { id: bagAssetId, name: '麻袋摩擦撞门', durationMs: 600 },
    { id: doorAssetId, name: '破门', durationMs: 980 },
    { id: fallAssetId, name: '摔', durationMs: 649 },
    { id: crackAssetId, name: '咔嚓', durationMs: 280 },
    { id: voiceAssetId, name: '39狗蛋', durationMs: 2692 },
  ].map(row => ({
    ...row,
    kind: 'audio' as const,
    relativePath: `assets/${row.id}.wav`,
    mimeType: 'audio/wav' as const,
    sha256: 'e'.repeat(64),
  }));

  let project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, ...audioAssets],
    shots: base.shots.map((shot, idx) => idx !== 0 ? shot : {
      ...shot,
      name: '16 我刚提的新门',
      durationMs: 3208,
      dialogues: [{
        id: dialogueId,
        characterId: base.characters[0]!.id,
        voiceProfileId: base.voiceProfiles[0]!.id,
        subtitleStyleId: base.subtitleStyles[0]!.id,
        audioClipId: voiceClipId,
        startMs: 0,
        endMs: 2692,
        text: '我刚提的新门啊……',
        autoSpeechDisabled: true,
      }],
      audioClips: [
        { id: voiceClipId, name: '39狗蛋', assetId: voiceAssetId, startMs: 0, endMs: 2692, offsetMs: 0, volume: 1, role: 'dialogue' as const },
        { id: doorClipId, name: '破门', assetId: doorAssetId, startMs: 0, endMs: 980, offsetMs: 0, volume: 1, role: 'sfx' as const },
        { id: fallClipId, name: '摔', assetId: fallAssetId, startMs: 708, endMs: 1357, offsetMs: 0, volume: 1, role: 'sfx' as const },
        { id: crackClipId, name: '咔嚓', assetId: crackAssetId, startMs: 1042, endMs: 1322, offsetMs: 0, volume: 1, role: 'sfx' as const },
        { id: bagClipId, name: '麻袋落地砰', assetId: bagAssetId, startMs: 833, endMs: 1433, offsetMs: 0, volume: 1, role: 'sfx' as const },
      ],
    }),
  });

  const marked = setEffectMarker(project, IDS.shot, { name: '麻袋落地', timeMs: 833 });
  const bound = bindEffectCue(marked.project, IDS.shot, {
    name: '麻袋落地音效',
    driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [],
    eventIds: [],
    audioClipIds: [bagClipId],
  });
  project = bound.project;
  return { project, shotId: IDS.shot, cueId: bound.cue.id, markerId: marked.marker.id, bagClipId, doorClipId, fallClipId, crackClipId, voiceClipId };
}

describe('audio clip sync point selection and cue alignment (#2135)', () => {
  it('aligns chosen 120ms impact to 833ms (clip starts at 713ms) and follows marker move to 958ms (clip starts at 838ms)', () => {
    const f = buildShot16Fixture();
    const aligned = planAlignAudioClipSyncPointToCue(f.project, f.shotId, f.cueId, f.bagClipId, { syncPointSourceMs: 120 });
    expect(aligned.ok).toBe(true);
    expect(aligned.shortfallMs).toBe(0);
    expect(aligned.impactShotMs).toBe(833);
    const shotAfterAlign = aligned.project.shots[0]!;
    const bagAfterAlign = shotAfterAlign.audioClips.find(c => c.id === f.bagClipId)!;
    expect(bagAfterAlign).toMatchObject({ startMs: 713, endMs: 1313, offsetMs: 0, syncPointSourceMs: 120 });

    // Unrelated SFX, dialogue, and shot duration are untouched
    expect(shotAfterAlign.durationMs).toBe(3208);
    expect(shotAfterAlign.audioClips.find(c => c.id === f.doorClipId)).toEqual(f.project.shots[0]!.audioClips.find(c => c.id === f.doorClipId));
    expect(shotAfterAlign.audioClips.find(c => c.id === f.fallClipId)).toEqual(f.project.shots[0]!.audioClips.find(c => c.id === f.fallClipId));
    expect(shotAfterAlign.audioClips.find(c => c.id === f.crackClipId)).toEqual(f.project.shots[0]!.audioClips.find(c => c.id === f.crackClipId));
    expect(shotAfterAlign.dialogues).toEqual(f.project.shots[0]!.dialogues);

    // Move landing marker from 833ms to 958ms -> clip moves from 713ms to 838ms once
    const retimed = planEffectCueRetime(aligned.project, f.shotId, f.cueId, 958);
    expect(retimed.receipt.conflicts).toEqual([]);
    const bagAfterRetime = retimed.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(bagAfterRetime).toMatchObject({ startMs: 838, endMs: 1438, offsetMs: 0, syncPointSourceMs: 120 });

    // Persist roundtrip and export mix parity
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(retimed.project)));
    const reopenedBag = reopened.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(resolveClipSyncPoint(reopenedBag, { sourceTimeMs: 15, shotTimeMs: 853, leadingSilenceMs: 15 })).toMatchObject({
      origin: 'manual',
      sourceTimeMs: 120,
      preRollMs: 120,
      shotTimeMs: 958,
    });
    const mixPlan = buildFormalExportAudioMixPlan(reopened.shots[0]!.durationMs, [{
      clipId: reopenedBag.id, assetId: reopenedBag.assetId, role: reopenedBag.role, sourcePath: 'bag.wav',
      startMs: reopenedBag.startMs, endMs: reopenedBag.endMs, offsetMs: reopenedBag.offsetMs, volume: reopenedBag.volume,
    }]);
    expect(mixPlan.clips[0]!.startMs + (reopenedBag.syncPointSourceMs! - mixPlan.clips[0]!.sourceOffsetMs)).toBe(958);
  });

  it('reports exact shortfall when pre-roll does not fit at shot start without auto-trimming, and supports single-step undo', () => {
    const f = buildShot16Fixture();
    // Move marker to 80ms where 120ms pre-roll cannot fit (shortfall 40ms)
    const earlyMarker = setEffectMarker(f.project, f.shotId, { id: f.markerId, name: '麻袋落地', timeMs: 80 });
    const earlyCueProject = ProjectSchema.parse({
      ...earlyMarker.project,
      shots: earlyMarker.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        effectCues: s.effectCues?.map(c => c.id === f.cueId ? { ...c, lastDriverMs: 80 } : c),
      }),
    });
    const blocked = planAlignAudioClipSyncPointToCue(earlyCueProject, f.shotId, f.cueId, f.bagClipId, { syncPointSourceMs: 120 });
    expect(blocked.ok).toBe(false);
    expect(blocked.shortfallMs).toBe(40);
    expect(blocked.reason).toContain('40');
    expect(blocked.project).toBe(earlyCueProject);
    expect(blocked.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)).toMatchObject({ startMs: 833, offsetMs: 0 });

    // Legacy clip without syncPointSourceMs falls back to onset suggestion
    const legacyClip = f.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(resolveClipSyncPoint(legacyClip, { sourceTimeMs: 25, shotTimeMs: 858, leadingSilenceMs: 25 })).toMatchObject({
      origin: 'onset',
      sourceTimeMs: 25,
      shotTimeMs: 858,
    });

    // Single-step undo via EditorProjectStore restores original clip position and clears syncPointSourceMs
    editorProjectStore.open('C:/synthetic-sync-point.pandastage', f.project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => {
        const res = planAlignAudioClipSyncPointToCue(project, f.shotId, f.cueId, f.bagClipId, { syncPointSourceMs: 120 });
        if (!res.ok) throw new Error(res.reason);
        return res.project;
      }, '对准撞击响点');
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)).toMatchObject({ startMs: 713, syncPointSourceMs: 120 });
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips).toEqual(before.shots[0]!.audioClips);
      // setAudioClipSyncPoint can also clear syncPointSourceMs cleanly
      const setOnly = setAudioClipSyncPoint(f.project, f.shotId, f.bagClipId, 120);
      expect(setOnly.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!.syncPointSourceMs).toBe(120);
      const cleared = setAudioClipSyncPoint(setOnly, f.shotId, f.bagClipId, null);
      expect(cleared.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!.syncPointSourceMs).toBeUndefined();
    } finally {
      editorProjectStore.clear();
    }
  });

  it('preserves intentional +1/-1 frame offset without drift across repeated retimes, handles trim keeping or removing impact, and supports detach (#2136)', () => {
    const f = buildShot16Fixture();
    // 24 fps: 1 frame = 42ms, 3 frames = 125ms
    const late1Frame = planAlignAudioClipSyncPointToCue(f.project, f.shotId, f.cueId, f.bagClipId, { syncPointSourceMs: 120, cueOffsetMs: 42 });
    expect(late1Frame.ok).toBe(true);
    expect(late1Frame.impactShotMs).toBe(875); // 833 + 42
    expect(late1Frame.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)).toMatchObject({ startMs: 755, endMs: 1355 });

    // Delay landing by 3 frames (833 -> 958), then move back and forth repeatedly: zero drift
    let cur = late1Frame.project;
    for (const target of [958, 833, 1000, 958]) {
      const step = planEffectCueRetime(cur, f.shotId, f.cueId, target);
      expect(step.receipt.conflicts).toEqual([]);
      cur = step.project;
    }
    const bagAfterJitter = cur.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(bagAfterJitter.startMs + (bagAfterJitter.syncPointSourceMs! - bagAfterJitter.offsetMs)).toBe(958 + 42);

    // Lead by 1 frame (-42ms) works symmetrically
    const early1Frame = planAlignAudioClipSyncPointToCue(cur, f.shotId, f.cueId, f.bagClipId, { syncPointSourceMs: 120, cueOffsetMs: -42 });
    expect(early1Frame.ok).toBe(true);
    expect(early1Frame.impactShotMs).toBe(958 - 42);

    // Trim part of pre-roll (offsetMs 0 -> 50, duration 550): impact 120ms stays inside [50, 600] and stays anchored at 958 + 42
    const trimmedKeep = planAudioClipTrimWithCueSync(cur, f.shotId, f.bagClipId, { offsetMs: 50, durationMs: 550 });
    expect(trimmedKeep.status).toBe('aligned');
    const bagTrimmedKeep = trimmedKeep.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(bagTrimmedKeep).toMatchObject({ offsetMs: 50, startMs: 958 + 42 - (120 - 50), syncPointSourceMs: 120 });

    // Trim past impact (offsetMs 0 -> 150): flagged as impact-trimmed-out, never silently falls back to onset
    const trimmedOut = planAudioClipTrimWithCueSync(cur, f.shotId, f.bagClipId, { offsetMs: 150, durationMs: 450 });
    expect(trimmedOut.status).toBe('impact-trimmed-out');
    expect(trimmedOut.fallbackToOnset).toBe(false);
    expect(trimmedOut.reason).toContain('120');
    expect(trimmedOut.project).toBe(cur);

    // Lock -> move marker -> unlock back to follow preserves new relative offset without breaking retime
    const locked = setEffectCueAudioTiming(cur, f.shotId, f.cueId, f.bagClipId, 'lock');
    const movedWhileLocked = planEffectCueRetime(locked, f.shotId, f.cueId, 1083);
    expect(movedWhileLocked.receipt.conflicts).toEqual([]);
    const restoredFollow = setEffectCueAudioTiming(movedWhileLocked.project, f.shotId, f.cueId, f.bagClipId, 'follow');
    const movedAfterRestore = planEffectCueRetime(restoredFollow, f.shotId, f.cueId, 1125);
    expect(movedAfterRestore.receipt.conflicts).toEqual([]);

    // Detach follow: sound stays at current timestamp; moving marker afterwards does NOT move it
    const detached = setEffectCueAudioTiming(cur, f.shotId, f.cueId, f.bagClipId, 'detach');
    const bagBeforeDetachMove = detached.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
    expect(bagBeforeDetachMove.startMs).toBe(bagAfterJitter.startMs);
    expect(detached.shots[0]!.effectCues).toBeUndefined();

    // Persist roundtrip preserves syncPointSourceMs and cue audioSyncOffsets
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(cur)));
    expect(reopened.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!.syncPointSourceMs).toBe(120);
    expect(reopened.shots[0]!.effectCues![0]!.audioSyncOffsets).toEqual([{ clipId: f.bagClipId, offsetMs: 42 }]);
  });
});

it('rejects the exclusive source end when choosing or aligning an impact (#2153 R3)', () => {
  const f = buildShot16Fixture();
  const clip = f.project.shots[0]!.audioClips.find(c => c.id === f.bagClipId)!;
  clip.endMs = clip.startMs + 120;
  expect(resolveClipSyncPoint({ ...clip, syncPointSourceMs: 120 })?.outOfTrimRange).toBe(true);
  expect(() => setAudioClipSyncPoint(f.project, f.shotId, clip.id, 120)).toThrow();
  expect(planAlignAudioClipSyncPointToCue(f.project, f.shotId, f.cueId, clip.id, { syncPointSourceMs: 120 }).ok).toBe(false);
  expect(planAlignAudioClipSyncPointToCue(f.project, f.shotId, f.cueId, clip.id, { syncPointSourceMs: 119 }).ok).toBe(true);
});

it('formal trims preserve the late frame or allow explicit re-picking before commit (#2153 R3)', () => {
  const f = buildShot16Fixture();
  const service = new AudioClipService();
  const target = { shotId: f.shotId, clipId: f.bagClipId };
  const project = planAlignAudioClipSyncPointToCue(f.project, f.shotId, f.cueId, f.bagClipId,
    { syncPointSourceMs: 120, cueOffsetMs: 42 }).project;
  const bag = (p: typeof project) => p.shots[0]!.audioClips.find(c => c.id === target.clipId)!;
  const start = bag(project).startMs;
  expect(bag(service.trimStart(project, { ...target, startMs: start + 50 }))).toMatchObject({
    offsetMs: 50, startMs: 805, syncPointSourceMs: 120 });
  expect(() => service.trimStart(project, { ...target, startMs: start + 150 })).toThrow(ImpactTrimConflict);
  expect(() => service.trimEnd(project, { ...target, endMs: start + 120 })).toThrow(ImpactTrimConflict);
  expect(bag(project)).toMatchObject({ startMs: 755, offsetMs: 0, syncPointSourceMs: 120 });
  expect(bag(service.trimImpact(project, { ...target, offsetMs: 150, durationMs: 450, replacementMs: 180 })))
    .toMatchObject({ offsetMs: 150, startMs: 845, syncPointSourceMs: 180 });
});
