import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFormalExportAudioMixPlan } from '../../domain/export-audio-mix-plan';
import type { FFmpegAdapter } from '../services/FFmpegAdapter';
import type { Project } from '../../domain/models';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { SeriesBindingSchema, SeriesEpisodeSchema, SeriesVoiceCommand, SeriesVoiceRecord, SeriesVoiceSample,
  WorkbenchVoiceAuditionSchema } from '../../shared/desktop-automation-series-api';
import type { z } from 'zod';
import { AssetPreviewAudioService } from '../services/AssetPreviewAudioService';
import { inspectGenesisAsset } from '../services/genesis-asset-health';

type Episode = z.infer<typeof SeriesEpisodeSchema>;
type Binding = z.infer<typeof SeriesBindingSchema>;
type Saved = { root: string; project: Project };
type Audition = z.infer<typeof WorkbenchVoiceAuditionSchema>;
export type SeriesVoiceOperation = SeriesVoiceCommand | Audition;

export function isVoiceOperation(command: { action: string }): command is SeriesVoiceOperation {
  return command.action === 'voice-review' || command.action === 'voice-approve' || command.action === 'voice-list' ||
    command.action === 'voice-withdraw' || command.action === 'voice-resolve' || command.action === 'voice-locate' ||
    command.action === 'voice-audition';
}

const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const reject = (message: string): DesktopAutomationResult => ({ ok: false, code: 'INVALID_REQUEST', message });
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const within = (time: number, story: Episode['story']) => time >= story.start && time < story.end;

function sourceLine(project: Project, series: Context['series'], episodeId: string, identityId: string,
  shotId: string, dialogueId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const line = shot?.dialogues.find(row => row.id === dialogueId);
  if (!shot || !line?.characterId || !line.voiceProfileId || line.speakerType === 'narrator' ||
    line.endMs <= line.startMs || line.endMs > shot.durationMs) return undefined;
  const ids = new Set(series.bindings.filter(binding => binding.kind === 'character' && binding.episodeId === episodeId &&
    (binding.objectId === line.characterId || binding.objectId === line.speakerLayerId && shot.layers.some(layer =>
      layer.id === line.speakerLayerId && layer.source.kind === 'character' && layer.source.characterId === line.characterId)))
    .map(binding => binding.identityId));
  if (ids.size !== 1 || !ids.has(identityId)) return undefined;
  return { shot, line, characterId: line.characterId, voiceProfileId: line.voiceProfileId };
}

async function pin(saved: Saved, series: Context['series'], episodeId: string, identityId: string,
  shotId: string, dialogueId: string): Promise<SeriesVoiceSample | undefined> {
  const source = sourceLine(saved.project, series, episodeId, identityId, shotId, dialogueId);
  if (!source) return undefined;
  const { shot, line, characterId, voiceProfileId } = source;
  const voiceProfile = saved.project.voiceProfiles.find(row => row.id === voiceProfileId && row.characterId === characterId);
  if (!voiceProfile) return undefined;
  const ids = line.voiceSplice?.clips.map(row => row.id) ?? [line.audioClipId];
  const segments = await Promise.all(ids.map(async id => {
    const clip = shot.audioClips.find(row => row.id === id);
    const asset = saved.project.assets.find(row => row.id === clip?.assetId);
    // Only native forward Shot clips are eligible; a derived occurrence
    // requires separate range treatment, never a guessed source offset.
    if (clip?.role !== 'dialogue' || 'playbackRate' in clip || 'reverse' in clip || 'sourceEndMs' in clip ||
      clip.muted || clip.volume <= 0 || asset?.kind !== 'audio' || !asset.sha256 ||
      typeof asset.durationMs !== 'number' || clip.endMs > shot.durationMs || clip.endMs <= clip.startMs ||
      await inspectGenesisAsset(saved.root, asset) !== 'ready') return undefined;
    const clipStartMs = Math.max(line.startMs, clip.startMs);
    const clipEndMs = Math.min(line.endMs, clip.endMs);
    const sourceStartMs = clip.offsetMs + clipStartMs - clip.startMs;
    const sourceEndMs = clip.offsetMs + clipEndMs - clip.startMs;
    if (sourceEndMs <= sourceStartMs || sourceEndMs > asset.durationMs) return undefined;
    return { clipId: clip.id, assetId: asset.id, assetHash: asset.sha256, clipStartMs, clipEndMs,
      sourceStartMs, sourceEndMs, volume: clip.volume, startMs: clip.startMs, endMs: clip.endMs };
  }));
  if (!segments.every((row): row is NonNullable<typeof row> => !!row)) return undefined;
  const first = segments[0];
  if (!first) return undefined;
  const { clipId, assetId, assetHash, sourceStartMs, sourceEndMs } = first;
  return { shotId, dialogueId, dialogueText: line.text, clipId, assetId, assetHash, characterId, voiceProfileId,
    voiceProfileHash: hash(voiceProfile), lineStartMs: line.startMs, lineEndMs: line.endMs,
    clipStartMs: first.startMs, clipEndMs: first.endMs, sourceStartMs, sourceEndMs,
    ...(line.voiceSplice ? { segments: segments.map(({ clipId, assetId, assetHash, clipStartMs, clipEndMs, sourceStartMs, sourceEndMs, volume }) =>
      ({ clipId, assetId, assetHash, clipStartMs, clipEndMs, sourceStartMs, sourceEndMs, volume })) } : {}) };
}

function durationOf(sample: SeriesVoiceSample) {
  return sample.segments ? sample.lineEndMs - sample.lineStartMs : sample.sourceEndMs - sample.sourceStartMs;
}

const MAX_AUDITION_MS = 30_000;
export type SeriesVoiceAuditionRenderer = Pick<FFmpegAdapter, 'renderObservationSoundtrack'>;

interface Context {
  series: { voices: SeriesVoiceRecord[]; episodes: Episode[]; bindings: Binding[] };
  open(episode: Episode): Promise<Saved | undefined>;
  save(): Promise<void>;
  audioRenderer?: SeriesVoiceAuditionRenderer;
  validateEditor?(): boolean;
}

export async function handleSeriesVoice(command: SeriesVoiceOperation, context: Context): Promise<DesktopAutomationResult> {
  const { series, open, save } = context;
  const episode = series.episodes.find(row => row.episodeId === command.episodeId);
  if (!episode) return reject('先选择已关联的分集。');
  if (command.action === 'voice-list') {
    const voiceRecords = series.voices.filter(row => !command.identityId || row.identityId === command.identityId);
    const identities = [...new Map(series.bindings.filter(binding => binding.kind === 'character' &&
      binding.episodeId === episode.episodeId).map(row => [row.identityId, { id: row.identityId, label: row.label }])).values()];
    const offset = command.offset ?? 0;
    const saved = await open(episode);
    const sampleTargets = saved?.project.shots.flatMap(shot => shot.dialogues.flatMap(line =>
      identities.filter(identity => sourceLine(saved.project, series, episode.episodeId, identity.id, shot.id, line.id))
        .map(identity => ({ shotId: shot.id, dialogueId: line.id, identityId: identity.id, label: line.text.slice(0, 256), shotName: shot.name })))) ?? [];
    return ok({ records: voiceRecords.slice(offset, offset + 20), identities, targets: sampleTargets.slice(0, 500),
      episodes: series.episodes.filter(item => !command.identityId || series.bindings.some(row =>
        row.identityId === command.identityId && row.episodeId === item.episodeId && row.kind === 'character'))
        .map(({ episodeId, label, story }) => ({ episodeId, label, story })),
      moreTargets: sampleTargets.length > 500, nextOffset: offset + 20 < voiceRecords.length ? offset + 20 : null, story: episode.story });
  }
  if (command.action === 'voice-review' || command.action === 'voice-approve') {
    const saved = await open(episode);
    if (!saved) return reject('找不到原分集的已保存工程。');
    const pins = await Promise.all(command.samples.map(row => pin(saved, series, episode.episodeId, command.identityId, row.shotId, row.dialogueId)));
    if (!pins.every((row): row is SeriesVoiceSample => !!row) ||
      new Set(pins.map(row => row.voiceProfileId)).size !== 1) return reject('全部代表片段必须是同一已绑定角色、同一原生声音版本的可用本地对白。');
    const versionHash = hash([episode.projectId, command.identityId, pins]);
    if (command.action === 'voice-review') return ok({ versionHash, pins });
    const { recordId, identityId, version, kind, conditions, pronunciation, speechHabits, director, reason, samples } = command;
    const target = conditions.kind === 'episode' && series.episodes.find(row => row.episodeId === conditions.episodeId);
    if (versionHash !== command.expectedVersion || series.voices.some(row => row.recordId === recordId) ||
      (kind !== 'original' && conditions.kind !== 'episode') ||
      (conditions.kind === 'episode' && (!target || conditions.story.start < target.story.start ||
        conditions.story.end > target.story.end || !series.bindings.some(row =>
          row.kind === 'character' && row.episodeId === target.episodeId && row.identityId === identityId)))) {
      return reject('认可需要经检查的原版本、未用记录 ID，以及有明确时间范围的适用分集。');
    }
    if (series.voices.length >= 100) return reject('系列声音记录已达上限；历史不会被覆写。');
    const record = { recordId, identityId, version, kind, conditions, pronunciation, speechHabits, director, reason,
      samples, sourceEpisodeId: episode.episodeId, sourceProjectId: episode.projectId, pins, versionHash,
      approval: { acceptedAt: new Date().toISOString() } };
    series.voices.unshift(record);
    await save();
    return ok({ record, affectsSavedProjects: false });
  }
  const record = series.voices.find(row => row.recordId === command.recordId);
  if (!record) return reject('找不到此声音记录。');
  if (command.action === 'voice-withdraw') {
    if (record.sourceEpisodeId !== episode.episodeId) return reject('请从原分集撤回该认可。');
    if (!record.withdrawal) {
      record.withdrawal = { director: command.director, reason: command.reason, at: new Date().toISOString() };
      await save();
    }
    return ok({ record, affectsSavedProjects: false });
  }
  const sample = record.pins[command.sampleIndex];
  if (!sample) return reject('代表片段不存在。');
  const sourceEpisode = series.episodes.find(row => row.episodeId === record.sourceEpisodeId && row.projectId === record.sourceProjectId);
  const original = sourceEpisode && await open(sourceEpisode);
  if (!original || !(await Promise.all((sample.segments ?? [sample]).map(async segment => {
    const asset = original.project.assets.find(row => row.id === segment.assetId && row.sha256 === segment.assetHash && row.kind === 'audio');
    return asset && await inspectGenesisAsset(original.root, asset) === 'ready';
  }))).every(Boolean))
    return reject('原录音缺失或已更换版本，不会自动改用同名素材。');
  if (command.action === 'voice-locate') return ok({ source: sample, sourceEpisodeId: record.sourceEpisodeId,
    sourceProjectId: record.sourceProjectId, versionHash: record.versionHash, withdrawn: Boolean(record.withdrawal) });
  if (command.action === 'voice-audition') {
    const { audioRenderer, validateEditor } = context;
    if (!audioRenderer || !validateEditor?.()) return reject('只在当前已核验的工作台试听精确音频片段。');
    const trial = command.trial;
    const resolve = () => trial ? resolveVoiceTrial() : undefined;
    async function resolveVoiceTrial() {
      if (!trial || command.action !== 'voice-audition') return undefined;
      const { name, seriesId, episodeId, recordId, sampleIndex } = command;
      const { shotId, dialogueId, storyTime, expectedTrialSignature } = trial;
      const rechecked = await handleSeriesVoice({ name, seriesId, episodeId, action: 'voice-resolve',
        recordId, sampleIndex, shotId, dialogueId, storyTime }, context);
      if (!rechecked.ok || rechecked.data.trialSignature !== expectedTrialSignature) return undefined;
      return rechecked.data.recommendation as VoiceRecommendation;
    }
    const proof = await resolve();
    if (trial && !proof) return reject('试替位置、录音或认可已变动，请重新检查。');
    const playTarget = trial?.mode === 'target-original';
    const selection = playTarget ? proof?.targetRecording : sample;
    const project = playTarget ? await open(episode) : original;
    if (!selection || !project) return reject('没有可对听的原录音。');
    const durationMs = !playTarget && proof?.sameText ? Math.min(durationOf(selection), proof.targetDurationMs) : durationOf(selection);
    if (durationMs <= 0 || durationMs > MAX_AUDITION_MS) return reject('代表片段试听仅支持 30 秒以内的有效对白。');
    const service = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => project });
    const segments = selection.segments ?? [{ ...selection, volume: 1 }];
    const folder = await mkdtemp(path.join(tmpdir(), 'panda-voice-audition-'));
    try {
      const clips = [];
      const received = new Map<string, string>();
      for (const segment of segments) {
        const startMs = selection.segments ? segment.clipStartMs - selection.lineStartMs : 0;
        const endMs = Math.min(durationMs, startMs + segment.sourceEndMs - segment.sourceStartMs);
        if (endMs <= startMs) continue;
        let sourcePath = received.get(segment.assetId);
        if (!sourcePath) {
          const result = await service.read({ projectRoot: project.root, assetId: segment.assetId, sha256: segment.assetHash });
          if (!result.ok) return reject('此版本录音无法读取。');
          sourcePath = path.join(folder, String(received.size) + (result.mimeType === 'audio/wav' ? '.wav' : '.mp3'));
          await writeFile(sourcePath, result.bytes, { flag: 'wx', mode: 0o600 });
          received.set(segment.assetId, sourcePath);
        }
        clips.push({ clipId: segment.clipId, assetId: segment.assetId, role: 'dialogue' as const, sourcePath,
          startMs, endMs, offsetMs: segment.sourceStartMs, sourceEndMs: segment.sourceStartMs + endMs - startMs, volume: segment.volume });
      }
      if (!clips.length) return reject('此试替范围没有可用录音。');
      const output = path.join(folder, 'audition.wav');
      await audioRenderer.renderObservationSoundtrack(buildFormalExportAudioMixPlan(durationMs, clips), output, AbortSignal.timeout(15_000));
      const bytes = await readFile(output);
      if ((trial && !await resolve()) || !validateEditor() || bytes.length > durationMs * 192 + 4096)
        return reject('试听回传前版本或工作台状态已变动。');
      return ok({ bytes: new Uint8Array(bytes), mimeType: 'audio/wav', durationMs });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  // A live recommendation is stricter than historical listening: every take must
  // still match the reviewed native occurrence, and withdrawal is authoritative.
  if (record.withdrawal || !within(command.storyTime, episode.story) || !within(command.storyTime, record.conditions.story) ||
    (record.conditions.kind === 'episode' && record.conditions.episodeId !== episode.episodeId)) {
    return reject('声音已撤回认可，或不适用于目标分集及时间。旧片不变。');
  }
  const livePins = await Promise.all(record.pins.map(row =>
    pin(original, series, record.sourceEpisodeId, record.identityId, row.shotId, row.dialogueId)));
  if (hash([record.sourceProjectId, record.identityId, livePins]) !== record.versionHash)
    return reject('已审片段、版本或角色绑定发生变化，请复核，不会自动替用。');
  const target = await open(episode);
  const line = target && sourceLine(target.project, series, episode.episodeId, record.identityId, command.shotId, command.dialogueId);
  if (!target || !line) return reject('目标必须是已关联同一系列角色的准确对白。');
  const sameText = sample.dialogueText === line.line.text;
  const targetRecording = sameText ? await pin(target, series, episode.episodeId, record.identityId, command.shotId, command.dialogueId) : undefined;
  const targetDurationMs = line.line.endMs - line.line.startMs;
  const durationDeltaMs = durationOf(sample) - targetDurationMs;
  const recommendation: VoiceRecommendation = { kind: record.kind, version: record.version, versionHash: record.versionHash,
    pronunciation: record.pronunciation, speechHabits: record.speechHabits, director: record.director, reason: record.reason, source: sample,
    sourceEpisodeId: record.sourceEpisodeId, sourceProjectId: record.sourceProjectId, targetEpisodeId: episode.episodeId,
    targetShotId: command.shotId, targetDialogueId: command.dialogueId, targetText: line.line.text,
    targetStartMs: line.line.startMs, targetEndMs: line.line.endMs,
    sameText, ...(targetRecording ? { targetRecording } : {}), targetDurationMs, durationDeltaMs,
    auditionSourceEndMs: sameText ? Math.min(sample.sourceEndMs, sample.sourceStartMs + targetDurationMs) : sample.sourceEndMs };
  return ok({ recommendation, trialSignature: hash([record.recordId, episode.projectId, command.storyTime, recommendation]),
    affectsSavedProjects: false });
}

interface VoiceRecommendation {
  kind: SeriesVoiceRecord['kind']; version: string; versionHash: string; pronunciation: string;
  speechHabits: string; director: string; reason: string; source: SeriesVoiceSample;
  sourceEpisodeId: string; sourceProjectId: string; targetEpisodeId: string; targetShotId: string;
  targetDialogueId: string; targetText: string; targetStartMs: number; targetEndMs: number;
  sameText: boolean; targetRecording?: SeriesVoiceSample; targetDurationMs: number;
  durationDeltaMs: number; auditionSourceEndMs: number;
}
