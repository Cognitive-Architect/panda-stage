import { arrangeRetakes, manualClosedMouthWindows } from '../../domain/services/RetakeBatchService';
import type { Project } from '../../domain/models/project';
import { recordingPermission } from '../../domain/models/eventSound';
import { isAutomaticSpeechDisabled } from '../../domain/models/speechPerformance';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { layerRootMotionClip } from '../../domain/layer-animation';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { resolveDialogueVoiceParts } from '../../domain/selectors/dialogue-voice';
import { AudioClipService } from '../../domain/services/AudioClipService';
import { upsertCharacterActionEvent } from '../../domain/services/CharacterActionEventService';
import { estimateUnvoicedDialogueDurationMs } from '../../domain/services/AutoSubtitleAudioService';
import { prepareRecordingSteps } from '../features/dialogue/recordingSpeechSteps';
import { occurrenceTakeSource } from '../../domain/services/EditorialOccurrenceTake';
import { DialogueService, type RecordingSteps } from '../../domain/services/DialogueService';
import { LayerMotionService } from '../../domain/services/LayerMotionService';
import { prepareShotCamera, setShotCameraKey } from '../../domain/shot-camera';
import { frameIndexForTimeMs, resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Compile = Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.compile' }>;
type LegacyCompile = Compile & { shotId: string; sheet: Extract<Compile['sheet'], { version: 1 }> };

type Retake = Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.retake' }>;
// Only the last successful, equal-length rehearsal can survive an unrelated edit.
let rehearsal: { revision: number; inputs: string } | undefined;
function rehearsalInputs(project: Project, command: Retake): string {
  const ids = new Set(command.lines.map(l => l.shotId));
  const recordings = new Set(command.lines.flatMap(l => [l.expectedAssetId, l.assetId]));
  const shots = project.shots.filter(s => ids.has(s.id));
  const actors = new Set(shots.flatMap(s => s.dialogues.map(d => d.characterId)));
  return JSON.stringify([
    command.session, command.lines, project.fps, project.shots.map(s => [s.id, s.durationMs]), shots,
    project.assets.filter(a => recordings.has(a.id)),
    project.partSourceEvidence?.filter(e => recordings.has(e.assetId)),
    project.shotFinals?.filter(s => ids.has(s.shotId)), project.editorialSequences, project.shotTakes?.filter(s => ids.has(s.shotId)),
    project.characters.filter(c => actors.has(c.id)),
  ]);
}

/** Read one recording at a time through the same verified bridge used by voice auditions.
 * Decoder padding on MP3 files is not spoken time. Do not accept durations from the wire. */
export async function prepareEpisodeAudio(request: DesktopAutomationRendererRequest, command: Compile |
  Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.retake' | 'dialogue.edit' | 'dialogue.schedule.plan' | 'dialogue.schedule.apply' }>,
  canCommit: () => boolean, run: (lengths: ReadonlyMap<string, number>, steps: ReadonlyMap<string, RecordingSteps>, validatedRevision?: number) => DesktopAutomationResult): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const revisionMatches = snapshot && (snapshot.revision === command.expectedRevision ||
    (command.name === 'episode.retake' && command.mode === 'apply' && !command.selectedDialogueIds &&
      rehearsal?.revision === command.expectedRevision && rehearsal.inputs === rehearsalInputs(snapshot.project, command)));
  const live = () => canCommit() && Date.now() < request.deadlineMs && editorProjectStore.getSnapshot() === snapshot &&
    snapshot?.project.id === command.session.projectId && revisionMatches &&
    command.session.instanceId === editorProjectStore.getProjectInstanceId() && command.session.sessionId === request.sessionId;
  const changed = (): DesktopAutomationResult => Date.now() >= request.deadlineMs
    ? { ok: false, code: 'TIMEOUT', message: '制作单已超时，未写入镜头。' }
    : { ok: false, code: 'REVISION_CONFLICT', message: '制作单或编辑状态已改变，请重新预览。' };
  if (!snapshot || !live()) return changed();
  const lengths = new Map<string, number>();
  const assets = window.pandaStage.assets;
  const steps = new Map<string, RecordingSteps>();
  const energy = new Map<string, { timeMs: number; level: number }[]>();
  const inspecting = command.name === 'episode.retake' && command.mode === 'plan' && (command.lines.length > 1 || command.inspectBatch || command.auditionDialogueId);
  const retakes = command.name === 'episode.retake'
    ? command.lines.filter(row => !command.selectedDialogueIds || command.selectedDialogueIds.includes(row.dialogueId)) : [];
  if (command.name !== 'episode.compile' && command.name !== 'episode.retake') {
    const lines = command.name === 'dialogue.edit' ? (command.edit.kind === 'voice.bind'
        ? [{ shotId: command.shotId, dialogueId: command.dialogueId, assetId: command.edit.source.assetId, target: undefined }] : [])
      : command.rows.flatMap(row => row.existingDialogueId && row.manualAudioAssetId
        ? [{ shotId: command.shotId, dialogueId: row.existingDialogueId, assetId: row.manualAudioAssetId, target: undefined }] : []);
    for (const { shotId, dialogueId, assetId } of lines) {
      try {
        if (steps.has(assetId)) continue;
        const shot = snapshot.project.shots.find(s => s.id === shotId);
        if ('recordingFit' in command && shot?.dialogues.some(d => d.id === dialogueId && d.audioClipId)) continue;
        const analysis = prepareRecordingSteps(snapshot, shot, dialogueId, assetId, assets);
        if (!analysis) continue;
        steps.set(assetId, await analysis);
      } catch (error) {
        // Gap fitting reports unusable rows individually and applies the selection atomically.
        if (command.name !== 'dialogue.schedule.plan' && command.name !== 'dialogue.schedule.apply')
          return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '新录音分析失败。' };
      }
      if (!live()) return changed();
    }
    return live() ? run(lengths, steps) : changed();
  }
  const sources = command.name === 'episode.retake' ? retakes : command.sheet.version === 1
    ? [...command.sheet.lines, ...(command.sheet.sounds ?? [])] : undefined;
  if (!sources) return { ok: false, code: 'INVALID_REQUEST', message: '整集计划不读取或解码录音。' };
  const batched = new Set<string>();
  if (command.name === 'episode.retake' && assets.prepareRetakeAudio) {
    const recordings = retakes.flatMap(({ assetId }) => {
      const asset = snapshot.project.assets.find(a => a.id === assetId);
      if (batched.has(assetId) || asset?.kind !== 'audio' || !asset.sha256 || !asset.durationMs ||
          asset.durationMs > 120_000 || recordingPermission(snapshot.project, asset) === 'restricted') return [];
      batched.add(assetId);
      return [{ assetId, sha256: asset.sha256 }];
    });
    if (recordings.length) {
      const results = await assets.prepareRetakeAudio({ projectRoot: snapshot.projectRoot, recordings }).catch(() => null);
      if (!live()) return changed();
      if (results === null) batched.clear(); // Older installations can use the preview decoder.
      for (const item of results ?? []) {
        lengths.set(item.assetId, item.durationMs);
        energy.set(item.assetId, item.levels);
      }
    }
  }
  for (const { assetId } of sources) {
    if (!assetId || lengths.has(assetId)) continue;
    const asset = snapshot.project.assets.find(a => a.id === assetId);
    const unavailable = (): DesktopAutomationResult => ({ ok: false, code: 'INVALID_REQUEST',
      message: '无法使用录音 ' + assetId + '，请检查素材文件、许可和时长。' });
    if (batched.has(assetId) || asset?.kind !== 'audio' || !asset.durationMs || recordingPermission(snapshot.project, asset) === 'restricted') { if (inspecting) continue; return unavailable(); }
    if (!asset.sha256) {
      if (inspecting) continue;
      return { ok: false, code: 'INVALID_REQUEST', message: '录音 ' + assetId + ' 缺少文件版本，请刷新素材后重试。' };
    }
    try {
      const query = { projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 };
      const info = await assets.getAudioInfo(query);
      if (!live()) return changed();
      if (!info.ok) { if (inspecting) continue; return unavailable(); }
      const audio = await assets.readAudio({ ...query, expectedByteLength: info.byteLength });
      if (!live()) return changed();
      if (!audio.ok || audio.bytes.byteLength !== info.byteLength) { if (inspecting) continue; return unavailable(); }
      const decoded = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(Uint8Array.from(audio.bytes).buffer);
      if (!live()) return changed();
      const ms = Math.ceil(decoded.length * 1000 / decoded.sampleRate);
      if (!ms || ms > asset.durationMs + 1) { if (inspecting) continue; return unavailable(); }
      lengths.set(assetId, Math.min(ms, asset.durationMs));
    } catch { if (!live()) return changed(); if (!inspecting) return unavailable(); }
  }
  const timing = command.name === 'episode.retake' ? arrangeRetakes(snapshot.project, retakes, lengths, command.lines) : undefined;
  // Decode once per recording. Mouth mode and authored closures belong to each dialogue.
  for (const { shotId, dialogueId, assetId, target } of retakes) {
    const duration = lengths.get(assetId);
    if (!duration) continue;
    try {
      const shot = target?.kind === 'occurrence' ? occurrenceTakeSource(snapshot.project, shotId, target).span.shot
        : snapshot.project.shots.find(s => s.id === shotId);
      const line = shot?.dialogues.find(d => d.id === dialogueId);
      const clip = shot?.audioClips.find(c => c.id === line?.audioClipId);
      if (!shot || !line || !clip || clip.assetId === assetId) continue;
      const placement = timing?.get(dialogueId);
      const manual = manualClosedMouthWindows(snapshot.project, shot, line, placement?.startMs ?? clip.startMs,
        placement?.endMs ?? clip.startMs + duration);
      const analysis = prepareRecordingSteps(snapshot, shot, dialogueId, assetId, assets, undefined, energy.get(assetId));
      if (analysis) steps.set(dialogueId, await analysis);
      if (!live()) return changed();
      if (manual.length && steps.get(dialogueId)?.mode !== 'energy') {
        const stress = await prepareRecordingSteps(snapshot, shot, dialogueId, assetId, assets, 'energy', energy.get(assetId));
        if (stress?.mode === 'energy') steps.set('stress:' + dialogueId, stress);
      }
    } catch (error) {
      if (!inspecting) return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '新录音分析失败。' };
    }
    if (!live()) return changed();
  }
  if (!live()) return changed();
  const result = run(lengths, steps, snapshot.revision);
  if (command.name === 'episode.retake' && result.ok) {
    const equalLength = command.mode === 'plan' && !command.selectedDialogueIds && result.data.status === 'planned' &&
      result.data.durationDeltaMs === 0 && command.lines.every(row => {
        const shot = snapshot.project.shots.find(s => s.id === row.shotId);
        const line = shot?.dialogues.find(d => d.id === row.dialogueId);
        const clip = shot?.audioClips.find(c => c.id === line?.audioClipId);
        return row.target?.kind !== 'occurrence' && clip && clip.endMs - clip.startMs === lengths.get(row.assetId);
      });
    rehearsal = equalLength
      ? { revision: snapshot.revision, inputs: rehearsalInputs(snapshot.project, command) } : undefined;
  }
  return result;
}

/** One prepared shot. Both planning and applying use the same immutable candidate.
 * Visual starts use the shot grid. Never shorten audio to the next picture cut. */
export function compileEpisodeScene(project: Project, { shotId, sheet, mode }: LegacyCompile, checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>) {
  const shot = project.shots.find(s => s.id === shotId);
  if (!shot) throw Error('找不到制作单指定的镜头。');
  assertShotEditable(project, shotId);
  const title = '镜头“' + shot.name + '”';
  if (sheet.backgroundLayerId && shot.backgroundLayerId !== sheet.backgroundLayerId) {
    throw Error(title + '背景已改变，请重新选择背景层。');
  }
  const snap = (ms: number) => {
    if (ms >= shot.durationMs) throw Error(title + '时间超出镜头，请延长镜头或前移。');
    return resolveTimelineFrameTime(ms, shot.durationMs, project.fps);
  };
  const audioLength = (id: string) => {
    checkAsset(id);
    const asset = project.assets.find(row => row.id === id);
    if (asset?.kind !== 'audio' || !asset.durationMs || recordingPermission(project, asset) === 'restricted') {
      throw Error(title + '录音 ' + id + ' 不可用，请检查使用许可和时长。');
    }
    return decoded?.get(id) ?? asset.durationMs;
  };
  let next = project;
  const current = () => next.shots.find(s => s.id === shotId)!;
  const lines = sheet.lines.map(({ layerId, characterId, assetId, startMs: requested, text, mode: delivery, action, schedule }, index) => {
    const label = title + '第 ' + (index + 1) + ' 句';
    const layer = resolveDialogueSpeakerLayer(shot, { characterId, speakerLayerId: layerId });
    if (!layer || layer.locked) throw Error(label + '的出场与演员不符或已锁定，请核对出场。');
    const startMs = schedule ? snap(requested) : requested;
    const offsetMs = schedule?.sourceStartMs ?? 0;
    let durationMs: number;
    if (assetId) {
      const length = audioLength(assetId);
      // New first-pass scheduling requires verified playable bytes, not header estimates.
      if (schedule && !decoded?.has(assetId)) throw Error(label + '录音 ' + assetId + ' 尚未核对可播放时长。');
      const sourceEnd = schedule?.sourceEndMs ?? length;
      if (sourceEnd > length || sourceEnd <= offsetMs) throw Error(label + '录音 ' + assetId + ' 的裁切超出可播放时长。');
      durationMs = sourceEnd - offsetMs;
    } else {
      durationMs = schedule?.durationMs ?? estimateUnvoicedDialogueDurationMs(text);
    }
    const endMs = startMs + durationMs;
    if (endMs > shot.durationMs) throw Error(label + '对白超出镜头，请将镜头延长至至少 ' + endMs + ' ms。');
    const thought = delivery === 'thought';
    const speechDisabled = thought || schedule?.autoSpeech === false;
    const subtitleHidden = schedule?.subtitle === false;
    const durationMode = !assetId && schedule?.durationMs !== undefined ? 'manual' : 'auto';
    const intersects = (range: { startMs: number; endMs: number }) => range.startMs < endMs && startMs < range.endMs;
    const overlaps = current().dialogues.filter(d =>
      (d.speakerLayerId === undefined ? d.characterId === characterId : d.speakerLayerId === layerId) &&
      (intersects(d) || resolveDialogueVoiceParts(current(), d, id => project.assets.find(a => a.id === id)).some(intersects)));
    let line = overlaps[0];
    if (line) {
      const clip = current().audioClips.find(c => c.id === line?.audioClipId);
      if (overlaps.length !== 1 || line.text !== text || line.characterId !== characterId || line.voiceSplice ||
          line.startMs !== startMs || line.endMs !== endMs || !!line.autoSpeechDisabled !== speechDisabled ||
          (schedule && (!!line.subtitleHidden !== subtitleHidden || line.audioDurationMode !== durationMode ||
            line.speakerLayerId !== layerId || (line.voiceContext === 'thought') !== thought)) ||
          (assetId ? clip?.assetId !== assetId || clip.startMs !== startMs || clip.endMs !== endMs ||
            clip.offsetMs !== offsetMs || clip.muted || !clip.volume : line.audioClipId !== undefined || !!line.preparedAudio)) {
        throw Error(label + '与已有对白冲突，请检查演法、录音和时间。');
      }
      // Pin an old implicit speaker before a second appearance can make it ambiguous.
      if (line.speakerLayerId === undefined) {
        next = new DialogueService().update(next, { shotId, dialogueId: line.id, speakerLayerId: layerId });
      }
    } else {
      const service = new DialogueService();
      const result = service.createManyTimed(next, { shotId, lines: [{
        characterId, speakerLayerId: layerId, text, audioAssetId: assetId, startMs, endMs, offsetMs, durationMode,
        voiceContext: thought ? 'thought' : 'speech', presentation: { autoSpeechDisabled: speechDisabled },
      }] });
      next = subtitleHidden ? service.update(result.project, { shotId, dialogueId: result.dialogueIds[0]!, subtitleHidden: true }) : result.project;
      line = current().dialogues.find(d => d.id === result.dialogueIds[0])!;
    }
    let actionEventId: string | undefined;
    let actionRange;
    if (action) {
      const from = snap(action.startMs);
      const to = action.endMs === shot.durationMs ? action.endMs : snap(action.endMs);
      actionRange = { actionId: action.actionId, startMs: from, endMs: to };
      const findAction = () => current().timelineEvents.find(e => e.type === 'character-action' &&
        e.layerId === layerId && e.startMs === from && e.endMs === to && e.actionId === action.actionId);
      if (!findAction()) {
        if (current().timelineEvents.some(e => e.type === 'character-action' && e.layerId === layerId &&
            e.actionId === action.actionId && e.startMs < to && e.endMs > from)) throw Error(label + '与已有动作重叠，请保留手调或错开时间。');
        next = upsertCharacterActionEvent(next, shotId, layerId, actionRange);
      }
      actionEventId = findAction()?.id;
    }
    return { layerId, characterId, assetId, mode: delivery, startMs, endMs, action: actionRange, voiceProfileId: line.voiceProfileId,
      ...(schedule && { offsetMs, durationMode, subtitle: !subtitleHidden,
        autoSpeechRequested: schedule.autoSpeech !== false, autoSpeech: !isAutomaticSpeechDisabled(line),
        durationBasis: assetId ? 'decoded' : schedule.durationMs !== undefined ? 'manual' : 'estimated' }),
      ...(mode === 'apply' && { dialogueId: line.id, audioClipId: line.audioClipId, actionEventId }) };
  });
  const sounds = (sheet.sounds ?? []).map(({ assetId, startMs: requested, volume = 1 }) => {
    const startMs = requested;
    const endMs = startMs + audioLength(assetId);
    if (endMs > shot.durationMs) throw Error(title + '音效超出镜头，请前移音效或延长镜头。');
    const findClip = () => current().audioClips.find(c => c.role === 'sfx' && c.assetId === assetId && c.startMs === startMs);
    if (!findClip()) next = new AudioClipService().create(next, { shotId, assetId, startMs, endMs, volume, role: 'sfx' });
    const clip = findClip()!;
    if (clip.endMs !== endMs || clip.offsetMs || clip.muted || clip.volume !== volume) throw Error(title + '已有同一音效，请核对剪裁与音量。');
    return { assetId, startMs, endMs, ...(mode === 'apply' && { audioClipId: clip.id }) };
  });

  function conflict(timeMs: number, axis: string): never {
    throw Error(title + ' F' + frameIndexForTimeMs(timeMs, project.fps) + ' 的 ' + axis + ' 数值冲突，请保留一个值或分到不同帧。');
  }
  const camera = new Map<number, { zoom: number; centerX?: number; centerY?: number }>();
  for (const { timeMs, ...values } of sheet.camera ?? []) {
    const time = snap(timeMs);
    const previous = camera.get(time);
    if (previous) {
      for (const axis of Object.keys(values) as (keyof typeof values)[]) {
        if (previous[axis] !== undefined && previous[axis] !== values[axis]) conflict(time, '相机 ' + axis);
      }
    }
    camera.set(time, { ...previous, ...values });
  }
  for (const [time, values] of [...camera].sort(([a], [b]) => a - b)) {
    const existing = current().camera?.keys.find(k => k.timeMs === time);
    if (existing) {
      for (const axis of Object.keys(values) as (keyof typeof values)[]) {
        if (values[axis] !== existing[axis]) conflict(time, '相机 ' + axis);
      }
    } else {
      if (shot.camera && !['manual', 'hybrid'].includes(shot.camera.mode)) conflict(time, '相机模式（请先切换手动）');
      next = setShotCameraKey(next, shotId, time, values);
    }
  }
  const keys = sheet.keys ?? [];
  const keyTimes: { layerId: string; times: number[] }[] = [];
  for (const layerId of new Set(keys.map(k => k.layerId))) {
    const layer = shot.layers.find(l => l.id === layerId);
    if (!layer || layer.locked) throw Error(title + '关键帧图层不存在或已锁定。');
    const tracks = layerRootMotionClip(layer)?.tracks ?? [];
    const group = keys.filter(k => k.layerId === layerId).map(k => ({ timeMs: snap(k.timeMs), values: k.values }));
    const additions = group.filter(({ timeMs, values }) => {
      let missing = false;
      for (const property of Object.keys(values) as (keyof typeof values)[]) {
        const track = tracks.find(t => t.target.kind === 'layer' && t.target.layerId === layerId && t.property === property);
        const key = track?.keys.find(k => k.timeMs === timeMs);
        if (!key) missing = true;
        else if (key.value !== values[property]) conflict(timeMs, property);
      }
      return missing;
    });
    if (additions.length) {
      const allowCharacterRoot = !shot.timelineEvents.some(e => e.layerId === layerId && e.type === 'move');
      next = new LayerMotionService().applyKeySeries(next, { shotId, layerId }, additions, false, { allowCharacterRoot });
    }
    keyTimes.push({ layerId, times: [...new Set(group.map(key => key.timeMs))] });
  }
  if (camera.size) {
    const view = prepareShotCamera(next, current(), 'static');
    for (const [time, values] of camera) {
      const pose = view(time);
      for (const axis of Object.keys(values) as (keyof typeof values)[]) {
        if (!pose || Math.abs(pose[axis] - values[axis]!) > 1e-6) conflict(time, '相机 ' + axis + '（请检查手动接管区间）');
      }
    }
  }
  return { project: next, receipt: { shotId, backgroundLayerId: shot.backgroundLayerId, lines, sounds,
    cameraTimes: [...camera.keys()], keyTimes } };
}
