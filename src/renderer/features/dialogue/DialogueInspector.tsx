import { isAutomaticSpeechDisabled, SPEECH_PERFORMANCE_LABELS, SpeechPerformanceSchema } from '../../../domain/models/speechPerformance';
import { contextualVoiceProfileId } from '../../../domain/selectors/dialogueVoiceProfile';
import { DialogueVoiceSpliceControls } from './DialogueVoiceSpliceControls';
import { DialogueAnchors } from './DialogueAnchors';
import { readClipOnset } from './clipOnset';
import { DialogueEdgeTrimControl } from './DialogueEdgeTrimControl';
import { canMixIndependentRecording, canTrimBoundAudioEdges } from '../../../domain/services/DialogueService';
import { DialogueRecordingMixControl } from './DialogueRecordingMixControl';
import { MouthPoseDraftControl } from './MouthPoseDraftControl';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Clock3, MessageSquareText, Play, Trash2, UserRound, Volume2 } from 'lucide-react';
import {
  getBoundAudioEndRange,
  isAudioAssetReady,
  SubtitleStyleService,
  type AudioAsset,
  type Character,
  type SubtitleStylePatch,
} from '../../../domain';
import { dialogueSpeakerCandidates } from '../../../domain/selectors/dialogue-speaker';
import { DialoguePreparedAudioPicker } from './DialoguePreparedAudioPicker';
import { AssetAudioPreview } from '../assets/AssetAudioPreview';
import { resolveDialogueSubtitleStyle } from '../../../shared/preview/dialogue-subtitle';
import { layoutSubtitleText } from '../../../shared/preview/subtitle-layout';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { dialogueStore } from '../../stores/dialogueStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { shotStore } from '../../stores/shotStore';
const subtitleStyleService = new SubtitleStyleService();
import { DecorativeIcon, IconButton } from '../../ui';
import { SubtitleStyleControls } from '../subtitles/SubtitleStyleControls';
import {
  CharacterAvatar,
  getCharacterAvatarAssetId,
  useCharacterAvatarThumbnails,
} from '../characters/CharacterIdentity';
import {
  DialogueSpeakerControl,
} from './DialogueSpeakerControl';
import { dialogueSpeakerName, isNarratorSpeaker } from './dialogueSpeaker';
import {
  clampTime,
  formatTimecode,
  integerFrameSpanMs,
} from '../timeline/timeGeometry';

function parseSecondsToMilliseconds(
  value: string,
  label: string,
): number {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new Error(`${label}不能为空。`);
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) {
    throw new Error(`${label}必须是有效的秒数。`);
  }
  const milliseconds = Math.round(seconds * 1_000);
  if (!Number.isSafeInteger(milliseconds)) {
    throw new Error(`${label}超出支持的时间范围。`);
  }
  return milliseconds;
}

/** Convert a human-readable seconds draft to the integer-ms project boundary. */
export function secondsToMilliseconds(value: string, label = '时间'): number {
  return parseSecondsToMilliseconds(value, label);
}

/** Display integer-ms project timing with at most millisecond precision. */
export function millisecondsToSeconds(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return '—';
  const roundedMilliseconds = Math.round(milliseconds);
  if (!Number.isSafeInteger(roundedMilliseconds)) return '—';
  return (
    roundedMilliseconds / 1_000
  )
    .toFixed(3)
    .replace(/\.0+$/, '')
    .replace(/(\.\d*?)0+$/, '$1');
}

/** Keep audio summaries human-readable without changing the integer-ms model. */
export function formatHumanAudioDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return '—';
  const roundedMilliseconds = Math.round(milliseconds);
  if (!Number.isSafeInteger(roundedMilliseconds)) return '—';
  return `${(Math.max(0, roundedMilliseconds) / 1_000).toFixed(2)} 秒`;
}

export function normalizeManualDialogueTiming(
  startSecondsValue: string,
  durationSecondsValue: string,
  durationMs: number,
): { startMs: number; endMs: number } {
  const startMs = secondsToMilliseconds(startSecondsValue, '开始时间');
  const durationMilliseconds = secondsToMilliseconds(
    durationSecondsValue,
    '时长',
  );
  if (startMs < 0) {
    throw new Error('开始时间不能小于 0 秒。');
  }
  if (durationMilliseconds < 1) {
    throw new Error('时长必须大于 0 秒。');
  }
  if (!Number.isSafeInteger(durationMs) || durationMs < 1) {
    throw new Error('当前镜头时长无效。');
  }
  if (startMs > durationMs) {
    throw new Error('开始时间不能超过当前镜头时长。');
  }
  const endMs = startMs + durationMilliseconds;
  if (!Number.isSafeInteger(endMs)) {
    throw new Error('开始时间与时长超出支持的时间范围。');
  }
  if (endMs > durationMs) {
    throw new Error('开始时间加时长不能超过当前镜头时长。');
  }

  return {
    startMs,
    endMs,
  };
}

function normalizeLegacyManualDialogueTiming(
  startValue: string,
  endValue: string,
  durationMs: number,
): { startMs: number; endMs: number } {
  const rawStart = Number(startValue);
  const rawEnd = Number(endValue);
  if (
    startValue.trim() === '' ||
    endValue.trim() === '' ||
    !Number.isFinite(rawStart) ||
    !Number.isFinite(rawEnd) ||
    !Number.isInteger(rawStart) ||
    !Number.isInteger(rawEnd)
  ) {
    throw new Error('开始和结束时间必须是整数毫秒。');
  }
  return {
    startMs: clampTime(rawStart, durationMs),
    endMs: clampTime(rawEnd, durationMs),
  };
}

export type DialogueInspectorPresentation =
  | 'inspector'
  | 'properties'
  | 'timeline';
export type DialogueInspectorLandscapePresentation = 'landscape';

type DialogueInspectorErrorScope =
  | 'text'
  | 'timing'
  | 'speaker'
  | 'audio'
  | 'style';

interface DialogueInspectorError {
  scope: DialogueInspectorErrorScope;
  message: string;
}

/**
 * The existing dialogue editor owner, extended only with a presentation seam
 * for the portrait Timeline. Text still commits on blur; timing and Untimed
 * arrangement remain explicit, one-command actions.
 */
export function DialogueInspector({
  dialogueId,
  presentation = 'inspector',
  docked = false,
  readOnly = false,
}: {
  dialogueId: string;
  docked?: boolean;
  readOnly?: boolean;
  presentation?:
    | DialogueInspectorPresentation
    | DialogueInspectorLandscapePresentation;
}): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null);
  const instance = editorProjectStore.getProjectInstanceId();
  const timelinePresentation = presentation === 'timeline';
  const propertiesPresentation = presentation === 'properties';
  const landscapePresentation = presentation === 'landscape';
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  const dialogue = shot?.dialogues.find(
    (candidate) => candidate.id === dialogueId,
  );
  const characters: readonly Character[] = snapshot?.project.characters ?? [];
  const {
    onThumbnailError: onCharacterThumbnailError,
    thumbnails: characterThumbnails,
  } = useCharacterAvatarThumbnails(snapshot, characters);
  const audioAssets: readonly AudioAsset[] =
    snapshot?.project.assets.filter(
      (candidate): candidate is AudioAsset => candidate.kind === 'audio',
    ) ?? [];
  const character = characters.find(
    (candidate) => candidate.id === dialogue?.characterId,
  );
  const narratorSpeaker = dialogue ? isNarratorSpeaker(dialogue) : false;
  const speakerName = dialogue
    ? dialogueSpeakerName(dialogue, characters)
    : '未知角色';
  const subtitleStyle = snapshot && shot && dialogue
    ? resolveDialogueSubtitleStyle(snapshot.project.subtitleStyles, shot, dialogue, characters)
    : undefined;
  const audioClip = dialogue?.audioClipId
    ? shot?.audioClips.find(
        (candidate) => candidate.id === dialogue.audioClipId,
      )
    : undefined;
  const audioAsset = audioClip
    ? audioAssets.find((candidate) => candidate.id === audioClip.assetId)
    : undefined;
  const audioEndRange =
    shot && dialogue && audioClip && audioAsset?.durationMs !== undefined
      ? getBoundAudioEndRange({
          shotDurationMs: shot.durationMs,
          dialogueEndMs: dialogue.endMs,
          clipStartMs: audioClip.startMs,
          clipOffsetMs: audioClip.offsetMs,
          sourceDurationMs: audioAsset.durationMs,
        })
      : null;
  const audioClipDurationMs = audioClip
    ? Math.max(0, audioClip.endMs - audioClip.startMs)
    : 0;
  const audioTrimMaximumDurationMs = audioClip && audioEndRange
    ? audioEndRange.maximumEndMs - audioClip.startMs
    : 0;
  const sourceAvailableDurationMs = audioClip && audioAsset?.durationMs
    ? Math.max(0, audioAsset.durationMs - audioClip.offsetMs)
    : 0;
  const audioSummary = dialogue?.voiceSplice ? '分段配音' : audioClip
    ? `音频 ${formatHumanAudioDuration(audioClipDurationMs)}`
    : dialogue?.audioClipId
      ? '绑定配音不可用'
      : null;
  const unavailableAudioCount = audioAssets.filter(
    (asset) =>
      asset.durationMs === undefined || asset.metadata?.status === 'error',
  ).length;

  const [text, setText] = useState(dialogue?.text ?? '');
  const [startMs, setStartMs] = useState(String(dialogue?.startMs ?? 0));
  const [endMs, setEndMs] = useState(String(dialogue?.endMs ?? 0));
  const [startSeconds, setStartSeconds] = useState(
    millisecondsToSeconds(dialogue?.startMs ?? 0),
  );
  const [durationSeconds, setDurationSeconds] = useState(
    millisecondsToSeconds(
      Math.max(0, (dialogue?.endMs ?? 0) - (dialogue?.startMs ?? 0)),
    ),
  );
  const [error, setError] = useState<DialogueInspectorError | null>(null);
  const [audioTrimEditorOpen, setAudioTrimEditorOpen] = useState(false);
  const [audioPickerOpen, setAudioPickerOpen] = useState(false);
  const [sourceAudition, setSourceAudition] = useState<{
    snapshot: EditorProjectSnapshot; instance: number | null; shotId: string; dialogueId: string;
    assetId: string; sha256: string; name: string; startMs: number; endMs: number;
  }>();
  const [failedAuditionSources, setFailedAuditionSources] = useState<Set<string>>(() => new Set());
  const [subtitleEditScope, setSubtitleEditScope] = useState<'shared' | 'character' | 'local'>('shared');
  const audioPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const audioPickerOptionsRef = useRef<HTMLDivElement>(null);
  const [audioTrimDurationMs, setAudioTrimDurationMs] = useState(
    audioClipDurationMs,
  );
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) setText(dialogue?.text ?? '');
    setStartMs(String(dialogue?.startMs ?? 0));
    setEndMs(String(dialogue?.endMs ?? 0));
    setStartSeconds(millisecondsToSeconds(dialogue?.startMs ?? 0));
    setDurationSeconds(
      millisecondsToSeconds(
        Math.max(0, (dialogue?.endMs ?? 0) - (dialogue?.startMs ?? 0)),
      ),
    );
    setError(null);
  }, [dialogue?.id, dialogue?.text, dialogue?.startMs, dialogue?.endMs]);

  useEffect(() => {
    setAudioTrimEditorOpen(false);
    setAudioTrimDurationMs(audioClipDurationMs);
  }, [audioClip?.id, audioClip?.startMs, audioClip?.endMs]);

  useEffect(() => {
    setAudioPickerOpen(false);
    setSourceAudition(undefined);
  }, [dialogue?.id, currentShotId, presentation, dialogue?.startMs, dialogue?.endMs]);

  useEffect(() => {
    setSourceAudition(undefined);
  }, [snapshot, instance, readOnly, audioPickerOpen]);

  useEffect(() => {
    setFailedAuditionSources(new Set());
  }, [instance]);

  useEffect(() => {
    if (audioPickerOpen) {
      audioPickerOptionsRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [audioPickerOpen]);

  if (!shot || !dialogue) {
    return timelinePresentation ? (
      <div
        className="timeline-subtitle-editor-empty"
        data-testid="timeline-subtitle-editor-empty"
      >
        请选择时间轴中的字幕片段。
      </div>
    ) : landscapePresentation ? (
      <div
        className="dialogue-inspector-empty"
        data-testid="dialogue-inspector-empty"
      >
        当前镜头没有可编辑字幕。
      </div>
    ) : propertiesPresentation ? (
      <div
        className="dialogue-inspector-properties-empty"
        data-testid="dialogue-inspector-empty"
      >
        当前没有可编辑字幕。
      </div>
    ) : (
      <div className="right-inspector-heading">
        <div>
          <p className="eyebrow">右侧检查器</p>
          <h2 id="right-inspector-heading">对白检查器</h2>
        </div>
        <span>当前镜头</span>
      </div>
    );
  }

  const timed = dialogue.endMs > dialogue.startMs;
  const subtitleWarning = layoutSubtitleText(
    dialogue.text,
    subtitleStyle ?? { fontSize: 44, maxWidth: 1_420 },
  ).warning;

  const isCurrentDockedTarget = (): boolean => !docked || (!readOnly && panelRef.current?.isConnected === true &&
    !panelRef.current.closest('[inert], [hidden]') &&
    editorProjectStore.getProjectInstanceId() === instance &&
    shotStore.getCurrentShotId() === shot.id &&
    dialogueSelectionStore.getSelectedDialogueId() === dialogue.id);

  const report = (
    scope: DialogueInspectorErrorScope,
    action: () => void,
    fallback: string,
  ): boolean => {
    if (!isCurrentDockedTarget()) return false;
    try {
      action();
      setError(null);
      return true;
    } catch (nextError) {
      setError({
        scope,
        message: nextError instanceof Error ? nextError.message : fallback,
      });
      return false;
    }
  };

  const speakerCandidates = dialogueSpeakerCandidates(shot, dialogue.characterId);
  const speakerInstanceControl = !narratorSpeaker && (speakerCandidates.length > 0 || dialogue.speakerLayerId === null) ? (
    <label className="dialogue-field">
      <span>说话实例</span>
      <select
        value={dialogue.speakerLayerId === null ? 'missing' : dialogue.speakerLayerId ?? 'auto'}
        onChange={({ currentTarget }) => {
          const value = currentTarget.value;
          report('speaker', () => dialogueStore.update(dialogue.id, value === 'auto'
            ? { useAutomaticSpeaker: true }
            : { speakerLayerId: value }), '说话实例设置失败。');
        }}
      >
        {dialogue.speakerLayerId === null && <option value="missing" disabled>待重新指定</option>}
        <option value="auto">自动</option>
        {speakerCandidates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  ) : null;

  const voiceProfiles = snapshot?.project.voiceProfiles.filter(row => row.characterId === character?.id) ?? [];
  const contextualVoice = snapshot && character
    ? voiceProfiles.find(row => row.id === contextualVoiceProfileId(snapshot.project, character, dialogue.voiceContext === 'thought'))
    : undefined;
  const voiceProfileControl = !narratorSpeaker && character && voiceProfiles.length > 0 ? (
    <>
      <label className="dialogue-field">
        <span>声音情境</span>
        <select aria-label="声音情境" disabled={readOnly} value={dialogue.voiceContext ?? 'speech'}
          onChange={event => report('speaker', () => dialogueStore.update(dialogue.id, {
            voiceContext: event.currentTarget.value === 'thought' ? 'thought' : 'speech',
          }), '声音情境设置失败。')}>
          <option value="speech">正说</option><option value="thought">心声</option>
        </select>
      </label>
      <label className="dialogue-field">
        <span>声音配置</span>
        <select aria-label="单句声音配置" disabled={readOnly}
          value={dialogue.voiceProfileInherits ? 'inherit' : dialogue.voiceProfileId}
          onChange={event => report('speaker', () => dialogueStore.update(dialogue.id, {
            voiceProfileId: event.currentTarget.value === 'inherit' ? null : event.currentTarget.value,
          }), '声音配置设置失败。')}>
          <option value="inherit">跟随情境{contextualVoice ? ` · ${contextualVoice.name}` : ''}</option>
          {voiceProfiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
      </label>
    </>
  ) : null;

  const subtitleVisibilityControl = (
    <label className="dialogue-field">
      <span>显示字幕</span>
      <input
        type="checkbox"
        checked={!dialogue.subtitleHidden}
        onChange={({ currentTarget }) => {
          const subtitleHidden = !currentTarget.checked;
          report('style', () => dialogueStore.update(dialogue.id, { subtitleHidden }), '字幕显示设置失败。');
        }}
      />
    </label>
  );

  const subtitleWindow = dialogue.subtitleWindow ?? dialogue;
  const alignSubtitleStart = async (button: HTMLButtonElement) => {
    if (!snapshot || !audioClip || !audioAsset || readOnly) return;
    const point = await readClipOnset(snapshot.projectRoot, audioAsset, audioClip, window.pandaStage.assets)
      .catch(() => undefined);
    if (!button.isConnected || button.disabled || button.closest('[inert], [hidden]') ||
      editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance ||
      shotStore.getCurrentShotId() !== shot.id) return;
    report('style', () => {
      if (!point) throw new Error('没找到开口位置，可手动设置字幕开始时间。');
      if (point.shotTimeMs >= subtitleWindow.endMs) throw new Error('开口晚于字幕结束，请先延长字幕。');
      if (point.shotTimeMs !== subtitleWindow.startMs) dialogueStore.update(dialogue.id, {
        subtitleWindow: { startMs: point.shotTimeMs, endMs: subtitleWindow.endMs },
      });
    }, '无法对齐字幕。');
  };
  const subtitleTimingControl = dialogue.endMs > dialogue.startMs ? (
    <details className="dialogue-subtitle-window" key={`${dialogue.id}:${subtitleWindow.startMs}:${subtitleWindow.endMs}`}>
      <summary>字幕时间</summary>
      {!readOnly && !dialogue.voiceSplice && audioAsset?.sha256 && audioClip && !audioClip.muted && audioClip.volume > 0 &&
        <button type="button" className="dialogue-secondary-action"
          onClick={event => void alignSubtitleStart(event.currentTarget)}>开口时出字幕</button>}
      {(['startMs', 'endMs'] as const).map((edge) => (
        <label className="dialogue-field" key={edge}>
          <span>{edge === 'startMs' ? '开始（秒）' : '结束（秒）'}</span>
          <input type="number" step="0.001" min={0} defaultValue={subtitleWindow[edge] / 1000}
            onBlur={({ currentTarget }) => {
              const timeMs = Math.round(currentTarget.valueAsNumber * 1000);
              if (!Number.isFinite(timeMs) || timeMs === subtitleWindow[edge]) return;
              if (!report('style', () => dialogueStore.update(dialogue.id, {
                subtitleWindow: {
                  startMs: edge === 'startMs' ? timeMs : subtitleWindow.startMs,
                  endMs: edge === 'endMs' ? timeMs : subtitleWindow.endMs,
                },
              }), '字幕时间无效。')) currentTarget.value = String(subtitleWindow[edge] / 1000);
            }} />
        </label>
      ))}
      <label className="dialogue-field" key={dialogue.subtitleRevealMs ?? 0}>
        <span>逐字展开（毫秒，0 为关闭）</span>
        <input type="number" step="1" min={0} max={10000} defaultValue={dialogue.subtitleRevealMs ?? 0}
          onBlur={({ currentTarget }) => {
            const saved = dialogue.subtitleRevealMs ?? 0;
            const value = currentTarget.valueAsNumber;
            if (value === saved) return;
            if (!Number.isInteger(value) || value < 0 || value > 10000 ||
              !report('style', () => dialogueStore.update(dialogue.id, { subtitleRevealMs: value || null }), '无法更新逐字展开。')) {
              currentTarget.value = String(saved);
            }
          }} />
      </label>
      {dialogue.subtitleWindow && <button type="button" className="dialogue-secondary-action"
        onClick={() => report('style', () => dialogueStore.update(dialogue.id, { subtitleWindow: null }), '无法恢复字幕时间。')}>
        跟随对白时间
      </button>}
    </details>
  ) : null;

  const subtitlePlacement = (
    <details className="dialogue-subtitle-placement">
      <summary>字幕独立位置</summary>
      <label className="dialogue-field">
        垂直位置（%）
        <input type="number" min="0" max="100" step="1" placeholder="自动堆叠"
          key={JSON.stringify([dialogue.id, dialogue.subtitleAnchorY])}
          defaultValue={dialogue.subtitleAnchorY === undefined ? '' : Math.round(dialogue.subtitleAnchorY * 100)}
          onBlur={({ currentTarget }) => {
            const subtitleAnchorY = currentTarget.value === '' ? null : currentTarget.valueAsNumber / 100;
            if (subtitleAnchorY !== null && !currentTarget.checkValidity()) return;
            report('style', () => dialogueStore.update(dialogue.id, { subtitleAnchorY }), '字幕位置无效。');
          }} />
      </label>
      {dialogue.subtitleAnchorY !== undefined && <button type="button" className="dialogue-secondary-action"
        onClick={() => report('style', () => dialogueStore.update(dialogue.id, { subtitleAnchorY: null }), '无法恢复自动位置。')}>
        恢复自动
      </button>}
    </details>
  );
  const subtitleStyleScope = (
    <div className="dialogue-subtitle-style-scope">
      <label className="dialogue-field">
        <span>修改范围</span>
        <select value={subtitleEditScope === 'character' && !character ? 'shared' : subtitleEditScope}
          onChange={({ currentTarget }) => setSubtitleEditScope(
            currentTarget.value === 'local' || currentTarget.value === 'character' ? currentTarget.value : 'shared',
          )}>
          <option value="shared">共享样式</option>
          {character && <option value="character">角色偏好（继承时生效）</option>}
          <option value="local">仅这条字幕</option>
        </select>
      </label>
      <button type="button" className="dialogue-secondary-action"
        onClick={() => report('style', () => dialogueStore.update(dialogue.id, {
          subtitleStyleInherits: true, subtitleLocalStyle: null,
        }), '无法恢复字幕默认样式。')}>
        恢复镜头默认
      </button>
      {dialogue.subtitleStyleInherits && <button type="button" className="dialogue-secondary-action"
        onClick={() => report('style', () => dialogueStore.update(dialogue.id, { subtitleStyleInherits: false }),
          '无法恢复已绑定样式。')}>使用已绑定样式</button>}
    </div>
  );

  const updateSubtitleStyle = (patch: SubtitleStylePatch): void => {
    if (subtitleEditScope === 'local') {
      report('style', () => dialogueStore.update(dialogue.id, { subtitleLocalStyle: patch }), '字幕样式更新失败。');
      return;
    }
    if (subtitleEditScope === 'character' && character) {
      report('style', () => editorProjectStore.editProject(
        (current) => subtitleStyleService.setCharacterPreference(current, character.id, patch),
        { label: '修改角色字幕偏好', noProjectMessage: '请先打开项目。' },
      ), '角色字幕偏好更新失败。');
      return;
    }
    report(
      'style',
      () =>
        editorProjectStore.editProject(
          (current) => subtitleStyleService.update(current, dialogue.subtitleStyleInherits ? shot.defaultSubtitleStyleId : dialogue.subtitleStyleId, patch),
          { label: 'Edit subtitle style', noProjectMessage: '请先打开项目。' },
        ),
      '字幕样式更新失败。',
    );
  };

  const subtitleStyleControls = subtitleStyle ? (
    <SubtitleStyleControls
      errorMessage={error?.scope === 'style' ? error.message : null}
      onUpdate={updateSubtitleStyle}
      presentation={
        timelinePresentation
          ? 'timeline'
          : propertiesPresentation
            ? 'properties'
            : landscapePresentation
              ? 'landscape'
              : 'inspector'
      }
      style={subtitleStyle}
    />
  ) : null;

  const openAudioTrimEditor = (): void => {
    if (!audioClip || !audioEndRange) return;
    setAudioTrimDurationMs(
      Math.min(
        audioTrimMaximumDurationMs,
        Math.max(1, audioClipDurationMs),
      ),
    );
    setAudioTrimEditorOpen(true);
    setError(null);
  };

  const cancelAudioTrim = (): void => {
    setAudioTrimDurationMs(audioClipDurationMs);
    setAudioTrimEditorOpen(false);
    setError(null);
  };

  const applyAudioTrim = (): void => {
    if (!audioClip || !audioEndRange) return;
    const applied = report(
      'audio',
      () =>
        dialogueStore.resizeBoundAudioEnd(
          dialogue.id,
          audioClip.startMs + audioTrimDurationMs,
        ),
      '配音时长调整失败。',
    );
    if (applied) setAudioTrimEditorOpen(false);
  };

  const autoSpeechControl = timed && character ? (
    <>
    <label className="dialogue-field">
      <span>说话演法</span>
      <select aria-label="说话演法" disabled={readOnly} value={dialogue.speechPerformance ?? 'auto'}
        onChange={({currentTarget}) => report('speaker', () => dialogueStore.update(dialogue.id, { speechPerformance: currentTarget.value === 'auto' ? 'auto' : SpeechPerformanceSchema.parse(currentTarget.value) }), '演法设置失败。')}>
        <option value="auto">自动</option>
        {SpeechPerformanceSchema.options.map(value => <option key={value} value={value}>{SPEECH_PERFORMANCE_LABELS[value]}</option>)}
      </select>
    </label>
    <label className="dialogue-field">
      <span>{dialogue.voiceContext === 'thought' || dialogue.speechPerformance === 'thought' || dialogue.speechPerformance === 'offscreen' ? '自动说话表现（心声/画外不自动开口）' : '自动说话表现'}</span>
      <input type="checkbox" checked={!isAutomaticSpeechDisabled(dialogue)}
        disabled={readOnly || dialogue.voiceContext === 'thought' || dialogue.speechPerformance === 'thought' || dialogue.speechPerformance === 'offscreen'}
        onChange={({ currentTarget }) => {
          const autoSpeechDisabled = !currentTarget.checked;
          report('speaker', () => dialogueStore.update(dialogue.id, { autoSpeechDisabled }), '说话表现设置失败。');
        }} />
    </label>
    </>
  ) : null;

  const mouthPoseDraftControl = snapshot && shot && timed ? <>
    {(audioClip || dialogue.voiceSplice) && <DialogueVoiceSpliceControls
      key={JSON.stringify([shot.id, dialogue.id, snapshot.revision])} snapshot={snapshot} shot={shot} dialogue={dialogue} canEdit={() => !readOnly && isCurrentDockedTarget() &&
        (!timelinePresentation || dialogueSelectionStore.getSelectedDialogueId() === dialogue.id)} />}
    <MouthPoseDraftControl
    key={JSON.stringify([shot.id, dialogue.id, audioClip?.id, audioClip?.assetId,
      audioClip?.startMs ?? dialogue.startMs, audioClip?.endMs ?? dialogue.endMs, audioClip?.offsetMs])}
    snapshot={snapshot} shot={shot} dialogue={dialogue} /></> : null;
  const preparedVoiceControl = !timed && audioAssets.some(isAudioAssetReady) ? (
    <DialoguePreparedAudioPicker assets={audioAssets.filter(isAudioAssetReady)} assetId={dialogue.preparedAudio?.assetId}
      onSelect={(assetId) => report('audio', () => dialogueStore.prepareVoice(dialogue.id, assetId ? { assetId } : null),
        '待安排配音设置失败。')} />
  ) : null;
  const fitVoiceControl = audioClip ? (
    <div className="dialogue-voice-duration-tools">
      <button type="button" className="dialogue-secondary-action"
        onClick={() => report('audio', () => dialogueStore.fitVoice(dialogue.id), '无法按配音重新适配。')}>
        {dialogue.audioDurationMode === 'auto' ? '重新适配配音时长' : '按配音适配时长'}
      </button>
      {dialogue.audioDurationMode === 'auto' && <button type="button" className="dialogue-secondary-action"
        onClick={() => report('audio', () => dialogueStore.update(dialogue.id, { audioDurationMode: 'manual' }), '无法保留手动时长。')}>
        保持对白时长
      </button>}
    </div>
  ) : null;
  const voiceWindowControl = audioClip ? (
    <details key={JSON.stringify([shot.id, dialogue.id, audioClip.id, audioClip.startMs, audioClip.endMs, audioClip.offsetMs])}>
      <summary>配音位置与裁切</summary>
      <form onSubmit={(event) => {
        event.preventDefault();
        const draft = new FormData(event.currentTarget);
        report('audio', () => dialogueStore.editBoundAudio({
          dialogueId: dialogue.id,
          startMs: parseSecondsToMilliseconds(String(draft.get('start') ?? ''), '播放起点'),
          sourceStartMs: parseSecondsToMilliseconds(String(draft.get('sourceStart') ?? ''), '源起点'),
          sourceEndMs: parseSecondsToMilliseconds(String(draft.get('sourceEnd') ?? ''), '源终点'),
        }), '无法调整配音位置与裁切。');
      }}>
        <label className="dialogue-field">播放起点（秒）
          <input name="start" type="number" min="0" step="0.001" required defaultValue={audioClip.startMs / 1000} />
        </label>
        <label className="dialogue-field">源起点（秒）
          <input name="sourceStart" type="number" min="0" step="0.001" required defaultValue={audioClip.offsetMs / 1000} />
        </label>
        <label className="dialogue-field">源终点（秒）
          <input name="sourceEnd" type="number" min="0.001" step="0.001" required
            defaultValue={(audioClip.offsetMs + audioClip.endMs - audioClip.startMs) / 1000} />
        </label>
        <button type="submit" className="dialogue-secondary-action">应用配音范围</button>
      </form>
      {!readOnly && snapshot && audioAsset?.sha256 && canTrimBoundAudioEdges(shot, dialogue.id) && <DialogueEdgeTrimControl
        key={JSON.stringify([snapshot.revision, audioAsset.sha256, audioClip.id, audioClip.startMs, audioClip.endMs, audioClip.offsetMs])}
        projectRoot={snapshot.projectRoot} asset={audioAsset} clip={audioClip}
        isCurrent={() => editorProjectStore.getSnapshot() === snapshot &&
          editorProjectStore.getProjectInstanceId() === instance && shotStore.getCurrentShotId() === shot.id &&
          isCurrentDockedTarget()}
        apply={crop => {
          if (!report('audio', () => dialogueStore.trimBoundAudioEdges({ dialogueId: dialogue.id, ...crop }), '无法应用首尾裁切。')) throw Error('无法应用首尾裁切。');
        }} />}
      {snapshot && audioAsset?.sha256 && canMixIndependentRecording(shot, dialogue) && <DialogueRecordingMixControl
        key={JSON.stringify([instance, snapshot.revision, shot.id, dialogue.id, audioClip.id])}
        snapshot={snapshot} clip={audioClip} suspended={readOnly}
        isCurrent={() => editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance &&
          shotStore.getCurrentShotId() === shot.id && isCurrentDockedTarget() &&
          (!timelinePresentation || dialogueSelectionStore.getSelectedDialogueId() === dialogue.id)}
        apply={mix => { report('audio', () => dialogueStore.mixBoundRecording(dialogue.id, mix), '无法调整对白混音。'); }} />}
    </details>
  ) : null;
  // Audition uses the existing bounded project-source reader/player. It never
  // writes a binding: the existing source button below remains the only edit.
  const currentAudition = sourceAudition && audioPickerOpen && !readOnly && !dialogue.voiceSplice && sourceAudition.snapshot === snapshot &&
    sourceAudition.instance === instance && sourceAudition.shotId === shot.id && sourceAudition.dialogueId === dialogue.id
    ? sourceAudition : undefined;
  const auditionSource = (asset: AudioAsset) => {
    if (!snapshot || !asset.sha256 || !isAudioAssetReady(asset) || readOnly || dialogue.voiceSplice ||
        editorProjectStore.getSnapshot() !== snapshot || shotStore.getCurrentShotId() !== shot.id || !isCurrentDockedTarget()) return;
    const clip = audioClip?.assetId === asset.id ? audioClip : undefined;
    const startMs = clip?.offsetMs ?? 0;
    const endMs = clip ? startMs + clip.endMs - clip.startMs : asset.durationMs!;
    if (startMs < 0 || endMs <= startMs || endMs > asset.durationMs!) return;
    setSourceAudition({ snapshot, instance, shotId: shot.id, dialogueId: dialogue.id, assetId: asset.id,
      sha256: asset.sha256, name: asset.name, startMs, endMs });
  };
  const sourceKey = (assetId: string, sha256: string) => JSON.stringify([instance, assetId, sha256]);
  const audioBindingControl = timed ? dialogue.voiceSplice ? (
    <div className="dialogue-audio-state is-bound" data-audio-bound="true">
      <div className="dialogue-audio-source-card" data-testid="dialogue-inspector-audio-summary">
        <strong>分段配音 · {dialogue.voiceSplice.clips.length} 段</strong>
        <span>通过「局部换录与原速比较」核对；整句换用前先恢复原录音。</span>
      </div>
    </div>
  ) : (
    <div
      className={`dialogue-audio-state${audioClip ? ' is-bound' : ' is-empty'}`}
      data-audio-bound={String(Boolean(audioClip))}
    >
      {audioClip ? (
        <div
          className="dialogue-audio-source-card"
          data-testid="dialogue-inspector-audio-summary"
        >
          <strong>{audioAsset?.name ?? audioClip.name}</strong>
          {!audioTrimEditorOpen ? (
            <span>
              音频{' '}
              <time dateTime={`PT${audioClipDurationMs / 1000}S`}>
                {formatHumanAudioDuration(audioClipDurationMs)}
              </time>
            </span>
          ) : null}
        </div>
      ) : null}
      {audioTrimEditorOpen && audioClip && audioAsset && audioEndRange ? (
        <div
          className="dialogue-audio-duration-editor"
          data-testid="dialogue-inspector-audio-duration-editor"
        >
          <dl className="dialogue-audio-duration-facts">
            <div>
              <dt>片段时长</dt>
              <dd>
                <output data-testid="dialogue-inspector-audio-duration-draft">
                  {formatTimecode(audioTrimDurationMs)}
                </output>
              </dd>
            </div>
            <div>
              <dt>可用原音频</dt>
              <dd>
                <time>{formatTimecode(sourceAvailableDurationMs)}</time>
              </dd>
            </div>
          </dl>
          <label className="dialogue-audio-duration-slider">
            <span>调整片段时长</span>
            <input
              aria-label="配音片段时长"
              aria-valuetext={formatTimecode(audioTrimDurationMs)}
              data-testid="dialogue-inspector-audio-duration-input"
              max={audioTrimMaximumDurationMs}
              min={1}
              onChange={(event) =>
                setAudioTrimDurationMs(Number(event.target.value))
              }
              step={1}
              type="range"
              value={audioTrimDurationMs}
            />
          </label>
          <div className="dialogue-audio-duration-range" aria-hidden="true">
            <span>{formatTimecode(1)}</span>
            <span>当前上限 {formatTimecode(audioTrimMaximumDurationMs)}</span>
          </div>
          <div className="dialogue-audio-duration-actions">
            <button
              data-testid="dialogue-inspector-audio-duration-restore"
              onClick={() =>
                setAudioTrimDurationMs(audioTrimMaximumDurationMs)
              }
              type="button"
            >
              恢复可用长度
            </button>
            <button
              data-testid="dialogue-inspector-audio-duration-cancel"
              onClick={cancelAudioTrim}
              type="button"
            >
              取消
            </button>
            <button
              className="is-primary"
              data-testid="dialogue-inspector-audio-duration-apply"
              disabled={audioTrimDurationMs === audioClipDurationMs}
              onClick={applyAudioTrim}
              type="button"
            >
              应用
            </button>
          </div>
        </div>
      ) : (
        <div className="dialogue-audio-actions">
          <button
            aria-label={audioClip ? '更换配音' : '选择配音'}
            aria-expanded={audioPickerOpen}
            aria-controls={`dialogue-audio-options-${dialogue.id}`}
            className="dialogue-audio-select-action"
            data-testid="dialogue-inspector-audio"
            disabled={audioAssets.length === 0 || readOnly}
            ref={audioPickerTriggerRef}
            onClick={() => {
              setSourceAudition(undefined);
              setAudioPickerOpen((open) => !open);
            }}
            type="button"
          >
            {audioAssets.length === 0
                ? '当前项目没有可用配音'
                : audioClip
                  ? '更换配音'
                  : '选择配音'}
          </button>
          {audioClip ? (
            <>
              <button
                className="dialogue-audio-trim-action"
                data-testid="dialogue-inspector-audio-trim"
                disabled={!audioEndRange}
                onClick={openAudioTrimEditor}
                type="button"
              >
                调整时长
              </button>
              <button
                className="dialogue-audio-unbind"
                data-testid="dialogue-inspector-audio-unbind"
                onClick={() =>
                  report(
                    'audio',
                    () => dialogueStore.unbindAudio(dialogue.id),
                    '移除配音失败。',
                  )
                }
                type="button"
              >
                移除配音
              </button>
            </>
          ) : null}
          {audioPickerOpen ? (
            <div
              aria-label="配音素材"
              className="dialogue-audio-options"
              data-testid="dialogue-inspector-audio-options"
              id={`dialogue-audio-options-${dialogue.id}`}
              ref={audioPickerOptionsRef}
              role="group"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                setSourceAudition(undefined);
                setAudioPickerOpen(false);
                audioPickerTriggerRef.current?.focus();
              }}
            >
              {audioAssets.map((asset) => {
                const ready =
                  asset.durationMs !== undefined &&
                  asset.durationMs > 0 &&
                  asset.metadata?.status !== 'error';
                const supported = Boolean(asset.sha256 && (asset.mimeType === 'audio/wav' || asset.mimeType === 'audio/mpeg'));
                const failed = Boolean(asset.sha256 && failedAuditionSources.has(sourceKey(asset.id, asset.sha256)));
                return (
                  <div className="dialogue-audio-option-row" key={asset.id}>
                    <button
                      aria-pressed={audioClip?.assetId === asset.id}
                      className="dialogue-audio-option"
                      data-asset-id={asset.id}
                      data-testid="dialogue-inspector-audio-option"
                      disabled={!ready || readOnly || failed}
                      onClick={async event => {
                        if (readOnly || failed || dialogue.voiceSplice || editorProjectStore.getSnapshot() !== snapshot ||
                            shotStore.getCurrentShotId() !== shot.id || !isCurrentDockedTarget()) return;
                        const button = event.currentTarget;
                        try {
                          const pending = dialogueStore.bindAudio(dialogue.id, asset.id,
                            () => button.isConnected && !button.disabled && isCurrentDockedTarget());
                          if (pending) await pending;
                          setError(null);
                          setSourceAudition(undefined);
                          setAudioPickerOpen(false);
                          audioPickerTriggerRef.current?.focus();
                        } catch (error) {
                          if (button.isConnected && isCurrentDockedTarget())
                            setError({ scope: 'audio', message: error instanceof Error ? error.message : '配音绑定失败。' });
                        }
                      }}
                      type="button"
                    >
                      <strong>{asset.name}</strong>
                      <span>
                        {failed ? '试听失败 · 请重试' : ready
                          ? '可用'
                          : asset.metadata?.status === 'error'
                            ? '不可用'
                            : '尚未准备好'}
                        {asset.durationMs !== undefined
                          ? ` · ${formatTimecode(asset.durationMs)}`
                          : null}
                        {ready && (audioClip?.assetId === asset.id ? ' · 当前配音' : !failed && ' · 换用')}
                      </span>
                    </button>
                    <IconButton variant="secondary" aria-label={`试听${asset.name}`}
                      title={supported ? `试听${asset.name}` : '此素材暂无可核对的 WAV/MP3 源'}
                      disabled={!ready || !supported || readOnly}
                      icon={<DecorativeIcon icon={Play} size={14} />} onClick={() => auditionSource(asset)} />
                  </div>
                );
              })}
            </div>
          ) : null}
          {currentAudition && <div className="dialogue-audio-audition" onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            setSourceAudition(undefined);
            audioPickerTriggerRef.current?.focus();
          }}>
            <AssetAudioPreview key={JSON.stringify([currentAudition.assetId, currentAudition.sha256, currentAudition.startMs, currentAudition.endMs])}
              projectRoot={currentAudition.snapshot.projectRoot} assetId={currentAudition.assetId}
              sha256={currentAudition.sha256} name={currentAudition.name} startMs={currentAudition.startMs}
              endMs={currentAudition.endMs} onSourceCheck={available => {
                // Keep only local evidence for this exact version. A new source
                // version is independent; a successful retry clears its failure.
                if (editorProjectStore.getSnapshot() !== currentAudition.snapshot ||
                    editorProjectStore.getProjectInstanceId() !== currentAudition.instance ||
                    shotStore.getCurrentShotId() !== currentAudition.shotId || !isCurrentDockedTarget()) return;
                const key = sourceKey(currentAudition.assetId, currentAudition.sha256);
                setFailedAuditionSources(previous => {
                  if (previous.has(key) === !available) return previous;
                  const next = new Set(previous);
                  if (available) next.delete(key); else next.add(key);
                  return next;
                });
              }} onClose={() => setSourceAudition(value => value === currentAudition ? undefined : value)} />
          </div>}
        </div>
      )}
      {unavailableAudioCount > 0 ? (
        <small data-testid="dialogue-inspector-audio-unavailable">
          {unavailableAudioCount} 段配音尚未准备好。
        </small>
      ) : null}
      {error?.scope === 'audio' ? (
        <p
          className="dialogue-editor-error"
          data-error-scope="audio"
          data-testid="dialogue-editor-error"
          role="alert"
        >
          {error.message}
        </p>
      ) : null}
    </div>
  ) : (
    <p
      className="dialogue-properties-untimed-audio"
      data-testid="dialogue-inspector-untimed-audio"
    >
      安排到时间轴后即可添加配音。
    </p>
  );

  const commitText = (): void => {
    focusedRef.current = false;
    if (!isCurrentDockedTarget()) return;
    if (docked) {
      const live = editorProjectStore.getSnapshot()?.project.shots.find(candidate => candidate.id === shot.id)
        ?.dialogues.find(candidate => candidate.id === dialogue.id);
      if (live?.text !== dialogue.text) return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setText(dialogue.text);
      setError({ scope: 'text', message: '对白文本不能为空。' });
      return;
    }
    if (trimmed !== dialogue.text) {
      report(
        'text',
        () => dialogueStore.update(dialogue.id, { text: trimmed }),
        '对白文本无效。',
      );
    } else {
      setText(dialogue.text);
    }
  };

  const commitLegacyTiming = (): void => {
    let timing: { startMs: number; endMs: number };
    try {
      timing = normalizeLegacyManualDialogueTiming(
        startMs,
        endMs,
        shot.durationMs,
      );
    } catch (nextError) {
      setError(
        {
          scope: 'timing',
          message:
            nextError instanceof Error
              ? nextError.message
              : '开始和结束时间必须是整数毫秒。',
        },
      );
      return;
    }
    report(
      'timing',
      () => {
        dialogueStore.setTiming(
          dialogue.id,
          timing.startMs,
          timing.endMs,
        );
        setStartMs(String(timing.startMs));
        setEndMs(String(timing.endMs));
      },
      '对白时间段无效。',
    );
  };

  const commitTiming = (): void => {
    let timing: { startMs: number; endMs: number };
    try {
      timing = normalizeManualDialogueTiming(
        startSeconds,
        durationSeconds,
        shot.durationMs,
      );
    } catch (nextError) {
      setError({
        scope: 'timing',
        message:
          nextError instanceof Error
            ? nextError.message
            : '开始时间和时长必须是有效的秒数。',
      });
      return;
    }
    report(
      'timing',
      () => {
        dialogueStore.setTiming(
          dialogue.id,
          timing.startMs,
          timing.endMs,
        );
        setStartSeconds(millisecondsToSeconds(timing.startMs));
        setDurationSeconds(
          millisecondsToSeconds(timing.endMs - timing.startMs),
        );
      },
      '对白时间段无效。',
    );
  };

  const timingInputValid = [startMs, endMs].every((value) => {
    if (value.trim() === '') return false;
    const raw = Number(value);
    return Number.isFinite(raw) && Number.isInteger(raw);
  });

  const parseSecondsDraft = (value: string): number | null => {
    if (value.trim() === '') return null;
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return null;
    const milliseconds = Math.round(seconds * 1_000);
    return Number.isSafeInteger(milliseconds) ? milliseconds : null;
  };
  const draftStartMs = parseSecondsDraft(startSeconds);
  const draftDurationMs = parseSecondsDraft(durationSeconds);
  const draftEndMs =
    draftStartMs !== null &&
    draftDurationMs !== null &&
    Number.isSafeInteger(draftStartMs + draftDurationMs)
      ? draftStartMs + draftDurationMs
      : null;
  // Keep these readable aliases for the existing presentation markup; they
  // now intentionally contain seconds, not legacy timecode strings.
  const draftStartTimecode =
    draftStartMs === null ? '—' : millisecondsToSeconds(draftStartMs);
  const draftDurationTimecode =
    draftDurationMs === null ? '—' : millisecondsToSeconds(draftDurationMs);
  const draftEndTimecode =
    draftEndMs === null ? '—' : millisecondsToSeconds(draftEndMs);

  if (timelinePresentation) {
    return (
      <div
        className="dialogue-inspector dialogue-inspector-timeline dialogue-timed-editor"
        data-dialogue-id={dialogue.id}
        data-timed-editor-layout="two-column"
        data-testid="dialogue-inspector"
      >
        <header
          aria-live="polite"
          className="timeline-subtitle-selection"
          data-selection-state="dialogue"
          data-testid="right-inspector-selection"
        >
          <div className="timeline-subtitle-selection-identity">
            {character ? (
              <CharacterAvatar
                character={character}
                className="dialogue-selection-avatar"
                onThumbnailError={onCharacterThumbnailError}
                thumbnail={
                  characterThumbnails[
                    getCharacterAvatarAssetId(character) ?? ''
                  ]
                }
              />
            ) : null}
            <p className="eyebrow">当前字幕</p>
            <strong data-testid="dialogue-inspector-speaker-name">
              {speakerName}
            </strong>
          </div>
          <span
            className="timeline-subtitle-selection-status"
            data-testid="right-inspector-selection-message"
            data-timed={String(timed)}
          >
            <span aria-hidden="true">✓</span> {timed ? '已定时' : '未定时'}
          </span>
        </header>

        <section
          className="dialogue-inspector-section dialogue-timed-copy-section"
          data-testid="dialogue-inspector-copy-section"
        >
          <h3>台词</h3>
          <label className="dialogue-field">
            <span>内容</span>
            <textarea
              aria-label="台词内容"
              className="dialogue-timed-textarea"
              data-testid="dialogue-inspector-text"
              value={text}
              rows={3}
              onChange={(event) => setText(event.target.value)}
              onFocus={() => {
                focusedRef.current = true;
              }}
              onBlur={commitText}
            />
          </label>
          {subtitleWarning ? (
            <p
              className="dialogue-editor-error"
              data-testid="dialogue-subtitle-warning"
              role="status"
            >
              {subtitleWarning}
            </p>
          ) : null}
          {error?.scope === 'text' ? (
            <p
              className="dialogue-editor-error"
              data-error-scope="text"
              data-testid="dialogue-editor-error"
              role="alert"
            >
              {error.message}
            </p>
          ) : null}
        </section>

        {subtitleVisibilityControl}
        {subtitleTimingControl}
        {subtitlePlacement}
        {subtitleStyleScope}
        {subtitleStyleControls}

        <section
          className="dialogue-inspector-section dialogue-timed-timing-section"
          data-testid="dialogue-inspector-time-section"
        >
          <h3>时间</h3>
          {timed ? (
            <>
              <div className="dialogue-timing-fields">
                <label className="dialogue-field">
                  <span className="dialogue-timing-label">
                    开始{' '}
                    <time
                      data-testid="dialogue-inspector-start-readable"
                      dateTime={
                        'PT' + Math.max(0, dialogue.startMs) / 1000 + 'S'
                      }
                    >
                      {formatTimecode(dialogue.startMs)}
                    </time>
                  </span>
                  <span className="dialogue-timing-input">
                    <input
                      aria-label="开始时间（毫秒）"
                      className="dialogue-timed-time-input"
                      data-display-time={formatTimecode(dialogue.startMs)}
                      data-testid="dialogue-inspector-start"
                      inputMode="numeric"
                      min={0}
                      onChange={(event) => setStartMs(event.target.value)}
                      type="number"
                      value={startMs}
                    />
                    <span aria-hidden="true">ms</span>
                  </span>
                </label>
                <label className="dialogue-field">
                  <span className="dialogue-timing-label">
                    结束{' '}
                    <time
                      data-testid="dialogue-inspector-end-readable"
                      dateTime={'PT' + Math.max(0, dialogue.endMs) / 1000 + 'S'}
                    >
                      {formatTimecode(dialogue.endMs)}
                    </time>
                  </span>
                  <span className="dialogue-timing-input">
                    <input
                      aria-label="结束时间（毫秒）"
                      className="dialogue-timed-time-input"
                      data-display-time={formatTimecode(dialogue.endMs)}
                      data-testid="dialogue-inspector-end"
                      inputMode="numeric"
                      min={0}
                      onChange={(event) => setEndMs(event.target.value)}
                      type="number"
                      value={endMs}
                    />
                    <span aria-hidden="true">ms</span>
                  </span>
                </label>
              </div>
              <div className="dialogue-timing-footer">
                <p
                  className="dialogue-point-time"
                  data-duration-ms={Math.max(
                    0,
                    dialogue.endMs - dialogue.startMs,
                  )}
                  data-testid="dialogue-inspector-timing-summary"
                >
                  <span>持续</span>{' '}
                  <time
                    dateTime={
                      'PT' +
                      Math.max(0, dialogue.endMs - dialogue.startMs) / 1000 +
                      'S'
                    }
                  >
                    {formatTimecode(dialogue.endMs - dialogue.startMs)}
                  </time>
                </p>
                <button
                  className="dialogue-timeline-apply-timing dialogue-timed-apply-timing"
                  data-testid="dialogue-inspector-apply-timing"
                  disabled={!timingInputValid}
                  onClick={commitLegacyTiming}
                  type="button"
                >
                  应用时间
                </button>
              </div>
              {error?.scope === 'timing' ? (
                <p
                  className="dialogue-editor-error"
                  data-error-scope="timing"
                  data-testid="dialogue-editor-error"
                  role="alert"
                >
                  {error.message}
                </p>
              ) : null}
            </>
          ) : (
            <button
              className="dialogue-arrange"
              data-testid="dialogue-inspector-arrange"
              onClick={() =>
                report(
                  'timing',
                  () =>
                    dialogueStore.arrange(
                      dialogue.id,
                      integerFrameSpanMs(),
                    ),
                  '未定时对白安排失败。',
                )
              }
              type="button"
            >
              快速安排
            </button>
          )}
          {!timed ? (
            <p className="dialogue-point-time">
              安排后即会在时间轴产生显示窗口。
            </p>
          ) : null}
        </section>

        <section
          className="dialogue-inspector-section dialogue-inspector-speaker-section dialogue-timed-speaker-section"
          data-testid="dialogue-inspector-speaker-section"
        >
          <h3>角色</h3>
          <label className="dialogue-field">
            <span>角色</span>
            <DialogueSpeakerControl
              ariaLabel="字幕角色"
              characters={characters}
              className="dialogue-timed-speaker-select"
              defaultOpen
              narrator={narratorSpeaker}
              onSelectCharacter={(characterId) => {
                report(
                  'speaker',
                  () =>
                    dialogueStore.update(dialogue.id, {
                      characterId,
                    }),
                  '角色无效。',
                );
              }}
              onSelectNarrator={() => {
                report(
                  'speaker',
                  () =>
                    dialogueStore.update(dialogue.id, {
                      speakerType: 'narrator',
                    }),
                  '旁白设置失败。',
                );
              }}
              onThumbnailError={onCharacterThumbnailError}
              selectedCharacterId={dialogue.characterId ?? null}
              selectedLabel="当前说话人"
              testId="dialogue-inspector-speaker"
              thumbnails={characterThumbnails}
            />
          </label>
          {speakerInstanceControl}
          {voiceProfileControl}
          {error?.scope === 'speaker' ? (
            <p
              className="dialogue-editor-error"
              data-error-scope="speaker"
              data-testid="dialogue-editor-error"
              role="alert"
            >
              {error.message}
            </p>
          ) : null}
        </section>

        <section
          className="dialogue-inspector-section dialogue-inspector-audio-section dialogue-timed-audio-section"
          data-testid="dialogue-inspector-audio-section"
        >
          <h3>配音</h3>
          {audioSummary ? (
            <p data-testid="dialogue-inspector-audio-summary">
              {audioSummary}
            </p>
          ) : null}
          {fitVoiceControl}
          {voiceWindowControl}
          {autoSpeechControl}
          {mouthPoseDraftControl}
        </section>

        {timed && snapshot && shot && !readOnly && <DialogueAnchors key={dialogue.id} project={snapshot.project} shot={shot} dialogueId={dialogue.id} />}
        <div className="dialogue-inspector-actions dialogue-timed-actions">
          {timed && <button type="button" onClick={() => dialogueStore.duplicate(dialogue.id)}>复制对白</button>}
          <button
            aria-label={`删除字幕：${speakerName}：${dialogue.text}`}
            type="button"
            className="dialogue-delete dialogue-timed-delete"
            data-testid="dialogue-inspector-delete"
            onClick={() => dialogueStore.remove(dialogue.id)}
          >
            删除字幕
          </button>
        </div>
      </div>
    );
  }

  if (propertiesPresentation) {
    return (
      <div
        className="dialogue-inspector dialogue-inspector-properties"
        data-dialogue-id={dialogue.id}
        data-testid="dialogue-inspector"
      >
        <section
          aria-label="编辑字幕"
          className="dialogue-properties-section dialogue-properties-header dialogue-properties-identity-editor dialogue-properties-copy-section"
          data-testid="dialogue-properties-header"
        >
          <div
            className="dialogue-properties-section-heading dialogue-properties-identity-row"
            data-testid="dialogue-inspector-copy-section"
          >
            <DecorativeIcon icon={MessageSquareText} size={18} />
            <div className="dialogue-properties-identity-copy">
              <h3
                className="dialogue-properties-identity"
                data-testid="dialogue-properties-identity"
              >
                字幕内容
              </h3>
            </div>
            {!timed ? <span className="dialogue-properties-status">待安排</span> : null}
          </div>
          <textarea
            aria-label="台词内容"
            className="dialogue-properties-inline-text"
            data-testid="dialogue-inspector-text"
            value={text}
            rows={2}
            onChange={(event) => setText(event.target.value)}
            onFocus={() => {
              focusedRef.current = true;
            }}
            onBlur={commitText}
          />
        </section>
        <div className="dialogue-properties-inline-feedback">
          {subtitleWarning ? (
            <p
              className="dialogue-editor-error"
              data-testid="dialogue-subtitle-warning"
              role="status"
            >
              {subtitleWarning}
            </p>
          ) : null}
          {error?.scope === 'text' ? (
            <p
              className="dialogue-editor-error"
              data-error-scope="text"
              data-testid="dialogue-editor-error"
              role="alert"
            >
              {error.message}
            </p>
          ) : null}
        </div>

        {subtitleVisibilityControl}
        {subtitleTimingControl}
        {subtitlePlacement}
        {subtitleStyleScope}
        {subtitleStyleControls}

        <section
          className="dialogue-properties-section dialogue-properties-time-section"
          data-testid="dialogue-inspector-time-section"
        >
          <div className="dialogue-properties-section-heading">
            <DecorativeIcon icon={Clock3} size={18} />
            <h3>时间</h3>
            {timed ? (
              <button
                className="dialogue-properties-apply-timing"
                data-testid="dialogue-inspector-apply-timing"
                onClick={commitTiming}
                type="button"
              >
                应用
              </button>
            ) : null}
          </div>
          {timed ? (
            <>
              <div className="dialogue-compact-timing-grid">
                <label className="dialogue-compact-time-cell">
                  <span>开始（秒）</span>
                  <span className="dialogue-compact-time-value dialogue-compact-time-editable">
                    <output hidden data-testid="dialogue-inspector-start-readable">
                      {draftStartTimecode}
                    </output>
                    <input
                      className="dialogue-timing-seconds-input"
                      aria-label="开始（秒）"
                      aria-invalid={draftStartMs === null}
                      aria-valuetext={draftStartTimecode}
                      data-display-time={draftStartTimecode}
                      data-persisted-timecode={formatTimecode(dialogue.startMs)}
                      data-testid="dialogue-inspector-start"
                      inputMode="decimal"
                      onChange={(event) => {
                        setStartSeconds(event.target.value);
                        setError((current) =>
                          current?.scope === 'timing' ? null : current,
                        );
                      }}
                      onClick={(event) => event.currentTarget.select()}
                      onFocus={(event) => event.currentTarget.select()}
                      type="text"
                      value={startSeconds}
                    />
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                  </span>
                </label>
                <label className="dialogue-compact-time-cell">
                  <span>时长（秒）</span>
                  <span className="dialogue-compact-time-value dialogue-compact-time-editable">
                    <output hidden data-testid="dialogue-inspector-duration-readable">
                      {draftDurationTimecode}
                    </output>
                    <input
                      className="dialogue-timing-seconds-input"
                      aria-label="时长（秒）"
                      aria-invalid={draftDurationMs === null}
                      aria-valuetext={draftDurationTimecode}
                      data-display-time={draftDurationTimecode}
                      data-testid="dialogue-inspector-duration"
                      inputMode="decimal"
                      onChange={(event) => {
                        setDurationSeconds(event.target.value);
                        setError((current) =>
                          current?.scope === 'timing' ? null : current,
                        );
                      }}
                      onClick={(event) => event.currentTarget.select()}
                      onFocus={(event) => event.currentTarget.select()}
                      type="text"
                      value={durationSeconds}
                    />
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                  </span>
                </label>
                <div
                  className="dialogue-compact-time-cell is-derived"
                  data-duration-ms={draftDurationMs ?? ''}
                  data-testid="dialogue-inspector-timing-summary"
                >
                  <span>结束</span>
                  <span
                    className="dialogue-compact-time-value dialogue-compact-time-derived"
                    data-read-only="true"
                    data-testid="dialogue-inspector-end"
                  >
                    <output
                      aria-label="结束"
                      aria-readonly="true"
                      aria-valuetext={draftEndTimecode}
                      data-display-time={draftEndTimecode}
                      data-persisted-timecode={formatTimecode(dialogue.endMs)}
                      data-testid="dialogue-inspector-end-readable"
                    >
                      {draftEndTimecode}
                    </output>
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                    <span className="dialogue-time-auto-badge">自动计算</span>
                  </span>
                </div>
              </div>
              {error?.scope === 'timing' ? (
                <p
                  className="dialogue-editor-error"
                  data-error-scope="timing"
                  data-testid="dialogue-editor-error"
                  role="alert"
                >
                  {error.message}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <button
                className="dialogue-properties-arrange"
                data-testid="dialogue-inspector-arrange"
                onClick={() =>
                  report(
                    'timing',
                    () =>
                      dialogueStore.arrange(
                        dialogue.id,
                        integerFrameSpanMs(),
                      ),
                    '未定时对白安排失败。',
                  )
                }
                type="button"
              >
                快速安排
              </button>
              <p className="dialogue-point-time">
                安排后即会在时间轴产生显示窗口。
              </p>
            </>
          )}
        </section>

        <section
          className="dialogue-properties-section dialogue-properties-speaker-section"
          data-testid="dialogue-inspector-speaker-section"
        >
          <div className="dialogue-properties-section-heading">
            <DecorativeIcon icon={UserRound} size={18} />
            <h3>角色</h3>
          </div>
          <DialogueSpeakerControl
            ariaLabel="字幕角色"
            characters={characters}
            defaultOpen
            narrator={narratorSpeaker}
            onSelectCharacter={(characterId) => {
              report(
                'speaker',
                () =>
                  dialogueStore.update(dialogue.id, {
                    characterId,
                  }),
                '角色无效。',
              );
            }}
            onSelectNarrator={() => {
              report(
                'speaker',
                () =>
                  dialogueStore.update(dialogue.id, {
                    speakerType: 'narrator',
                  }),
                '旁白设置失败。',
              );
            }}
            onThumbnailError={onCharacterThumbnailError}
            selectedCharacterId={dialogue.characterId ?? null}
            selectedLabel="当前绑定"
            showDefaultExpression={false}
            testId="dialogue-inspector-speaker"
            thumbnails={characterThumbnails}
          />
          {speakerInstanceControl}
          {voiceProfileControl}
          {error?.scope === 'speaker' ? (
            <p className="dialogue-editor-error" role="alert">
              {error.message}
            </p>
          ) : null}
        </section>

        <section
          className="dialogue-properties-section dialogue-properties-audio-section"
          data-testid="dialogue-inspector-audio-section"
        >
          <div className="dialogue-properties-section-heading">
            <DecorativeIcon icon={Volume2} size={18} />
            <h3>配音</h3>
          </div>
          {preparedVoiceControl}
          {audioBindingControl}
          {fitVoiceControl}
          {voiceWindowControl}
          {autoSpeechControl}
          {mouthPoseDraftControl}
        </section>

        {timed && snapshot && shot && !readOnly && <DialogueAnchors key={dialogue.id} project={snapshot.project} shot={shot} dialogueId={dialogue.id} />}
        <div className="dialogue-properties-actions">
          <button
            aria-label={`删除字幕：${speakerName}：${dialogue.text}`}
            className="dialogue-delete"
            data-testid="dialogue-inspector-delete"
            onClick={() => dialogueStore.remove(dialogue.id)}
            type="button"
          >
            <span className="ui-icon-label">
              <DecorativeIcon icon={Trash2} size={16} />
              <span>删除字幕</span>
            </span>
          </button>
        </div>
      </div>
    );
  }

  if (landscapePresentation) {
    const SecondarySection = docked ? 'details' : 'section';
    const SecondaryHeading = docked ? 'summary' : 'div';
    return (
      <div
        ref={panelRef}
        data-docked={docked || undefined}
        inert={readOnly || undefined}
        className="dialogue-inspector dialogue-inspector-landscape dialogue-inspector-landscape-properties"
        data-dialogue-id={dialogue.id}
        data-testid="dialogue-inspector"
      >
        <section
          aria-label="编辑字幕"
          className="dialogue-properties-section dialogue-properties-header dialogue-properties-identity-editor dialogue-landscape-properties-copy-section dialogue-landscape-properties-identity-editor"
          data-testid="dialogue-properties-header"
        >
          <div
            className="dialogue-properties-section-heading dialogue-properties-identity-row dialogue-landscape-properties-identity-row"
            data-testid="dialogue-inspector-copy-section"
          >
            <DecorativeIcon icon={MessageSquareText} size={18} />
            <div className="dialogue-properties-identity-copy">
              <h3
                className="dialogue-properties-identity"
                data-testid="dialogue-properties-identity"
              >
                字幕内容
              </h3>
            </div>
            {!timed ? <span className="dialogue-properties-status">待安排</span> : null}
          </div>
          <textarea
            aria-label="台词内容"
            className="dialogue-properties-inline-text dialogue-landscape-properties-textarea"
            data-testid="dialogue-inspector-text"
            value={text}
            rows={2}
            onChange={(event) => setText(event.target.value)}
            onFocus={() => {
              focusedRef.current = true;
            }}
            onBlur={commitText}
          />
        </section>
        <div className="dialogue-properties-inline-feedback">
          {subtitleWarning ? (
            <p
              className="dialogue-editor-error"
              data-testid="dialogue-subtitle-warning"
              role="status"
            >
              {subtitleWarning}
            </p>
          ) : null}
          {error?.scope === 'text' ? (
            <p
              className="dialogue-editor-error"
              data-error-scope="text"
              data-testid="dialogue-editor-error"
              role="alert"
            >
              {error.message}
            </p>
          ) : null}
        </div>

        {subtitleVisibilityControl}
        {subtitleTimingControl}
        {subtitlePlacement}
        {subtitleStyleScope}
        {subtitleStyleControls}

        <section
          className="dialogue-properties-section dialogue-landscape-properties-section dialogue-landscape-properties-timing-section"
          data-testid="dialogue-inspector-time-section"
        >
          <div className="dialogue-properties-section-heading">
            <DecorativeIcon icon={Clock3} size={18} />
            <h3>时间</h3>
            {timed ? (
              <button
                className="dialogue-properties-apply-timing"
                data-testid="dialogue-inspector-apply-timing"
                onClick={commitTiming}
                type="button"
              >
                应用
              </button>
            ) : null}
          </div>
          {timed ? (
            <>
              <div className="dialogue-compact-timing-grid">
                <label className="dialogue-compact-time-cell">
                  <span>开始（秒）</span>
                  <span className="dialogue-compact-time-value dialogue-compact-time-editable">
                    <output hidden data-testid="dialogue-inspector-start-readable">
                      {draftStartTimecode}
                    </output>
                    <input
                      className="dialogue-timing-seconds-input"
                      aria-label="开始（秒）"
                      aria-invalid={draftStartMs === null}
                      aria-valuetext={draftStartTimecode}
                      data-testid="dialogue-inspector-start"
                      data-display-time={draftStartTimecode}
                      data-persisted-timecode={formatTimecode(dialogue.startMs)}
                      inputMode="decimal"
                      onChange={(event) => {
                        setStartSeconds(event.target.value);
                        setError((current) =>
                          current?.scope === 'timing' ? null : current,
                        );
                      }}
                      onClick={(event) => event.currentTarget.select()}
                      onFocus={(event) => event.currentTarget.select()}
                      type="text"
                      value={startSeconds}
                    />
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                  </span>
                </label>
                <label className="dialogue-compact-time-cell">
                  <span>时长（秒）</span>
                  <span className="dialogue-compact-time-value dialogue-compact-time-editable">
                    <output hidden data-testid="dialogue-inspector-duration-readable">
                      {draftDurationTimecode}
                    </output>
                    <input
                      className="dialogue-timing-seconds-input"
                      aria-label="时长（秒）"
                      aria-invalid={draftDurationMs === null}
                      aria-valuetext={draftDurationTimecode}
                      data-display-time={draftDurationTimecode}
                      data-testid="dialogue-inspector-duration"
                      inputMode="decimal"
                      onChange={(event) => {
                        setDurationSeconds(event.target.value);
                        setError((current) =>
                          current?.scope === 'timing' ? null : current,
                        );
                      }}
                      onClick={(event) => event.currentTarget.select()}
                      onFocus={(event) => event.currentTarget.select()}
                      type="text"
                      value={durationSeconds}
                    />
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                  </span>
                </label>
                <div
                  className="dialogue-compact-time-cell is-derived"
                  data-duration-ms={Math.max(
                    0,
                    draftDurationMs ?? dialogue.endMs - dialogue.startMs,
                  )}
                  data-testid="dialogue-inspector-timing-summary"
                >
                  <span>结束</span>
                  <span
                    className="dialogue-compact-time-value dialogue-compact-time-derived"
                    data-read-only="true"
                    data-testid="dialogue-inspector-end"
                  >
                    <output
                      aria-label="结束"
                      aria-readonly="true"
                      aria-valuetext={draftEndTimecode}
                      data-display-time={draftEndTimecode}
                      data-persisted-timecode={formatTimecode(dialogue.endMs)}
                      data-testid="dialogue-inspector-end-readable"
                    >
                      {draftEndTimecode}
                    </output>
                    <span aria-hidden="true" className="dialogue-time-unit">
                      秒
                    </span>
                    <span className="dialogue-time-auto-badge">自动计算</span>
                  </span>
                </div>
              </div>
              {error?.scope === 'timing' ? (
                <p
                  className="dialogue-editor-error"
                  data-error-scope="timing"
                  data-testid="dialogue-editor-error"
                  role="alert"
                >
                  {error.message}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <button
                className="dialogue-properties-arrange"
                data-testid="dialogue-inspector-arrange"
                onClick={() =>
                  report(
                    'timing',
                    () =>
                      dialogueStore.arrange(
                        dialogue.id,
                        integerFrameSpanMs(),
                      ),
                    '未定时对白安排失败。',
                  )
                }
                type="button"
              >
                快速安排
              </button>
              <p className="dialogue-point-time">
                安排后即会在时间轴产生显示窗口。
              </p>
            </>
          )}
        </section>

        <SecondarySection
          className="dialogue-properties-section dialogue-landscape-properties-section dialogue-landscape-properties-speaker-section"
          data-testid="dialogue-inspector-speaker-section"
        >
          <SecondaryHeading className="dialogue-properties-section-heading">
            <DecorativeIcon icon={UserRound} size={18} />
            {docked ? <><strong>角色</strong><span className="dialogue-docked-speaker">{speakerName}</span></> : <h3>角色</h3>}
          </SecondaryHeading>
          <label className="dialogue-field">
            <DialogueSpeakerControl
              ariaLabel="字幕角色"
              characters={characters}
              className="dialogue-landscape-properties-speaker-select"
              defaultOpen
              narrator={narratorSpeaker}
              onSelectCharacter={(characterId) => {
                report(
                  'speaker',
                  () =>
                    dialogueStore.update(dialogue.id, {
                      characterId,
                    }),
                  '角色无效。',
                );
              }}
              onSelectNarrator={() => {
                report(
                  'speaker',
                  () =>
                    dialogueStore.update(dialogue.id, {
                      speakerType: 'narrator',
                    }),
                  '旁白设置失败。',
                );
              }}
              onThumbnailError={onCharacterThumbnailError}
              selectedCharacterId={dialogue.characterId ?? null}
              selectedLabel="当前绑定"
              showDefaultExpression={false}
              testId="dialogue-inspector-speaker"
              thumbnails={characterThumbnails}
            />
          </label>
          {speakerInstanceControl}
          {voiceProfileControl}
          {error?.scope === 'speaker' ? (
            <p
              className="dialogue-editor-error"
              data-error-scope="speaker"
              data-testid="dialogue-editor-error"
              role="alert"
            >
              {error.message}
            </p>
          ) : null}
        </SecondarySection>

        <SecondarySection
          className="dialogue-properties-section dialogue-properties-audio-section dialogue-landscape-properties-section dialogue-landscape-properties-audio-section"
          data-testid="dialogue-inspector-audio-section"
          onToggle={event => {
            if (event.target === event.currentTarget && event.currentTarget instanceof HTMLDetailsElement && !event.currentTarget.open) {
              setSourceAudition(undefined);
              setAudioPickerOpen(false);
            }
          }}
        >
          <SecondaryHeading className="dialogue-properties-section-heading">
            <DecorativeIcon icon={Volume2} size={18} />
            {docked ? <strong>配音</strong> : <h3>配音</h3>}
          </SecondaryHeading>
          {preparedVoiceControl}
          {audioBindingControl}
          {fitVoiceControl}
          {voiceWindowControl}
          {autoSpeechControl}
          {mouthPoseDraftControl}
        </SecondarySection>

        {timed && snapshot && shot && !readOnly && <DialogueAnchors key={dialogue.id} project={snapshot.project} shot={shot} dialogueId={dialogue.id} />}
        <div className="dialogue-properties-actions dialogue-landscape-properties-actions">
          <button
            aria-label={`删除字幕：${speakerName}：${dialogue.text}`}
            className="dialogue-delete"
            data-testid="dialogue-inspector-delete"
            onClick={() => { if (isCurrentDockedTarget()) dialogueStore.remove(dialogue.id); }}
            type="button"
          >
            <span className="ui-icon-label">
              <DecorativeIcon icon={Trash2} size={16} />
              <span>删除字幕</span>
            </span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="right-inspector-heading">
        <div>
          <p className="eyebrow">右侧检查器</p>
          <h2 id="right-inspector-heading">对白检查器</h2>
        </div>
        <span>当前镜头</span>
      </div>
      <section
        aria-live="polite"
        className="right-inspector-selection"
        data-selection-state="dialogue"
        data-testid="right-inspector-selection"
      >
        <p className="eyebrow">当前选择</p>
        {character ? (
          <CharacterAvatar
            character={character}
            className="dialogue-selection-avatar"
            onThumbnailError={onCharacterThumbnailError}
            thumbnail={
              characterThumbnails[
                getCharacterAvatarAssetId(character) ?? ''
              ]
            }
          />
        ) : null}
        <strong>{speakerName}</strong>
        <span data-testid="right-inspector-selection-message">
          已选择对白：{speakerName}
        </span>
      </section>
      <div
        className="dialogue-inspector"
        data-testid="dialogue-inspector"
      >
        <label className="dialogue-field">
          <span>角色（说话人）</span>
          <DialogueSpeakerControl
            ariaLabel="字幕角色"
            characters={characters}
            defaultOpen
            narrator={narratorSpeaker}
            onSelectCharacter={(characterId) => {
              report(
                'speaker',
                () =>
                  dialogueStore.update(dialogue.id, {
                    characterId,
                  }),
                '角色无效。',
              );
            }}
            onSelectNarrator={() => {
              report(
                'speaker',
                () =>
                  dialogueStore.update(dialogue.id, {
                    speakerType: 'narrator',
                  }),
                '旁白设置失败。',
              );
            }}
            onThumbnailError={onCharacterThumbnailError}
            selectedCharacterId={dialogue.characterId ?? null}
            selectedLabel="当前说话人"
            testId="dialogue-inspector-speaker"
            thumbnails={characterThumbnails}
          />
        </label>
        {voiceProfileControl}
        {subtitleWarning ? (
          <p
            className="dialogue-editor-error"
            data-testid="dialogue-subtitle-warning"
            role="status"
          >
            {subtitleWarning}
          </p>
        ) : null}
        <label className="dialogue-field">
          <span>台词</span>
          <textarea
            data-testid="dialogue-inspector-text"
            value={text}
            rows={4}
            onChange={(event) => setText(event.target.value)}
            onFocus={() => {
              focusedRef.current = true;
            }}
            onBlur={commitText}
          />
        </label>
        {subtitleVisibilityControl}
        {subtitleTimingControl}
        {subtitlePlacement}
        {subtitleStyleScope}
        {subtitleStyleControls}
        {timed ? (
          <div className="dialogue-timing-fields">
            <label className="dialogue-field">
              <span>开始（ms）</span>
              <input
                data-testid="dialogue-inspector-start"
                inputMode="numeric"
                min={0}
                onChange={(event) => setStartMs(event.target.value)}
                type="number"
                value={startMs}
              />
            </label>
            <label className="dialogue-field">
              <span>结束（ms）</span>
              <input
                data-testid="dialogue-inspector-end"
                inputMode="numeric"
                min={0}
                onChange={(event) => setEndMs(event.target.value)}
                type="number"
                value={endMs}
              />
            </label>
            <button
              data-testid="dialogue-inspector-apply-timing"
              onClick={commitLegacyTiming}
              type="button"
            >
              应用时间
            </button>
          </div>
        ) : (
          <button
            className="dialogue-arrange"
            data-testid="dialogue-inspector-arrange"
            onClick={() =>
              report(
                'timing',
                () =>
                  dialogueStore.arrange(
                    dialogue.id,
                    integerFrameSpanMs(),
                  ),
                '未定时对白安排失败。',
              )
            }
            type="button"
          >
            安排为一帧
          </button>
        )}
        {error ? (
          <p
            className="dialogue-editor-error"
            data-testid="dialogue-editor-error"
            role="alert"
          >
            {error.message}
          </p>
        ) : null}
        {autoSpeechControl}
        {mouthPoseDraftControl}
        <button
          type="button"
          className="dialogue-delete"
          data-testid="dialogue-inspector-delete"
          onClick={() => dialogueStore.remove(dialogue.id)}
        >
          删除对白
        </button>
        <p className="dialogue-point-time">
          {timed
            ? `时间段：${dialogue.startMs}–${dialogue.endMs}ms`
            : `未定时：${dialogue.startMs}ms（选择“安排为一帧”后才产生字幕窗口）`}
        </p>
      </div>
    </>
  );
}
