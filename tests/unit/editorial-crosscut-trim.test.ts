import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { editorialTransitionWeights } from '../../src/domain/selectors/editorialTiming';
import { sequenceSubtitleCaptions } from '../../src/domain/services/EditorialPresentationService';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

function openSequence() {
  const base = new ShotService().create(buildProject(), { name: '听者', durationMs: 800 });
  const assetId = randomUUID(), sequenceId = randomUUID(), sessionId = randomUUID();
  const speaker = { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, dialogueOffsetMs: 750 };
  const listener = { id: randomUUID(), shotId: base.shots[1]!.id, sourceInMs: 0, sourceOutMs: 800 };
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
    assets: [...base.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/dialogue.wav',
      mimeType: 'audio/wav', durationMs: 1000 }],
    editorialSequences: [{ id: sequenceId, name: '随声改切', occurrences: [speaker, listener] }],
  });
  const recorded = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [
    { text: '第一句', speakerType: 'narrator', audioAssetId: assetId, startMs: 100, endMs: 500, offsetMs: 0, audioEndMs: 500, durationMode: 'auto' },
    { text: '第二句', speakerType: 'narrator', audioAssetId: assetId, startMs: 600, endMs: 1000, offsetMs: 400, audioEndMs: 1000, durationMode: 'auto' },
  ] });
  editor.open('crosscut.pandastage', recorded.project);
  const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
  const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'editorial.sequence', session, action: { expectedRevision: editor.getSnapshot()!.revision, ...action } },
  }), () => false);
  return { sequenceId, speaker, listener, run };
}

afterEach(() => editor.clear());

it('previews transition losses and requires explicit consent before applying the shorter mix', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const before = editor.getSnapshot()!;
  const planned = run({ kind: 'transition.plan', input: { sequenceId, outgoingId: speaker.id, incomingId: listener.id,
    transition: { kind: 'dissolve', durationMs: 150 }, trigger: { kind: 'sound', note: '切到听者' } } });
  if (!planned.ok) throw new Error(planned.message);
  const apply = { kind: 'transition.apply', choice: planned.data.choice };
  const loss = expect.stringContaining('1650–1750 ms');
  expect(run(apply)).toMatchObject({ ok: false, message: loss });
  expect(planned.data).toMatchObject({ crosscutVoiceTrim: { canAccept: true, message: loss } });
  expect(run({ ...apply, preview: true })).toMatchObject({ ok: true, data: { crosscutVoiceTrim: { message: loss } } });
  expect(editor.getSnapshot()).toBe(before);
  expect(editor.history.getSnapshot().undoCount).toBe(0);
  expect(run({ ...apply, allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorialMixClips(editor.getSnapshot()!.project)).toMatchObject([
    { startMs: 850, endMs: 1250 }, { startMs: 1350, endMs: 1650 },
  ]);
  expect(editor.history.getSnapshot().undoCount).toBe(1);
});

it('allows restoring the original voice clock but reports a second line lost during the same edit', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const before = editor.getSnapshot()!;
  const reset = { ...speaker, dialogueOffsetMs: 0 };
  const recut = (sourceOutMs: number) => run({ kind: 'occurrences', sequenceId, occurrences: [{ ...reset, sourceOutMs }, listener] });
  expect(recut(500)).toMatchObject({ ok: false, message: expect.stringContaining('第二句：裁掉原作品时间 1350–1750 ms') });
  expect(editor.getSnapshot()).toBe(before);
  expect(editor.history.getSnapshot().undoCount).toBe(0);
  expect(recut(1000)).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorialMixClips(editor.getSnapshot()!.project)).toMatchObject([
    { startMs: 100, endMs: 500 }, { startMs: 600, endMs: 1000 },
  ]);
});

it.each([[1000, '800–1000 ms'], [1200, '600–1000 ms']] as const)('reports a newly offset voice losing the second line at +%i ms', (dialogueOffsetMs, loss) => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const recut = (offset: number) => ({ kind: 'occurrences', sequenceId, occurrences: [{ ...speaker, dialogueOffsetMs: offset }, listener] });
  expect(run(recut(0))).toMatchObject({ ok: true });
  const before = editor.getSnapshot();
  expect(run(recut(dialogueOffsetMs))).toMatchObject({ ok: false, message: expect.stringContaining('第二句：裁掉原作品时间 ' + loss) });
  expect(editor.getSnapshot()).toBe(before);
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(run({ ...recut(dialogueOffsetMs), allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true, data: { changed: true } });
});

it('only reports lost audible samples when an earlier recut moves dialogue under a mute envelope', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const lead = { ...listener, id: randomUUID(), sourceOutMs: 600 };
  const sequence = { id: sequenceId, name: '引镜', occurrences: [lead, speaker, listener],
    audioMix: { buses: { dialogue: { gain: 1, keys: [{ timeMs: 1900, gain: 0 }, { timeMs: 1901, gain: 1 }] } } } };
  expect(run({ kind: 'save', sequence, allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  const before = editor.getSnapshot()!;
  expect(editorialMixClips(before.project)).toMatchObject([{ startMs: 1950, endMs: 2350 }]);
  const recut = (sourceOutMs: number) => ({ kind: 'occurrences', sequenceId, occurrences: [{ ...lead, sourceOutMs }, speaker, listener] });
  const lost = run(recut(100));
  expect(lost).toMatchObject({ ok: false, message: expect.stringContaining('1950–2350 ms') });
  if (!lost.ok) expect(lost.message).not.toContain('第一句');
  expect(run(recut(400))).toMatchObject({ ok: false, message: expect.stringContaining('1950–2100 ms') });
  expect(editor.getSnapshot()).toBe(before);
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(run({ ...recut(100), allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  expect(editorialMixClips(editor.getSnapshot()!.project)).toEqual([]);
  expect(editor.history.getSnapshot().undoCount).toBe(2);
});

it('keeps the crosscut line on the visible shot from frame 22 of a timing-preserving hard cut', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const transitionIn = { kind: 'cut', preserveTiming: true, durationMs: 100 };
  expect(run({ kind: 'occurrences', sequenceId, occurrences: [speaker, { ...listener, transitionIn }],
    allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  const view = editor.getSnapshot()!.project;
  const at = 916;
  const transition = mapProjectTime(view, at).transition!;
  expect(editorialTransitionWeights(transition.kind, transition.progress)).toMatchObject({ from: 0, to: 1 });
  expect(editorialMixClips(view)?.[0]).toMatchObject({ startMs: 850, endMs: 1250 });
  expect(sequenceSubtitleCaptions(view, at)).toMatchObject([{ text: '第一句' }]);
  expect(sequenceSubtitleCaptions(view, at, 'outgoing') ?? []).toEqual([]);
});

it.each(['wipe', 'flash', 'fade'])('draws the full crosscut subtitle once above a %s midpoint', kind => {
  const { sequenceId, speaker, listener, run } = openSequence();
  expect(run({ kind: 'occurrences', sequenceId, occurrences: [speaker, { ...listener, transitionIn: { kind, durationMs: 100 } }],
    allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  const view = editor.getSnapshot()!.project;
  expect(sequenceSubtitleCaptions(view, 950, 'overlay')).toMatchObject([{ text: '第一句' }]);
  expect(sequenceSubtitleCaptions(view, 950) ?? []).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 950, 'outgoing') ?? []).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 1000, 'overlay') ?? []).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 1000)).toMatchObject([{ text: '第一句' }]);
});

it('keeps a sequence-level cue visible when a dissolve starts with a transparent incoming picture', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  const transitionIn = { kind: 'dissolve', durationMs: 100 };
  const sequence = { id: sequenceId, name: '作品字幕', occurrences: [speaker, { ...listener, transitionIn }],
    subtitleCues: [{ id: randomUUID(), text: '整句', startMs: 850, endMs: 1250 }] };
  expect(run({ kind: 'save', sequence, allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  const view = editor.getSnapshot()!.project;
  expect(sequenceSubtitleCaptions(view, 900, 'overlay')).toMatchObject([{ text: '整句' }]);
  expect(sequenceSubtitleCaptions(view, 900)).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 900, 'outgoing')).toEqual([]);
});

it('stacks a reply with the shifted voice above a wipe and restores native captions when the voice ends', () => {
  const { sequenceId, speaker, listener, run } = openSequence();
  expect(run({ kind: 'occurrences', sequenceId, occurrences: [speaker, { ...listener, transitionIn: { kind: 'wipe', durationMs: 100 } }],
    allowCrosscutVoiceTrim: true })).toMatchObject({ ok: true });
  const current = editor.getSnapshot()!.project;
  const view = ProjectSchema.parse({ ...current, shots: current.shots.map(shot => shot.id !== listener.shotId ? shot : {
    ...shot, dialogues: [{ id: randomUUID(), speakerType: 'narrator', text: '接话', startMs: 0, endMs: 400, subtitleStyleId: IDS.subtitle }],
  }) });
  expect(sequenceSubtitleCaptions(view, 950, 'overlay')).toMatchObject([{ text: '接话' }, { text: '第一句' }]);
  expect(sequenceSubtitleCaptions(view, 950)).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 950, 'outgoing')).toEqual([]);
  expect(sequenceSubtitleCaptions(view, 1250)).toBeUndefined();
});
