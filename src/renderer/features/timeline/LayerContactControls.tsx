import { useLayoutEffect, useRef, useState } from 'react';
import type { Layer } from '../../../domain/models/layer';
import type { LayerContactKind, LayerContactMark } from '../../../domain/models/layerContactMark';
import { CONTACT_MARK_NAMES, editLayerContactMark } from '../../../domain/services/LayerContactMarkService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from './timelineUiStore';
import type { RequestFootContactPick } from './FootContactControls';

export function LayerContactControls({ shotId, layer, onPick, onClose, suspended }: {
  shotId: string; layer: Layer; onPick: RequestFootContactPick; onClose: () => void; suspended: boolean;
}) {
  const isCharacter = layer.source.kind === 'character';
  const availableKinds: readonly LayerContactKind[] = isCharacter
    ? ['mouth', 'grip']
    : (Object.keys(CONTACT_MARK_NAMES) as LayerContactKind[]);
  const [kind, setKind] = useState<LayerContactKind>(isCharacter ? 'mouth' : 'ground');
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<{ start: LayerContactMark['start']; end?: LayerContactMark['end']; scope: string }>();
  const [notice, setNotice] = useState('');
  const serial = useRef(0);
  const scope = () => {
    const snapshot = editorProjectStore.getEditingSnapshot();
    return JSON.stringify([editorProjectStore.getProjectInstanceId(), shotStore.getCurrentShotId(),
      snapshot?.revision, timelineUiStore.getSnapshot().currentTimeMs, kind, layer.id]);
  };
  const drawing = draft?.scope === scope() ? draft : undefined;
  const line = kind === 'ground' || kind === 'seat';
  useLayoutEffect(() => { serial.current++; return () => { serial.current++; }; }, [draft, kind, suspended]);
  if (suspended) return null;
  const pick = (complete = line && !!drawing) => {
    const expected = scope(), request = ++serial.current;
    onPick(layer.id, hit => {
      if (expected !== scope() || request !== serial.current || shotStore.getCurrentShotId() !== shotId) return;
      setDraft(complete && drawing ? { ...drawing, end: hit.point } : { scope: expected, start: hit.point });
      setNotice('');
    });
  };
  const run = (edit: Parameters<typeof editLayerContactMark>[3]) => {
    try {
      editorProjectStore.editProject(project => editLayerContactMark(project, shotId, layer.id, edit), '编辑场景接触标记');
      setDraft(undefined);
      setNotice('');
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法保存接触标记。'); }
  };
  return <div className="timeline-selection-bar" role="group" aria-label={isCharacter ? '角色接触标记' : '场景接触标记'}>
    <select aria-label="接触类型" value={kind} onChange={event => {
      setKind(event.target.value as LayerContactKind); setDraft(undefined);
    }}>{availableKinds.map(value => <option key={value} value={value}>{CONTACT_MARK_NAMES[value]}</option>)}</select>
    <input aria-label="接触标记名称" placeholder={CONTACT_MARK_NAMES[kind]} value={name} maxLength={120}
      onChange={event => setName(event.target.value)} />
    <button type="button" className="timeline-selection-btn" onClick={() => pick()}>
      {line ? drawing ? '点另一端' : '点一端' : '在画布点选'}
    </button>
    {!line && drawing && <button type="button" className="timeline-selection-btn" onClick={() => pick(true)}>
      {drawing.end ? '重选线末端' : '加线末端'}
    </button>}
    <button type="button" className="timeline-selection-btn" disabled={!drawing || (line && !drawing.end)} onClick={() => {
      if (!drawing || drawing.scope !== scope()) return;
      run({ kind: 'contact.mark', timeMs: timelineUiStore.getSnapshot().currentTimeMs,
        mark: { kind, name: name.trim() || CONTACT_MARK_NAMES[kind], start: drawing.start, end: drawing.end } });
    }}>保存接触标记</button>
    <button type="button" className="timeline-selection-btn" onClick={onClose}>关闭</button>
    {layer.contactMarks?.map(mark => <button className="timeline-selection-btn" type="button" key={mark.id}
      aria-label={`删除本镜接触标记 ${mark.name}`} onClick={() => run({ kind: 'contact.remove', markId: mark.id })}>{mark.name} · 移除</button>)}
    {notice && <span role="status">{notice}</span>}
  </div>;
}
