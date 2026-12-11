import type { AudioAsset } from '../../../domain';

export function DialoguePreparedAudioPicker({ assets, assetId, onSelect }: {
  assets: readonly AudioAsset[];
  assetId?: string;
  onSelect(assetId: string | undefined): void;
}) {
  return (
    <label className="dialogue-field">
      <span>待安排配音</span>
      <select value={assetId ?? ''} onChange={({ currentTarget }) => onSelect(currentTarget.value || undefined)}>
        <option value="">暂不选配音</option>
        {assets.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  );
}


export function BatchSpeakerInstancePicker({ layers, selectedId, onSelect }: {
  layers: readonly { id: string; name: string }[];
  selectedId?: string;
  onSelect(id: string): void;
}) {
  return (
    <label className="dialogue-field">
      <span>说话实例</span>
      <select value={selectedId ?? ''} onChange={({ currentTarget }) => onSelect(currentTarget.value)}>
        <option value="">不指定</option>
        {layers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  );
}
