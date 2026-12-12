import { Play, Volume2 } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';
import {
  formatAudioDurationMs,
  isAudioAssetReady,
  type AudioAsset,
  type DialogueAudioMatchRow,
  type PlannedDialogueAudioRow,
} from '../../../domain';

function formatAudioOptionLabel(asset: AudioAsset): string {
  if (!isAudioAssetReady(asset)) {
    return `${asset.name}（未就绪）`;
  }
  return `${asset.name}（${formatAudioDurationMs(asset.durationMs!)}）`;
}

export interface DialogueBatchAudioRowProps {
  lineNumber: number;
  matchRow: DialogueAudioMatchRow;
  plannedRow?: PlannedDialogueAudioRow;
  audioAssets: readonly AudioAsset[];
  onAudition: () => void;
  onSetSource: (startMs: number, endMs: number) => void;
  onSelectAudio: (assetId: string | null) => void;
}

export function DialogueBatchAudioRow({
  lineNumber,
  matchRow,
  plannedRow,
  audioAssets,
  onAudition,
  onSetSource,
  onSelectAudio,
}: DialogueBatchAudioRowProps): React.JSX.Element {
  const duration = matchRow.audioAsset?.durationMs;
  const start = matchRow.sourceStartMs ?? 0;
  const end = matchRow.sourceEndMs ?? duration;
  const setBound = (input: HTMLInputElement, edge: 'start' | 'end'): void => {
    if (duration === undefined || end === undefined) return;
    const startMs = edge === 'start' ? input.valueAsNumber : start;
    const endMs = edge === 'end' ? input.valueAsNumber : end;
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
      startMs < 0 || startMs >= endMs || endMs > duration) {
      input.setCustomValidity('请选择录音内有效且大于零的区间。');
      input.reportValidity();
      return;
    }
    input.setCustomValidity('');
    if (startMs !== start || endMs !== end) onSetSource(startMs, endMs);
  };
  return (
    <div
      className="dialogue-batch-audio-row"
      data-testid={`dialogue-batch-audio-row-${lineNumber}`}
    >
      <Volume2
        aria-hidden="true"
        className="dialogue-batch-audio-icon"
        size={14}
        strokeWidth={1.8}
      />
      <select
        aria-label={`第 ${lineNumber} 行配音`}
        className="dialogue-batch-audio-select"
        data-testid={`dialogue-batch-audio-${lineNumber}`}
        value={matchRow.audioAssetId ?? ''}
        onChange={(event) => {
          const value = event.target.value;
          onSelectAudio(value === '' || value === 'silent' ? null : value);
        }}
      >
        <option value="">未选择配音</option>
        {matchRow.issue !== null && matchRow.issue !== 'AUDIO_UNSELECTED' && matchRow.issue !== 'AUDIO_NOT_FOUND' &&
          <option value="silent">忽略匹配，暂不配音</option>}
        {audioAssets.map((asset) => (
          <option key={asset.id} value={asset.id}>
            {formatAudioOptionLabel(asset)}
          </option>
        ))}
      </select>
      {matchRow.audioAsset?.sha256 && (
        <IconButton variant="secondary" aria-label={`试听第 ${lineNumber} 行配音`}
          icon={<DecorativeIcon icon={Play} size={14} />} onClick={onAudition} />
      )}
      {duration !== undefined && end !== undefined && (
        <details className="dialogue-batch-audio-range">
          <summary>裁切</summary>
          <label>源起点（ms）<input key={`start:${matchRow.audioAssetId}:${start}`}
            type="number" min={0} max={duration - 1} defaultValue={start}
            onChange={({ currentTarget }) => currentTarget.setCustomValidity('')}
            onBlur={({ currentTarget }) => setBound(currentTarget, 'start')} /></label>
          <label>源终点（ms）<input key={`end:${matchRow.audioAssetId}:${end}`}
            type="number" min={1} max={duration} defaultValue={end}
            onChange={({ currentTarget }) => currentTarget.setCustomValidity('')}
            onBlur={({ currentTarget }) => setBound(currentTarget, 'end')} /></label>
        </details>
      )}
      {matchRow.ready && matchRow.durationMs !== null ? (
        <span
          className="dialogue-batch-audio-timing"
          data-testid={`dialogue-batch-audio-timing-${lineNumber}`}
        >
          {plannedRow
            ? `${formatAudioDurationMs(plannedRow.startMs)}–${formatAudioDurationMs(plannedRow.endMs)} · ${formatAudioDurationMs(matchRow.durationMs)}`
            : formatAudioDurationMs(matchRow.durationMs)}
        </span>
      ) : matchRow.issueMessage && plannedRow?.audioAssetId !== null ? (
        <span
          className="dialogue-batch-audio-issue"
          data-testid={`dialogue-batch-audio-issue-${lineNumber}`}
        >
          {matchRow.issueMessage}
        </span>
      ) : null}
    </div>
  );
}
