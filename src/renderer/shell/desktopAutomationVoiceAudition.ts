import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { buildVoiceAudition } from '../../domain/services/VoiceAudition';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Start = Extract<Command['action'], { kind: 'voice-audition' }>;
type AudioBridge = Pick<PandaStageBridge['assets'], 'getAudioInfo' | 'readAudio'>;
type DecodedSound = Pick<AudioBuffer, 'getChannelData' | 'sampleRate' | 'numberOfChannels' | 'length'>;

/** Measure only the native source crop; lead/tail outside the trial cannot skew the copy. */
export function voiceCropRms(buffer: DecodedSound, sourceStartMs: number, sourceEndMs: number): number {
  const start = Math.round(sourceStartMs * buffer.sampleRate / 1000);
  const end = Math.round(sourceEndMs * buffer.sampleRate / 1000);
  if (start < 0 || end > buffer.length || start >= end || !buffer.numberOfChannels) throw Error('录音长度与所选试录片段不符。');
  let power = 0;
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const pcm = buffer.getChannelData(channel);
    for (let frame = start; frame < end; frame++) power += pcm[frame]! ** 2;
  }
  const rms = Math.sqrt(power / ((end - start) * buffer.numberOfChannels));
  if (!Number.isFinite(rms)) throw Error('无法测量所选录音的音量。');
  return rms;
}

export async function prepareDesktopVoiceAudition(request: DesktopAutomationRendererRequest, command: Command,
    action: Start, assets: AudioBridge, canUse: () => boolean,
    execute: (verified: DesktopAutomationRendererRequest) => DesktopAutomationResult,
    decode = (bytes: ArrayBuffer): Promise<DecodedSound> => new OfflineAudioContext(1, 1, 48000).decodeAudioData(bytes)):
    Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const inScope = () => canUse() && Date.now() < request.deadlineMs && editorProjectStore.getSnapshot() === snapshot &&
    snapshot?.project.id === command.session.projectId && snapshot.revision === action.expectedRevision &&
    command.session.instanceId === editorProjectStore.getProjectInstanceId() && request.sessionId === command.session.sessionId;
  const expired = (): DesktopAutomationResult => ({ ok: false, code: 'REVISION_CONFLICT', message: '试音范围或窗口已变，请重新开始。' });
  if (!snapshot || !inScope()) return expired();
  try {
    const trials = buildVoiceAudition(snapshot.project, action.input, () => crypto.randomUUID());
    const observations = trials.flatMap((trial, pair) => trial.evidence.map((row, role) => ({ row, pair, role, rms: 0 })));
    const sources = new Map<string, typeof observations>();
    for (const item of observations) {
      const entries = sources.get(item.row.trialAssetId) ?? [];
      entries.push(item);
      sources.set(item.row.trialAssetId, entries);
    }
    let remaining = 64 * 1024 * 1024;
    for (const [assetId, entries] of sources) {
      if (!inScope()) return expired();
      editorProjectStore.assertAssetNotDeleting(assetId);
      const source = snapshot.project.assets.find(asset => asset.id === assetId);
      if (source?.kind !== 'audio' || !source.durationMs || action.input.level === 'match' && source.durationMs > 120000)
        throw Error('音量匹配仅支持两分钟以内的单条试录；可手动调试听音量。');
      const query = { projectRoot: snapshot.projectRoot, assetId, sha256: entries[0]!.row.sha256 };
      const info = await assets.getAudioInfo(query);
      if (!inScope()) return expired();
      if (!info.ok || info.byteLength > remaining) throw Error('试录不可读或超过本次音量匹配的容量，可减少候选再试。');
      const audio = await assets.readAudio({ ...query, expectedByteLength: info.byteLength });
      if (!inScope()) return expired();
      if (!audio.ok || audio.bytes.byteLength !== info.byteLength) throw Error('试录不可读或已换过源文件。');
      remaining -= info.byteLength;
      if (action.input.level !== 'match') continue;
      const buffer = await decode(Uint8Array.from(audio.bytes).buffer);
      if (buffer.length > buffer.sampleRate * 121 || buffer.numberOfChannels > 8) throw Error('试录超出音量匹配范围。');
      for (const entry of entries) {
        entry.rms = voiceCropRms(buffer, entry.row.sourceStartMs, entry.row.sourceEndMs);
        if (entry.rms < 0.00001) throw Error('所选试录接近静音，请先改变圈选或选择另一份录音。');
      }
    }
    if (!inScope()) return expired();
    if (action.input.level !== 'match') return execute(request);
    const pairs = action.input.pairs.map((pair, index) => ({ recordings: pair.recordings.map((recording, role) => {
      const current = observations.find(item => item.pair === index && item.role === role)!;
      const quietest = Math.min(...observations.filter(item => item.role === role)
        .map(item => item.rms * (action.input.pairs[item.pair]!.recordings[role]!.gain ?? 1)));
      return { ...recording, gain: quietest / current.rms };
    }) }));
    return execute({ ...request, command: { ...command, action: { ...action, input: { ...action.input, pairs } } } });
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '找不到可试听的本地录音。' };
  }
}
