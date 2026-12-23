import { sceneCameraCutFixture } from '../../helpers/sceneCameraCutFixture';
import { planSceneCuts } from '../../../src/domain/services/EditorialCameraCutService';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateExportShotAtTime } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { frameTimeMs as exportTime } from '../../../src/shared/export-types';
import { ProjectSchema, evaluateShotAtTime, DialogueService, upsertCharacterActionEvent, type Project } from '../../../src/domain';
import { hasSharedFollowAnchor } from '../../../src/domain/services/FootContactAlignment';
import { rehearseComicPerfCue } from '../../../src/domain/services/ComicPerfCueService';
import { applyEditorialTransitionChoice, commitEditorialTransitionChoice, discardEditorialTransitionReceipt, planEditorialTransitionChoice } from '../../../src/domain/services/EditorialTransitionChoiceService';
import { editorialView } from '../../../src/domain/selectors/editorialClock';
import { resolveEditorialAudioMix } from '../../../src/domain/selectors/editorialMix';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { ProjectService } from '../../../src/main/services/ProjectService';
import { buildProject, buildProjectWithAnimation, IDS } from './testProject';

const say = randomUUID(), end = randomUUID(), asset = randomUUID(), fx = randomUUID();

function projectWithPunchline() {
  const source = buildProject();
  return ProjectSchema.parse({ ...source, assets: [...source.assets, { id: asset, kind: 'audio', name: '敲桌', relativePath: 'assets/table.wav',
    mimeType: 'audio/wav', durationMs: 3000 }], shots: [{ ...source.shots[0]!,
    dialogues: [
      { id: say, text: '三千八', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle },
      { id: end, text: '请大家各付各的', startMs: 1500, endMs: 2000, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle },
    ],
    audioClips: [{ id: fx, assetId: asset, name: '敲桌', role: 'sfx', startMs: 500, endMs: 600, offsetMs: 0, volume: 1 }],
  }] });
}
const trigger = { dialogueId: say, token: '三千八', offsetFrames: 2, durationFrames: 4 };

describe('comic beats in the formal Shot', () => {
  it('shows single-frame visibility and expression cues on the same export frame', () => {
    const cue = { ...trigger, offsetFrames: 1, durationFrames: 1 };
    const hidden = rehearseComicPerfCue(projectWithPunchline(), IDS.shot, { cue,
      target: { kind: 'visibility', layerId: IDS.layerAsset, visible: false } });
    const project = rehearseComicPerfCue(hidden, IDS.shot, { cue,
      target: { kind: 'expression', layerId: IDS.layerChar, expressionId: IDS.expressionAngry } });
    const samples = [12, 13, 14].map(frame => evaluateExportShotAtTime(project, project.shots[0]!, exportTime(frame)).layers);
    expect(samples.map(layers => layers.find(row => row.id === IDS.layerAsset)?.visible)).toEqual([true, false, true]);
    expect(samples.map(layers => layers.find(row => row.id === IDS.layerChar)?.currentExpressionId))
      .toEqual([IDS.expressionNormal, IDS.expressionAngry, IDS.expressionNormal]);
    // Alternating clocks at the same millisecond must not poison either held pose.
    const visibleAt = (exporting: boolean) => (exporting
      ? evaluateExportShotAtTime(project, project.shots[0]!, 541)
      : evaluateShotAtTime(project.shots[0]!, 541, project)).layers.find(row => row.id === IDS.layerAsset)?.visible;
    expect([false, true, false, true].map(visibleAt)).toEqual([true, false, true, false]);
  });

  it('reverts the temporary expression on the authored frame without changing dialogue or source layer', () => {
    const project = projectWithPunchline();
    const next = rehearseComicPerfCue(project, IDS.shot, { cue: trigger,
      target: { kind: 'expression', layerId: IDS.layerChar, expressionId: IDS.expressionAngry } });
    const expressionAt = (at: number) => evaluateShotAtTime(next.shots[0]!, at, next).layers
      .find(row => row.id === IDS.layerChar)?.currentExpressionId;
    expect([expressionAt(582), expressionAt(583), expressionAt(749), expressionAt(750)])
      .toEqual([IDS.expressionNormal, IDS.expressionAngry, IDS.expressionAngry, IDS.expressionNormal]);
    expect(next.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
    expect(next.shots[0]!.layers).toEqual(project.shots[0]!.layers);
  });

  it('hides only the chosen gag and quiets only selected effects in a candidate; stale tokens fail closed', () => {
    const project = projectWithPunchline();
    const input = { cue: trigger, target: { kind: 'visibility' as const, layerId: IDS.layerAsset, visible: false }, muteEffects: [fx] };
    const next = rehearseComicPerfCue(project, IDS.shot, input);
    const visibleAt = (at: number) => evaluateShotAtTime(next.shots[0]!, at, next).layers.find(row => row.id === IDS.layerAsset)?.visible;
    expect([visibleAt(582), visibleAt(583), visibleAt(750)]).toEqual([true, false, true]);
    expect(next.shots[0]!.audioClips[0]!.muted).toBe(true);
    expect(project.shots[0]!.audioClips[0]!.muted).toBeUndefined();
    expect(() => rehearseComicPerfCue(project, IDS.shot, { ...input, cue: { ...trigger, token: '三千九' } })).toThrow(/触发字/u);
    expect(() => rehearseComicPerfCue(project, IDS.shot, { ...input, target: { ...input.target, layerId: IDS.layerBg } })).toThrow(/背景/u);
  });
});

it('requires one common reference frame and the same actor across all three projected takes', () => {
  const left = { frameIndex: 20 }, right = { frameIndex: 22 };
  const a = { characterId: IDS.character, alignedFrames: [left, { frameIndex: 21 }, right] };
  const b = { characterId: IDS.character, alignedFrames: [left, null, null] };
  const c = { characterId: IDS.character, alignedFrames: [null, null, right] };
  expect(hasSharedFollowAnchor([a, b, c])).toBe(false);
  const shifted = { ...c, alignedFrames: [right, null, null] };
  expect(hasSharedFollowAnchor([a, b, shifted])).toBe(true);
  expect(hasSharedFollowAnchor([a, b, { ...shifted, characterId: randomUUID() }])).toBe(false);
});

describe('one scoped cross-shot transition choice', () => {
  const sequenceId = randomUUID(), left = randomUUID(), right = randomUUID(), last = randomUUID(),
    cross = randomUUID(), separate = randomUUID();
  function fixture() {
    const project = projectWithPunchline();
    return ProjectSchema.parse({ ...project, editorialSequences: [{ id: sequenceId, name: '正片',
      occurrences: [left, right, last].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })),
      markers: [{ id: randomUUID(), occurrenceId: last, timeMs: 2200, label: '第三镜击掌' },
        { id: randomUUID(), timeMs: 2200, label: '绝对节拍' }],
      audioMix: { clips: [{ id: separate, assetId: asset, name: '后镜手修', bus: 'effects', startMs: 2200, endMs: 2300,
        gain: 1, offsetMs: 0 }] },
    }] });
  }
  const input = { sequenceId, outgoingId: left, incomingId: right, transition: { kind: 'dissolve' as const, durationMs: 160 },
    trigger: { kind: 'sound' as const, note: '敲桌声提前进入下一镜' },
    clip: { id: cross, assetId: asset, name: '跨镜敲桌', bus: 'effects' as const, startMs: 790, endMs: 1060, gain: 1, offsetMs: 0 },
  };

  it('survives save and reopen, reverses only the paired change, and restores it without touching source Shots', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'panda-muse-cut-'));
    try {
      const root = path.join(temp, 'stage.pandastage');
      const disk = new ProjectService();
      const initialized = await disk.create(root, { name: '舞台' });
      const project = { ...fixture(), id: initialized.project.id };
      const planned = planEditorialTransitionChoice(project, input);
      expect(planned.project.editorialSequences![0]!.markers?.map(row => row.timeMs)).toEqual([2040, 2200]);
      expect(planEditorialTransitionChoice(planned.project, input).project).toBe(planned.project);
      expect(planned.timing).toMatchObject({ startMs: 840, endMs: 1000, transitionMs: 160 });
      expect(resolveEditorialAudioMix(editorialView(planned.project, sequenceId))?.clips).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: cross, startMs: 790, endMs: 1060 }),
      ]));
      await disk.save(root, planned.project);
      const saved = (await disk.open(root)).project;
      const manual = ProjectSchema.parse({ ...saved, editorialSequences: saved.editorialSequences?.map(sequence => ({
        ...sequence, audioMix: { ...sequence.audioMix, clips: sequence.audioMix?.clips?.map(clip => clip.id === separate
          ? { ...clip, gain: 0.5 } : clip) },
      })) });
      const restoredChoice = JSON.parse(JSON.stringify(planned.choice));
      const reversed = applyEditorialTransitionChoice(manual, restoredChoice, true).project;
      expect(reversed.shots).toEqual(project.shots);
      expect(reversed.editorialSequences![0]!.markers).toEqual(project.editorialSequences![0]!.markers);
      expect(reversed.editorialSequences![0]!.audioMix?.clips).toEqual([expect.objectContaining({ id: separate, gain: 0.5 })]);
      expect(reversed.editorialSequences![0]!.occurrences[1]!.transitionIn).toBeUndefined();
      expect(applyEditorialTransitionChoice(reversed, restoredChoice, false).project.editorialSequences).toEqual(manual.editorialSequences);

      const sameClipEdited = ProjectSchema.parse({ ...manual, editorialSequences: manual.editorialSequences?.map(sequence => ({
        ...sequence, audioMix: { ...sequence.audioMix, clips: sequence.audioMix?.clips?.map(clip => clip.id === cross
          ? { ...clip, gain: 0.25 } : clip) },
      })) });
      expect(() => applyEditorialTransitionChoice(sameClipEdited, restoredChoice, true)).toThrow(/保留手修/u);
    } finally { await rm(temp, { recursive: true, force: true }); }
  });

  it('keeps a durable choice receipt through independent later edits, disk reopen, reverse and restore', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'panda-transition-receipts-'));
    try {
      const disk = new ProjectService(), root = path.join(temp, 'receipt.pandastage');
      const native = await disk.create(root, { name: '声画选择' });
      const source = { ...fixture(), id: native.project.id };
      const first = planEditorialTransitionChoice(source, input);
      const applied = commitEditorialTransitionChoice(source, first.choice, false).project;
      const later = planEditorialTransitionChoice(applied, { sequenceId, outgoingId: right, incomingId: last,
        transition: { kind: 'fade', durationMs: 80 }, trigger: { kind: 'shape', note: '后镜独立选择' } });
      const both = commitEditorialTransitionChoice(applied, later.choice, false).project;
      await disk.save(root, both);
      const saved = (await disk.open(root)).project;
      const receipts = saved.editorialSequences![0]!.transitionChoices!;
      expect(receipts.map(row => row.applied)).toEqual([true, true]);
      const reversed = commitEditorialTransitionChoice(saved, receipts[0]!.choice, true).project;
      expect(reversed.editorialSequences![0]!.transitionChoices?.map(row => row.applied)).toEqual([false, true]);
      expect(reversed.editorialSequences![0]!.occurrences[2]?.transitionIn).toEqual(later.choice.after.transition);
      expect(reversed.editorialSequences![0]!.audioMix?.clips?.map(row => row.id)).toEqual([separate]);
      expect(reversed.shots).toEqual(source.shots);
      await disk.save(root, reversed);
      const reopened = (await disk.open(root)).project;
      const restored = commitEditorialTransitionChoice(reopened, reopened.editorialSequences![0]!.transitionChoices![0]!.choice, false).project;
      expect(restored.editorialSequences).toEqual(saved.editorialSequences);
    } finally { await rm(temp, { recursive: true, force: true }); }
  });

  it('refuses earlier overlap reversal if it would detach a later adopted sound from its own cut', () => {
    const source = fixture();
    const first = planEditorialTransitionChoice(source, input);
    const applied = commitEditorialTransitionChoice(source, first.choice, false).project;
    const second = planEditorialTransitionChoice(applied, { sequenceId, outgoingId: right, incomingId: last,
      transition: { kind: 'fade', durationMs: 80 }, trigger: { kind: 'sound', note: '第二个跨镜声音' },
      clip: { ...input.clip, id: randomUUID(), startMs: 1740, endMs: 1880 } });
    const both = commitEditorialTransitionChoice(applied, second.choice, false).project;
    const before = JSON.stringify(both);
    expect(() => commitEditorialTransitionChoice(both, first.choice, true)).toThrow(/另一条已采用的跨镜声音/u);
    expect(JSON.stringify(both)).toBe(before);
    const laterReversed = commitEditorialTransitionChoice(both, second.choice, true).project;
    const bothReversed = commitEditorialTransitionChoice(laterReversed, first.choice, true).project;
    expect(bothReversed.shots).toEqual(source.shots);
    expect(bothReversed.editorialSequences![0]!.audioMix?.clips).toEqual(source.editorialSequences![0]!.audioMix?.clips);
    expect(bothReversed.editorialSequences![0]!.transitionChoices?.map(row => row.applied)).toEqual([false, false]);
  });

  it('reclaims a full choice archive by discarding the exact reversed receipt, without changing any native cut or mix', () => {
    const source = fixture(), plan = planEditorialTransitionChoice(source, input);
    const full = ProjectSchema.parse({ ...source, editorialSequences: source.editorialSequences!.map(sequence => ({
      ...sequence, transitionChoices: Array.from({ length: 64 }, (_, i) => ({ applied: false,
        choice: { ...plan.choice, trigger: { ...plan.choice.trigger, note: '旧试剪 ' + i } } })),
    })) });
    expect(() => commitEditorialTransitionChoice(full, plan.choice, false)).toThrow(/留档已满/u);
    const old = full.editorialSequences![0]!.transitionChoices![0]!;
    expect(() => discardEditorialTransitionReceipt(full, { ...old, applied: true })).toThrow(/已经变化/u);
    const reclaimed = discardEditorialTransitionReceipt(full, old);
    expect(reclaimed.editorialSequences![0]!.occurrences).toEqual(full.editorialSequences![0]!.occurrences);
    expect(reclaimed.editorialSequences![0]!.audioMix).toEqual(full.editorialSequences![0]!.audioMix);
    expect(reclaimed.editorialSequences![0]!.transitionChoices).toHaveLength(63);
    expect(commitEditorialTransitionChoice(reclaimed, plan.choice, false).project.editorialSequences![0]!.transitionChoices).toHaveLength(64);
  });

  it('does not copy source choice receipts into real camera comparison sequences', () => {
    const { base, input: cameraInput, previousId, targetId } = sceneCameraCutFixture();
    const candidate = planEditorialTransitionChoice(base, { sequenceId: cameraInput.sourceSequenceId,
      outgoingId: previousId, incomingId: targetId, transition: { kind: 'dissolve', durationMs: 100 },
      trigger: { kind: 'sound', note: '原序列独立留档' },
      clip: { ...input.clip, assetId: base.assets.find(row => row.kind === 'audio')!.id, startMs: 1050, endMs: 1250 } });
    const source = commitEditorialTransitionChoice(base, candidate.choice, false).project;
    const forks = planSceneCuts(source, cameraInput);
    const originals = forks.project.editorialSequences!.find(row => row.id === cameraInput.sourceSequenceId)!;
    expect(originals.transitionChoices).toEqual([{ choice: candidate.choice, applied: true }]);
    for (const id of forks.sequenceIds) {
      const fork = forks.project.editorialSequences!.find(row => row.id === id)!;
      expect(fork.transitionChoices).toBeUndefined();
      expect(fork.audioMix).toEqual(originals.audioMix);
      const local = planEditorialTransitionChoice(forks.project, { sequenceId: id, outgoingId: previousId, incomingId: targetId,
        transition: { kind: 'dissolve', durationMs: 100 }, trigger: { kind: 'sound', note: '局部重新选择' },
        clip: { ...candidate.choice.after.clip!, gain: .5 } });
      const adopted = commitEditorialTransitionChoice(forks.project, local.choice, false).project;
      const discard = discardEditorialTransitionReceipt(adopted, { choice: local.choice, applied: true });
      expect(discard.editorialSequences!.find(row => row.id === id)!.transitionChoices).toEqual([]);
      expect(discard.editorialSequences!.find(row => row.id === cameraInput.sourceSequenceId)).toEqual(originals);
    }
  });

  it('refuses to own an existing unrelated mixer clip if the old state cannot be restored', () => {
    const project = fixture();
    expect(() => planEditorialTransitionChoice(project, { ...input, clip: { ...input.clip, id: separate } }))
      .toThrow(/跨镜声音/u);
    expect(project.editorialSequences![0]!.audioMix?.clips?.[0]?.startMs).toBe(2200);
  });

  it('plans and previews through the desktop wire without writing until explicitly applied', () => {
    const project = fixture();
    editorProjectStore.open('muse-transition.pandastage', project);
    try {
      const sessionId = randomUUID();
      const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const run = (action: object, expectedRevision = editorProjectStore.getSnapshot()!.revision) => executeDesktopAutomation(
        DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
          command: { name: 'editorial.sequence', session, action: { expectedRevision, ...action } } }),
        (draft, _shot, mode, geometry) => mode === 'project' && draft.activeEditorialSequenceId === sequenceId && geometry?.startTimeMs === 240);
      const before = editorProjectStore.getSnapshot()!.revision;
      const planned = run({ kind: 'transition.plan', input, play: true });
      expect(planned).toMatchObject({ ok: true, data: { previewed: true, timing: { transitionMs: 160 } } });
      if (!planned.ok) throw new Error(planned.message);
      expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
      expect(run({ kind: 'transition.apply', choice: planned.data.choice, preview: true })).toMatchObject({ ok: true });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(before);
      expect(run({ kind: 'transition.apply', choice: planned.data.choice })).toMatchObject({ ok: true });
      const applied = editorProjectStore.getSnapshot()!;
      expect(applied.project.editorialSequences![0]!.transitionChoices).toEqual([{ choice: planned.data.choice, applied: true }]);
      const repeat = run({ kind: 'transition.plan', input });
      if (!repeat.ok) throw new Error(repeat.message);
      expect(run({ kind: 'transition.apply', choice: repeat.data.choice })).toMatchObject({ ok: true });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(applied.revision);
      expect(run({ kind: 'transition.apply', choice: planned.data.choice, reverse: true }, before)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(run({ kind: 'transition.discard', receipt: applied.project.editorialSequences![0]!.transitionChoices![0], confirm: true }))
        .toMatchObject({ ok: true, data: { status: 'receipt-discarded' } });
      expect(editorProjectStore.getSnapshot()!.project.editorialSequences![0]!.occurrences).toEqual(applied.project.editorialSequences![0]!.occurrences);
      expect(editorProjectStore.getSnapshot()!.project.editorialSequences![0]!.transitionChoices).toEqual([]);
    } finally { editorProjectStore.clear(); }
  });
});

it('does not adopt a rehearsal if the authored trigger changed after audition', () => {
  const project = projectWithPunchline();
  editorProjectStore.open('live-cue.pandastage', project);
  try {
    const sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'rehearsal', session, action },
    }), () => true);
    const original = editorProjectStore.getSnapshot()!.revision;
    const started = run({ kind: 'start', expectedRevision: original, goal: '试演价格揭晓', shotIds: [IDS.shot],
      variants: [{ label: '短暂出窍', operations: [{ name: 'shot.comic-cue', shotId: IDS.shot,
        input: { cue: trigger, target: { kind: 'visibility', layerId: IDS.layerAsset, visible: false } } }] }] });
    expect(started).toMatchObject({ ok: true, data: { candidates: [{ label: 'A · 原版' }, { label: '短暂出窍' }] } });
    if (!started.ok) throw new Error(started.message);
    const setId = started.data.setId;
    const candidateId = (started.data.candidates as { id: string }[])[1]!.id;
    expect(run({ kind: 'confirm', setId, candidateId, expectedRevision: original, directorNote: '留分项回执' }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    editorProjectStore.editProject(current => ProjectSchema.parse({ ...current, shots: current.shots.map(shot => ({
      ...shot, dialogues: shot.dialogues.map(line => line.id === say ? { ...line, text: '三千九' } : line),
    })) }), '改对白');
    expect(run({ kind: 'confirm', setId, candidateId, expectedRevision: editorProjectStore.getSnapshot()!.revision }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual([]);
  } finally { editorProjectStore.clear(); }
});

it('makes original, omitted reaction and silence versions through the formal rehearsal, with one explicit adoption and Undo', () => {
  const original = projectWithPunchline();
  const animation = buildProjectWithAnimation();
  const actionId = randomUUID();
  let project = ProjectSchema.parse({ ...original, assets: original.assets.map(row => row.id === IDS.assetChar
    ? animation.assets.find(asset => asset.id === row.id)! : row),
    animations: animation.animations, characters: original.characters.map(row => row.id !== IDS.character ? row : {
      ...row, actions: [{ id: actionId, name: '反应一拍', animationId: IDS.animation,
        placement: { offsetX: 0, offsetY: 0, scale: 1 } }],
    }) });
  project = upsertCharacterActionEvent(project, IDS.shot, IDS.layerChar, { actionId, startMs: 750, endMs: 1000 });
  const reactionId = project.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!.id;
  const voice = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [{
    text: '心声', speakerType: 'character', characterId: IDS.character, audioAssetId: asset,
    startMs: 1100, endMs: 1250, audioEndMs: 1250, presentation: { autoSpeechDisabled: true },
  }] });
  project = voice.project;
  const inner = voice.dialogueIds[0]!, innerClip = voice.audioClipIds[0]!;
  const ordinary = new DialogueService().update(project, { shotId: IDS.shot, dialogueId: inner, autoSpeechDisabled: false });
  expect(() => rehearseComicPerfCue(ordinary, IDS.shot, { linePresentation: { dialogueId: inner, muteInnerVoice: true } })).toThrow('心声或旁白');
  editorProjectStore.open('comic-three.pandastage', project);
  try {
    const sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const seen: Project[] = [];
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'rehearsal', session, action },
    }), (model) => { seen.push(model); return true; });
    const before = editorProjectStore.getSnapshot()!;
    const started = run({ kind: 'start', expectedRevision: before.revision, goal: '同一包袱', shotIds: [IDS.shot],
      variants: [{ label: 'B · 少一拍', operations: [{ name: 'shot.comic-cue', shotId: IDS.shot,
        input: { omitReactionEventId: reactionId, cue: trigger, target: { kind: 'visibility', layerId: IDS.layerAsset, visible: false } } }] },
      { label: 'C · 静默', operations: [{ name: 'shot.comic-cue', shotId: IDS.shot, input: { muteEffects: [fx],
        linePresentation: { dialogueId: inner, muteInnerVoice: true, subtitleHidden: true } } }] },
      { label: 'D · 仅采纳少一拍反应（其他内容不变）', operations: [{ name: 'shot.comic-cue', shotId: IDS.shot,
        input: { omitReactionEventId: reactionId } }] }] });
    if (!started.ok) throw Error(started.message);
    expect(started).toMatchObject({ ok: true, data: { candidates: [{ label: 'A · 原版' }, { label: 'B · 少一拍' }, { label: 'C · 静默' }, { label: 'D · 仅采纳少一拍反应（其他内容不变）' }] } });
    const setId = started.data.setId;
    const candidates = started.data.candidates as { id: string; version: number }[];
    for (const candidate of candidates) {
      expect(run({ kind: 'preview', setId, candidateId: candidate.id, shotId: IDS.shot,
        currentCandidate: { revision: before.revision, version: candidate.version } })).toMatchObject({ ok: true });
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(seen[0]!.shots).toEqual(before.project.shots);
    expect(seen.every(row => row.shots[0]!.durationMs === project.shots[0]!.durationMs)).toBe(true);
    const less = seen[1]!.shots[0]!, quiet = seen[2]!.shots[0]!, reactionOnly = seen[3]!.shots[0]!;
    expect(less.timelineEvents.some(row => row.id === reactionId)).toBe(false);
    expect(less.audioClips).toEqual(before.project.shots[0]!.audioClips);
    expect(quiet.timelineEvents).toEqual(before.project.shots[0]!.timelineEvents);
    expect(quiet.audioClips.find(row => row.id === fx)?.muted).toBe(true);
    expect(quiet.audioClips.find(row => row.id === innerClip)?.muted).toBe(true);
    expect(quiet.dialogues.find(row => row.id === inner)).toMatchObject({ subtitleHidden: true, autoSpeechDisabled: true });
    expect(quiet.dialogues.filter(row => row.id !== inner)).toEqual(before.project.shots[0]!.dialogues.filter(row => row.id !== inner));
    const expected = { ...before.project.shots[0]!, timelineEvents: before.project.shots[0]!.timelineEvents.filter(row => row.id !== reactionId) };
    expect(less.timelineEvents.filter(row => row.type === 'visibility')).toHaveLength(2);
    expect(reactionOnly).toEqual(expected);
    expect(run({ kind: 'confirm', setId, candidateId: candidates[3]!.id, expectedRevision: before.revision })).toMatchObject({ ok: true, data: { changed: true } });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(expected);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally { editorProjectStore.clear(); }
});
