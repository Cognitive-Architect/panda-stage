import { Scissors } from 'lucide-react';
import { ANIMATION_MAX_FRAMES } from '../../../domain/models/animation';
import type { FlaLibraryClip } from '../../../shared/fla-library-api';
import { IconButton } from '../../ui';
import type { StagePreview } from './useArsenalRehearsal';

export function clipIssue(clip: FlaLibraryClip | undefined, preview?: StagePreview) {
  if (!clip) return preview?.suggestedClip ? '请选择起止帧' : '';
  const { startFrameIndex: start, endFrameIndex: end } = clip;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return '请输入整数帧';
  const count = preview?.target.frameCount ?? 0;
  if (start < 0 || end < 0 || start >= count || end >= count) return '范围 1–' + count;
  if (start > end) return '起点晚于终点';
  if (end - start + 1 > ANIMATION_MAX_FRAMES) return '最多 ' + ANIMATION_MAX_FRAMES + ' 帧';
  return '';
}

export function ArsenalFrameClip({ preview, value, onChange, disabled }: {
  preview: StagePreview; value?: FlaLibraryClip; onChange(clip?: FlaLibraryClip): void; disabled: boolean;
}) {
  const { frameCount, selectedFrameIndex = 0 } = preview.target;
  const issue = clipIssue(value, preview);
  const title = preview.suggestedClip ? '从当前帧选段' : value ? '恢复整段' : '从当前帧选段';
  return <div className="arsenal-frame-clip">
    <IconButton aria-label="动画选段" title={title} aria-pressed={!!value} disabled={disabled}
      icon={<Scissors size={16} />} variant={value ? 'primary' : 'secondary'}
      onClick={() => onChange(preview.suggestedClip ?? (value ? undefined : {
        startFrameIndex: selectedFrameIndex, endFrameIndex: frameCount - 1,
      }))} />
    {value && <>
      <input aria-label="选段起始帧" title="起始帧" type="number" min={1} max={frameCount} disabled={disabled}
        value={Number.isFinite(value.startFrameIndex) ? value.startFrameIndex + 1 : ''}
        onChange={e => onChange({ ...value, startFrameIndex: e.target.valueAsNumber - 1 })} />
      <span>–</span>
      <input aria-label="选段结束帧" title="结束帧" type="number" min={1} max={frameCount} disabled={disabled}
        value={Number.isFinite(value.endFrameIndex) ? value.endFrameIndex + 1 : ''}
        onChange={e => onChange({ ...value, endFrameIndex: e.target.valueAsNumber - 1 })} />
      <span role={issue ? 'alert' : 'status'}>{issue || (value.endFrameIndex - value.startFrameIndex + 1) + ' 帧'}</span>
    </>}
  </div>;
}
