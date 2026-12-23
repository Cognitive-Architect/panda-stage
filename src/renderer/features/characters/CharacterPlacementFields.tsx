import { useState } from 'react';
import type { Character, Project, Shot } from '../../../domain';
import { adaptiveCharacterSourceAnchor, LAYER_MAX_SCALE, LAYER_MIN_SCALE } from '../../../domain';
import type { LayerPlacementOptions } from '../../../domain/services/LayerPlacementService';

type PlacementDraft = { x: string; y: string; scalePercent: string; anchor: string; side: 'behind' | 'in-front-of' };
export function defaultCharacterPlacementDraft(project: Project, character: Character): PlacementDraft {
  const position = character.mode === 'adaptive-parts' ? adaptiveCharacterSourceAnchor(project, character) : { x: project.width / 2, y: project.height / 2 };
  return { x: String(position.x), y: String(position.y), scalePercent: String(character.defaultScale * 100), anchor: '', side: 'behind' };
}
export function parseCharacterPlacementDraft(draft: PlacementDraft): LayerPlacementOptions {
  const numbers = [draft.x, draft.y, draft.scalePercent];
  if (numbers.some(value => !value.trim() || !Number.isFinite(Number(value)))) throw Error('请填写有效的坐标和大小。');
  const initialScale = Number(draft.scalePercent) / 100;
  if (initialScale < LAYER_MIN_SCALE || initialScale > LAYER_MAX_SCALE) throw Error(`角色大小须在 ${LAYER_MIN_SCALE * 100}%–${LAYER_MAX_SCALE * 100}% 之间。`);
  return { position: { x: Number(draft.x), y: Number(draft.y) }, initialScale,
    ...(draft.anchor && { depth: { layerId: draft.anchor, side: draft.side } }) };
}
export function CharacterPlacementFields({ initial, shot, onChange }: {
  initial: PlacementDraft; shot: Shot; onChange: (draft: PlacementDraft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const update = (patch: Partial<PlacementDraft>) => {
    const next = { ...draft, ...patch };
    setDraft(next); onChange(next);
  };
  const anchors = shot.layers.filter(row => row.id !== shot.backgroundLayerId && row.source.kind !== 'control')
    .sort((a, b) => b.zIndex - a.zIndex);
  return <div className="animation-curve-fields">
    <label>起点 X<input type="number" step="any" value={draft.x} onChange={event => update({ x: event.currentTarget.value })} /></label>
    <label>起点 Y<input type="number" step="any" value={draft.y} onChange={event => update({ y: event.currentTarget.value })} /></label>
    <label>大小（%）<input type="number" min={LAYER_MIN_SCALE * 100} max={LAYER_MAX_SCALE * 100} step="any"
      value={draft.scalePercent} onChange={event => update({ scalePercent: event.currentTarget.value })} /></label>
    <label>相对图层<select value={draft.anchor} onChange={event => update({ anchor: event.currentTarget.value })}>
      <option value="">默认最前</option>{anchors.map(row => <option key={row.id} value={row.id}>{row.name} · 第 {row.zIndex} 层</option>)}
    </select></label>
    {draft.anchor && <label>前后关系<select value={draft.side} onChange={event => update({ side: event.currentTarget.value as PlacementDraft['side'] })}>
      <option value="behind">在它后方</option><option value="in-front-of">在它前方</option></select></label>}
  </div>;
}
