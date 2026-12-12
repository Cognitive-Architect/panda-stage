import { useMemo, useRef } from 'react';
import { ArrowDown, ArrowUp, Copy, Plus, Trash2 } from 'lucide-react';
import { parseScriptSceneInput, SHOT_MIN_DURATION_MS } from '../../../domain';
import { changeQuickSceneField, moveQuickSceneDraft, rebaseQuickSceneDirectives, suggestQuickSceneName, type QuickSceneDraft } from './quickSceneDraft';

interface Props {
  readonly rows: readonly QuickSceneDraft[];
  readonly selectedId: string | null;
  readonly disabled: boolean;
  readonly formalNames: readonly string[];
  readonly included: (index: number) => boolean;
  readonly onInclude: (index: number, value: boolean) => void;
  readonly onSelect: (id: string) => void;
  readonly onChange: (rows: readonly QuickSceneDraft[], clone?: { readonly sourceId: string; readonly draftId: string }) => void;
  readonly createId: () => string;
}

export function QuickSceneDraftList({ rows, selectedId, disabled, formalNames, included, onInclude, onSelect, onChange, createId }: Props) {
  const dragged = useRef<string | null>(null);
  const drafts = useMemo(() => rows.map(row => parseScriptSceneInput(row.text).blocks[0]), [rows]);
  const names = [...formalNames, ...drafts.flatMap(draft => draft ? [draft.shotName] : [])];
  const selectedIndex = rows.findIndex(row => row.id === selectedId);
  const selected = rows[selectedIndex];
  const draft = drafts[selectedIndex];
  const insert = (text: string, index: number, sourceId?: string) => {
    const row = { id: createId(), text };
    const clone = sourceId ? { sourceId, draftId: row.id } : undefined;
    onChange(rebaseQuickSceneDirectives(rows, [...rows.slice(0, index), row, ...rows.slice(index)], clone), clone);
    onSelect(row.id);
  };

  return <div className="quick-scene-drafts">
    <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={() => insert(
      `镜头：${suggestQuickSceneName('新镜头', names)}\n背景：无\n出场：无\n时长：3000ms`,
      rows.length,
    )}><Plus aria-hidden size={14} /> 新增草稿镜头</button>
    <ol className="quick-scene-draft-list">
      {rows.map((row, index) => {
        const name = drafts[index]?.shotName ?? `草稿 ${index + 1}`;
        return <li key={row.id} aria-current={row.id === selectedId || undefined}
          draggable={!disabled}
          onDragStart={event => {
            dragged.current = row.id;
            event.dataTransfer.setData('text/plain', row.id);
            event.dataTransfer.effectAllowed = 'move';
          }}
          onDragEnd={() => { dragged.current = null; }}
          onDragOver={event => { if (dragged.current) event.preventDefault(); }}
          onDrop={event => {
            if (!dragged.current || disabled) return;
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            onChange(rebaseQuickSceneDirectives(rows, moveQuickSceneDraft(rows, dragged.current, row.id, event.clientY >= rect.top + rect.height / 2)));
            dragged.current = null;
          }}>
          <input type="checkbox" aria-label={`纳入 ${name}`} checked={included(index + 1)}
            disabled={disabled} onChange={event => onInclude(index + 1, event.currentTarget.checked)} />
          <button type="button" className="auto-scene-preview-trigger" onClick={() => onSelect(row.id)}>{name}{drafts[index]?.templateName && <small> · 模板</small>}</button>
          {row.id === selectedId && <>
            <button type="button" aria-label="上移草稿" disabled={disabled || index === 0}
              onClick={() => onChange(rebaseQuickSceneDirectives(rows, moveQuickSceneDraft(rows, row.id, rows[index - 1]!.id, false)))}><ArrowUp aria-hidden size={14} /></button>
            <button type="button" aria-label="下移草稿" disabled={disabled || index + 1 === rows.length}
              onClick={() => onChange(rebaseQuickSceneDirectives(rows, moveQuickSceneDraft(rows, row.id, rows[index + 1]!.id, true)))}><ArrowDown aria-hidden size={14} /></button>
            <button type="button" aria-label="复制草稿" disabled={disabled || !draft}
              onClick={() => insert(changeQuickSceneField(row.text, '镜头', suggestQuickSceneName(`${name} 副本`, names)), index + 1, row.id)}><Copy aria-hidden size={14} /></button>
            <button type="button" aria-label="删除草稿" disabled={disabled}
              onClick={() => onChange(rebaseQuickSceneDirectives(rows, rows.filter(other => other.id !== row.id)))}><Trash2 aria-hidden size={14} /></button>
          </>}
        </li>;
      })}
    </ol>
    {selected && draft && <div className="quick-scene-fields" key={selected.id}>
      <label>镜头名称 <input key={draft.shotName} defaultValue={draft.shotName} disabled={disabled}
        onBlur={event => {
          const name = event.currentTarget.value.trim();
          if (!name) { event.currentTarget.value = draft.shotName; return; }
          const suggestion = suggestQuickSceneName(name, [...formalNames, ...drafts.flatMap((other, index) => other && index !== selectedIndex ? [other.shotName] : [])]);
          if (suggestion !== draft.shotName) onChange(rows.map(row => row.id === selected.id
            ? { ...row, text: changeQuickSceneField(row.text, '镜头', suggestion) } : row));
          else event.currentTarget.value = draft.shotName;
        }} /></label>
      <label>时长（ms） <input key={draft.durationMs} type="number" step={1} min={SHOT_MIN_DURATION_MS}
        defaultValue={draft.durationMs} disabled={disabled}
        onBlur={event => {
          const duration = event.currentTarget.valueAsNumber;
          if (!Number.isSafeInteger(duration) || duration < SHOT_MIN_DURATION_MS) { event.currentTarget.value = String(draft.durationMs); return; }
          if (duration !== draft.durationMs) onChange(rows.map(row => row.id === selected.id
            ? { ...row, text: changeQuickSceneField(row.text, '时长', `${duration}ms`) } : row));
        }} /></label>
    </div>}
  </div>;
}
