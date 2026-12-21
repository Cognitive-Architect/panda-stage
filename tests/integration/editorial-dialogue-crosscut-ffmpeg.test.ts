import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { DialogueService, evaluateShotAtTime, ProjectSchema, ShotService } from '../../src/domain';
import { resolveCompositionDialogues } from '../../src/domain/composition-playback';
import { occurrenceId } from '../../src/domain/composition-audio-occurrences';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import type { EditorialOccurrence, EditorialSequence } from '../../src/domain/models/editorialSequence';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { editorialSubtitles, sequenceSubtitleCaptions } from '../../src/domain/services/EditorialPresentationService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { projectProductPreviewDialogue } from '../../src/renderer/shell/productPreviewModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { resolveExportScope } from '../../src/shared/export-types';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../src/shared/preview/dialogue-subtitle';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const pcmBytes = (ms: number) => ms * 48 * 4; // 48 kHz s16 stereo

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('keeps one exact native voice through J, L and three-shot cuts, including after save and picture-only recut', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'editorial-dialogue-crosscut-'));
  const projects = new ProjectService();
  try {
    const root = path.join(folder, 'crosscut.pandastage');
    const { project: native } = await projects.create(root, { name: '原声跨镜' });
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const assetId = randomUUID();
    const source = path.join(root, 'assets', 'voice.wav');
    const decode = async (input: string) => (await run(executable, ['-v', 'error', '-i', input, '-map', '0:a:0', '-ac', '2',
      '-ar', '48000', '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 1024 * 1024 })).stdout;
    // An asymmetric two-channel chirp catches restarts, duplicated mixes and accidental channel collapse.
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
      'aevalsrc=0.25*sin(2*PI*(180*t+90*t*t))|0.20*sin(2*PI*(420*t+120*t*t)):s=48000:d=1.2',
      '-c:a', 'pcm_s16le', source]);
    const originalPcm = await decode(source);
    const shotService = new ShotService();
    const speaker = shotService.setDuration(buildProject(), IDS.shot, 1000);
    const listener = randomUUID(), listenerVoice = randomUUID(), listenerExpression = randomUUID();
    const [originalShot] = speaker.shots;
    const withListeners = shotService.duplicate(shotService.duplicate(speaker, IDS.shot), IDS.shot);
    const project = ProjectSchema.parse({ ...withListeners, id: native.id, name: native.name,
      assets: [...speaker.assets, { kind: 'audio', id: assetId, name: '原录音', mimeType: 'audio/wav',
        relativePath: 'assets/voice.wav', durationMs: 1200 }],
      characters: [...speaker.characters.map(row => row.id === IDS.character ? { ...row, mouthOpenAssetId: IDS.assetChar2 } : row), { ...speaker.characters[0]!, id: listener, name: '听者',
        defaultVoiceProfileId: listenerVoice, defaultExpressionId: listenerExpression,
        expressions: [{ id: listenerExpression, name: '正常', assetId: IDS.assetChar }] }],
      voiceProfiles: [...speaker.voiceProfiles, { ...speaker.voiceProfiles[0]!, id: listenerVoice, characterId: listener }],
      shots: withListeners.shots.map(shot => shot.id === IDS.shot ? originalShot : { ...shot,
        layers: shot.layers.map(layer => layer.source.kind === 'character' ?
          { ...layer, source: { kind: 'character', characterId: listener, expressionId: listenerExpression } } : layer) }),
    });
    const word = '这句话不停，画面先切过去。';
    const dialogue = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [{
      text: word, speakerType: 'character', characterId: IDS.character, audioAssetId: assetId,
      startMs: 100, endMs: 1000, audioEndMs: 1000, offsetMs: 100,
    }] });
    const [sourceShot, firstListener, secondListener] = dialogue.project.shots;
    const clipId = dialogue.audioClipIds[0]!;
    const lineId = dialogue.dialogueIds[0]!;
    const identified = { layer: IDS.layerChar, shot: sourceShot!.id };

    let sessionId = randomUUID();
    const mutate = (action: { kind: 'save'; sequence: EditorialSequence } |
      { kind: 'occurrences'; sequenceId: string; occurrences: EditorialOccurrence[]; allowCrosscutVoiceTrim?: true }) => {
      const current = editorProjectStore.getSnapshot()!;
      const session = { sessionId, projectId: current.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const request = DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId,
        deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'editorial.sequence', session,
          action: { ...action, expectedRevision: current.revision } } });
      const result = executeDesktopAutomation(request, () => false);
      if (!result.ok) throw new Error(result.message);
    };
    const occurrence = (shotId: string, sourceOutMs: number, dialogueOffsetMs?: number): EditorialOccurrence =>
      ({ id: randomUUID(), shotId, sourceInMs: 0, sourceOutMs, ...(dialogueOffsetMs === undefined ? {} : { dialogueOffsetMs }) });
    const lead = occurrence(identified.shot, 1000, -480);
    const tail = occurrence(identified.shot, 1000, 450);
    const three = occurrence(identified.shot, 1000, 750);
    const versions = [
      { key: 'lead', source: lead, startMs: 620, cuts: [1000],
        sequence: { id: randomUUID(), name: '声音先入', occurrences: [occurrence(firstListener!.id, 1000), lead] } },
      { key: 'tail', source: tail, startMs: 550, cuts: [1000],
        sequence: { id: randomUUID(), name: '声音晚出', occurrences: [tail, occurrence(firstListener!.id, 1000)] } },
      { key: 'three', source: three, startMs: 850, cuts: [1000, 1500],
        sequence: { id: randomUUID(), name: '声音跨三镜', occurrences: [three, occurrence(firstListener!.id, 500), occurrence(secondListener!.id, 750)] } },
    ] satisfies { key: string; source: EditorialOccurrence; startMs: number; cuts: number[]; sequence: EditorialSequence }[];

    editorProjectStore.open(root, dialogue.project);
    for (const version of versions) mutate({ kind: 'save', sequence: version.sequence });
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    editorProjectStore.clear();
    sessionId = randomUUID();
    editorProjectStore.open(root, (await new ProjectService().openReadOnly(root)).project);

    const render = async ({ key, startMs, source: sourceOccurrence, sequence, cuts }: typeof versions[number], voiceMs = 900) => {
      const endMs = startMs + voiceMs;
      const view = editorialView(editorProjectStore.getSnapshot()!.project, sequence.id);
      const selection = resolveExportScope(view, { kind: 'sequence', sequenceId: sequence.id });
      const clips = selectExportAudioGroups(view, selection).flatMap(group => group.clips.map(clip => ({
        clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath: source,
        startMs: clip.startMs + group.startMs - selection.startMs, endMs: clip.endMs + group.startMs - selection.startMs,
        offsetMs: clip.offsetMs, volume: clip.volume,
      })));
      expect(clips).toEqual([{ clipId: occurrenceId(sourceOccurrence.id, [], clipId), assetId, role: 'dialogue',
        sourcePath: source, startMs, endMs, offsetMs: 100, volume: 1 }]);
      expect(editorialSubtitles(view, sequence.id)).toEqual([expect.objectContaining({
        id: occurrenceId(sourceOccurrence.id, [], lineId), text: word, startMs, endMs,
      })]);
      const captionsAt = (timeMs: number) => {
        const frame = mapProjectTime(view, timeMs), shot = frame.shot!;
        const dialogues = resolveCompositionDialogues(view, shot);
        return sequenceSubtitleCaptions(view, timeMs) ?? resolveActiveSubtitleCaptions(view.subtitleStyles,
          buildDialogueSubtitleCues(dialogues), frame.shotLocalTimeMs, { ...shot, dialogues }, view.characters);
      };
      expect(captionsAt(startMs - 1)).toEqual([]);
      expect(sequenceSubtitleCaptions(view, startMs)).toMatchObject([{ id: occurrenceId(sourceOccurrence.id, [], lineId), text: word }]);
      expect(sequenceSubtitleCaptions(view, endMs - 1)).toMatchObject([{ text: word }]);
      expect(captionsAt(endMs)).toEqual([]);
      const picture = (t: number) => {
        const frame = mapProjectTime(view, t);
        const preview = projectProductPreviewDialogue(view, frame.shot!,
          evaluateShotAtTime(frame.shot!, frame.shotLocalTimeMs, view), undefined, undefined, frame.occurrenceId);
        const exported = evaluateExportShotAtTime(view, frame.shot!, frame.shotLocalTimeMs,
          undefined, undefined, undefined, undefined, frame.occurrenceId);
        const open = (layers: typeof preview.layers) => layers.filter(layer => layer.mouthOverrideAssetId === IDS.assetChar2).map(layer => layer.id);
        expect(open(exported.layers)).toEqual(open(preview.layers));
        return { shot: frame.shot!.id, open: open(preview.layers) };
      };
      if (key !== 'lead') {
        expect(picture(startMs - 1).open).toEqual([]);
        expect(picture(startMs).open).toEqual([identified.layer]);
        expect(picture(200).open).toEqual([]);
      } else {
        expect(picture(startMs).shot).not.toBe(identified.shot);
        expect(picture(startMs).open).toEqual([]); // voice leads before the speaker appears
        expect(picture(1000).open).toEqual([identified.layer]); // attack phase started at 620ms, not on the cut
      }
      for (const time of cuts) {
        const before = picture(time - 1), after = picture(time);
        expect(before.shot).not.toBe(after.shot);
        for (const frame of [before, after].filter(row => row.shot !== identified.shot)) expect(frame.open).toEqual([]);
      }
      const wav = path.join(folder, key + '.wav');
      const output = path.join(folder, key + '.mp4');
      const video = path.join(folder, key + '-picture.mp4');
      const independent = path.join(folder, key + '-reference.mp4');
      const audioMixPlan = buildFormalExportAudioMixPlan(selection.durationMs, clips);
      await adapter.renderObservationSoundtrack(audioMixPlan, wav, new AbortController().signal);
      const pcm = await decode(wav);
      const expected = Buffer.alloc(pcmBytes(selection.durationMs));
      originalPcm.copy(expected, pcmBytes(startMs), pcmBytes(100), pcmBytes(100 + voiceMs));
      expect(pcm.equals(expected)).toBe(true); // also checks every sample on both sides of each cut and exact silence through the end
      await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'color=c=black:s=32x32:r=24:d=' + selection.durationMs / 1000, '-pix_fmt', 'yuv420p', video]);
      await adapter.muxAudioMix({ videoPath: video, outputPath: output, audioMixPlan });
      await adapter.muxAudioMix({ videoPath: video, outputPath: independent, audioMixPlan: buildFormalExportAudioMixPlan(selection.durationMs,
        [{ clipId: randomUUID(), assetId, role: 'dialogue', sourcePath: source, startMs, endMs, offsetMs: 100, volume: 1 }]) });
      const actualAac = await decode(output);
      expect(actualAac.equals(await decode(independent))).toBe(true);
      expect(actualAac.byteLength).toBeGreaterThanOrEqual(expected.byteLength);
      return actualAac;
    };
    for (const version of versions.slice(0, 2)) await render(version);
    const original = await render(versions[2]!);
    const prior = versions[2]!;
    const recut = { ...prior, key: 'recut', cuts: [1000, 1400], sequence: { ...prior.sequence, occurrences:
      prior.sequence.occurrences.map((row, index) => ({ ...row, sourceOutMs: index === 1 ? 400 : index === 2 ? 850 : row.sourceOutMs })) } };
    mutate({ kind: 'occurrences', sequenceId: recut.sequence.id, occurrences: recut.sequence.occurrences });
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    expect((await render(recut)).equals(original)).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(dialogue.project.shots);
    const retained = editorialView(editorProjectStore.getSnapshot()!.project, recut.sequence.id);
    const authored = ProjectSchema.parse({ ...retained, shots: retained.shots.map(shot => shot.id !== IDS.shot ? shot :
      { ...shot, timelineEvents: [...shot.timelineEvents, { id: randomUUID(), type: 'mouth-cue', layerId: IDS.layerChar,
        startMs: 200, endMs: 200, state: 'open' }] }) });
    const explicit = mapProjectTime(authored, 200);
    expect(evaluateExportShotAtTime(authored, explicit.shot!, explicit.shotLocalTimeMs,
      undefined, undefined, undefined, undefined, explicit.occurrenceId).layers.find(row => row.id === IDS.layerChar))
      .toMatchObject({ mouthOverrideAssetId: IDS.assetChar2 });
    expect(sequenceSubtitleCaptions(authored, 200)).toEqual([]); // manual mouth motion does not move the voice or caption

    // An ordinary picture-only tail trim would lose exactly 1 ms of
    // crosscut voice. Refuse before touching native or history unless an
    // editor expressly accepts that change. The accepted project must still
    // align subtitles and speech with the remaining PCM on reopen.
    const shortTail = { ...prior, key: 'short-tail', sequence: { ...prior.sequence, occurrences:
      prior.sequence.occurrences.map((row, index) => index === 2 ? { ...row, sourceOutMs: 249 } : row) } };
    const change = { kind: 'occurrences' as const, sequenceId: shortTail.sequence.id,
      occurrences: shortTail.sequence.occurrences };
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot().undoCount;
    expect(() => mutate(change)).toThrow(/1749–1750 ms/u);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history);
    mutate({ ...change, allowCrosscutVoiceTrim: true });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history + 1);
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    await render(shortTail, 899);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(dialogue.project.shots);

    // A dissolve shortens the work while retaining the same source Take.
    // Warn from the real mix, then restore the same clock on reopen.
    for (const targetIndex of [1, 2]) {
      const basic = { ...prior.sequence, id: randomUUID(), name: '叠化裁尾 ' + targetIndex,
        occurrences: prior.sequence.occurrences.map((row, index) => index === 2 ? { ...row, sourceOutMs: 250 } : row) };
      mutate({ kind: 'save', sequence: basic });
      const faded = { ...basic, occurrences: basic.occurrences.map((row, index) => index === targetIndex
        ? { ...row, transitionIn: { kind: 'dissolve' as const, durationMs: 100 } } : row) };
      const fade = { kind: 'occurrences' as const, sequenceId: faded.id, occurrences: faded.occurrences };
      const beforeFade = editorProjectStore.getSnapshot();
      const historyBeforeFade = editorProjectStore.history.getSnapshot().undoCount;
      expect(() => mutate(fade)).toThrow(/1650–1750 ms/u);
      expect(editorProjectStore.getSnapshot()).toBe(beforeFade);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBeforeFade);
      mutate({ ...fade, allowCrosscutVoiceTrim: true });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBeforeFade + 1);
      await projects.save(root, editorProjectStore.getSnapshot()!.project);
      editorProjectStore.clear();
      sessionId = randomUUID();
      editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
      await render({ ...prior, key: 'dissolve-' + targetIndex, sequence: faded,
        cuts: targetIndex === 1 ? [900, 1400] : [1000, 1400] }, 800);

      const view = editorialView(editorProjectStore.getSnapshot()!.project, faded.id);
      const fadeTime = targetIndex === 1 ? 900 : 1400;
      expect(mapProjectTime(view, fadeTime).transition).toBeDefined();
      expect(sequenceSubtitleCaptions(view, fadeTime, 'outgoing')).toMatchObject([{ text: word }]);
      expect(sequenceSubtitleCaptions(view, fadeTime) ?? []).toEqual([]);
      expect(sequenceSubtitleCaptions(view, fadeTime + 51)).toMatchObject([{ text: word }]);
      expect(sequenceSubtitleCaptions(view, fadeTime + 51, 'outgoing') ?? []).toEqual([]);
    }
  } finally {
    editorProjectStore.clear();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);
