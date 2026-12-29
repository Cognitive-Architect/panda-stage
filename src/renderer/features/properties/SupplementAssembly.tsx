import { useContext, useEffect, useRef, useState } from 'react';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import type { Project, Shot } from '../../../domain';
import type { GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../../shared/genesis-visual-api';
import type { SupplementPiece } from '../../../shared/part-supplement-api';
import { supplementPurpose } from '../../../domain/services/SupplementScope';
import { Button } from '../../ui';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { timelineUiStore } from '../timeline/timelineUiStore';

export type AssemblyEntry = { name: string; piece: SupplementPiece; enabled: boolean };
type Props = { scope: Omit<GenesisVisualPlanRequest,'edit'>; active(): boolean; shot: Shot; disabled?: boolean;
  entries: AssemblyEntry[]; update(rows: AssemblyEntry[]): void; revise(index: number): void };
type Mix = Extract<GenesisVisualPlanResponse,{ok:true}>;

export function assemblyLabel(project: Project, piece: SupplementPiece) {
  const { target, purpose } = piece.brief;
  if (target.kind !== 'part') return supplementPurpose[purpose];
  const actor = project.characters.find(row => row.id === target.characterId);
  return actor?.mode === 'adaptive-parts' ?
    actor.parts.find(row => row.partId === target.partId)?.displayName ?? supplementPurpose[purpose] : supplementPurpose[purpose];
}

export function SupplementAssembly({ entries, update, revise, active, scope, shot, disabled }: Props) {
  const actions = useContext(GenesisScriptContext)!;
  const [plan, setPlan] = useState<{ entries: AssemblyEntry[]; mix: Mix }>();
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const serial = useRef(0);
  useEffect(() => { setBusy(false); setMessage(''); return () => { serial.current++; }; }, [entries]);
  const pieces = entries.filter(row => row.enabled).map(row => row.piece);
  const current = plan?.entries === entries ? plan.mix : undefined;
  const preview = (mix: Mix, at?: number) => {
    if (!active()) return;
    if (!actions.preview(mix.project, shot.id, 'shot', { width: scope.project.width, height: scope.project.height, fit: 'contain',
      startTimeMs: at === undefined ? 0 : frameTimeMs(at, scope.project.fps), startPaused: at !== undefined }))
      setMessage('请先关闭其他预演。');
  };
  const run = async (commit: boolean) => {
    if (!active() || busy || !actions.planVisual || !actions.commitVisual) return;
    const n = ++serial.current;
    setBusy(true); setMessage('');
    try {
      if (commit && current) {
        const result = await actions.commitVisual({ ...scope, token: current.token });
        if (!result.ok) throw new Error(result.message);
        update([]);
      } else {
        const mix = await actions.planVisual({ ...scope, edit: { kind: 'supplement-try', shotId: shot.id, pieces } });
        if (!active() || serial.current !== n) return;
        if (!mix.ok) throw new Error(mix.message);
        setPlan({ mix, entries }); preview(mix);
      }
    } catch (error) { if (serial.current === n) setMessage(error instanceof Error ? error.message : '拼装失败。'); }
    finally { if (serial.current === n) setBusy(false); }
  };
  return <section className="supplement-draft" aria-label="分段拼装">
    <strong>分段拼装 · {pieces.length}</strong>
    <fieldset disabled={disabled || busy}>
      {entries.map((entry,index) => {
        const { piece, enabled, name } = entry;
        const replace = (next: AssemblyEntry) => update(entries.map((row,i) => i === index ? next : row));
        const { first, last, target } = piece.brief;
        const at = (frame: number) => {
          timelineUiStore.seek(frameTimeMs(frame,scope.project.fps), shot.durationMs);
          if (current) preview(current,frame);
        };
        return <div key={index}>
          <div className="supplement-row">
            <label><input type="checkbox" checked={enabled} onChange={event => replace({ ...entry, enabled: event.target.checked })}/>{name}</label>
            <Button variant="secondary" onClick={() => at(first)}>F{first}</Button>
            <Button variant="secondary" onClick={() => at(last)}>F{last}</Button>
          </div>
          <details>
            <summary>对位与换稿</summary>
            {target.kind === 'part' && <p>{target.crop.width} × {target.crop.height} · {piece.brief.must}</p>}
            <div className="supplement-row">
              {(['dx','dy'] as const).map(axis => <label key={axis}>{axis === 'dx' ? '水平' : '垂直'}
                <input type="number" min={-8192} max={8192} value={piece[axis]} onChange={event => replace({ ...entry,
                  piece: { ...piece, [axis]: Number(event.target.value) } })}/></label>)}
            </div>
            <div className="supplement-row">
              <Button variant="secondary" onClick={() => revise(index)}>调整这一段</Button>
              <Button variant="secondary" onClick={() => update(entries.filter((_,i) => index !== i))}>移除</Button>
            </div>
          </details>
        </div>;
      })}
      <div className="supplement-row">
        <Button disabled={!pieces.length} onClick={() => void run(false)}>拼装试演</Button>
        {current && <Button onClick={() => void run(true)}>采用拼装版</Button>}
      </div>
    </fieldset>
    {message && <p role="alert">{message}</p>}
  </section>;
}
