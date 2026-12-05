import type { AudioAssetUsage, ImageAssetUsage } from '../../../domain';

export const IMAGE_ASSET_USAGE_OPTIONS: readonly {
  value: ImageAssetUsage;
  label: string;
}[] = [
  { value: 'uncategorized', label: '未分类' },
  { value: 'background', label: '背景' },
  { value: 'character', label: '人物图片' },
  { value: 'prop', label: '道具' },
  { value: 'effect', label: '特效' },
];

export const ANIMATION_USAGE_OPTIONS: readonly {
  value: ImageAssetUsage;
  label: string;
}[] = [
  { value: 'uncategorized', label: '未分类' },
  { value: 'background', label: '背景' },
  { value: 'character', label: '人物' },
  { value: 'prop', label: '道具' },
  { value: 'effect', label: '特效' },
];

export const AUDIO_ASSET_USAGE_OPTIONS: readonly {
  value: AudioAssetUsage;
  label: string;
}[] = [
  { value: 'uncategorized', label: '未分类' },
  { value: 'dialogue', label: '配音' },
  { value: 'bgm', label: '背景音乐' },
  { value: 'sfx', label: '音效' },
];

export function imageAssetUsageLabel(usage: ImageAssetUsage): string {
  return IMAGE_ASSET_USAGE_OPTIONS.find((option) => option.value === usage)!
    .label;
}

export function audioAssetUsageLabel(usage: AudioAssetUsage): string {
  return AUDIO_ASSET_USAGE_OPTIONS.find((option) => option.value === usage)!
    .label;
}
