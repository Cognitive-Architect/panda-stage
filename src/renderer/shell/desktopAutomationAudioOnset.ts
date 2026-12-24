import { resolveClipSyncPoint } from '../../domain/services/EffectCueService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { readClipOnset, type SilenceReader } from '../features/dialogue/clipOnset';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'audio.onset' }>;

export async function inspectAudioOnset(request: DesktopAutomationRendererRequest, command: Command,
  api: SilenceReader, allowed: () => boolean,
): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  const { session, shotId, clipId } = command;
  if (!snapshot || session.sessionId !== request.sessionId || session.instanceId !== instance || session.projectId !== snapshot.project.id)
    return { ok: false, code: 'STALE_SESSION', message: '当前工程会话已改变。' };
  if (snapshot.revision !== command.expectedRevision)
    return { ok: false, code: 'REVISION_CONFLICT', message: '先读取当前工程修订。' };
  const clip = snapshot.project.shots.find(row => row.id === shotId)?.audioClips.find(row => row.id === clipId);
  const asset = clip && snapshot.project.assets.find(row => row.id === clip.assetId);
  if (!clip || asset?.kind !== 'audio') return { ok: false, code: 'INVALID_REQUEST', message: '没有找到这段声音。' };
  const live = () => allowed() && Date.now() < request.deadlineMs;
  if (!live()) return { ok: false, code: 'UNAVAILABLE', message: '当前不便读取声音。' };
  const point = await readClipOnset(snapshot.projectRoot, asset, clip, api).catch(() => undefined);
  if (snapshot !== editorProjectStore.getSnapshot() || instance !== editorProjectStore.getProjectInstanceId())
    return { ok: false, code: 'REVISION_CONFLICT', message: '分析期间工程已改变，请重新读取。' };
  const resolved = resolveClipSyncPoint(clip, point);
  if (!resolved || !live()) return { ok: false, code: 'UNAVAILABLE', message: '没有找到可用的起音点。' };
  return { ok: true, data: { shotId, clipId, assetId: asset.id, revision: snapshot.revision,
    sourceTimeMs: resolved.sourceTimeMs, shotTimeMs: resolved.shotTimeMs, leadingSilenceMs: resolved.preRollMs,
    origin: resolved.origin, outOfTrimRange: resolved.outOfTrimRange } };
}
