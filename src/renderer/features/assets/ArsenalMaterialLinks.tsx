import { useEffect, useRef, useState } from 'react';
import type { ArsenalMaterialFile, FlaLibraryOperation, FlaLibraryResult } from '../../../shared/fla-library-api';
import { ArsenalDossier } from './ArsenalDossier';
import { ArsenalRelatedMaterials } from './ArsenalRelatedMaterials';
import { ArsenalAuthorNotes } from './ArsenalAuthorNotes';
import { Button } from '../../ui';

type List = Extract<FlaLibraryResult, { kind: 'material-links' }>['materials'];
const fileOf = ({ relativePath, sourceVersion, archiveEntry }: ArsenalMaterialFile) => ({
  relativePath, sourceVersion, ...(archiveEntry ? { archiveEntry } : {}),
});
const pair = ({ relativePath, sourceVersion }: ArsenalMaterialFile) => ({ relativePath, sourceVersion });

// The association is optional; source-file lookup and placement retain their
// independent entries. Only an explicit correction changes the local relation.
export function ArsenalMaterialLinks({ anchor, invoke, locked, onSource, onCompare, onLinks }: {
  anchor: ArsenalMaterialFile; invoke(operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>;
  locked: boolean; onSource?(path: string): void; onCompare?(file: ReturnType<typeof pair>): void;
  onLinks?(rows: List): void;
}) {
  const [rows, setRows] = useState<List>();
  const [authorRevision, setAuthorRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [comparisonOffset, setComparisonOffset] = useState(0);
  const [next, setNext] = useState<number>();
  const [description, setDescription] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function perform(task: () => Promise<void>) {
    if (busy || locked) return;
    setBusy(true); setError('');
    try { await task(); }
    catch (e) { if (alive.current) setError(e instanceof Error ? e.message : '关联材料不可用。'); }
    finally { if (alive.current) setBusy(false); }
  }
  async function load(page = offset, notes = comparisonOffset) {
    const result = await invoke({ kind: 'shelf', action: { type: 'material-links', anchor: fileOf(anchor),
      ...(page ? { offset: page } : {}), ...(notes ? { comparisonOffset: notes } : {}) } });
    if (alive.current && result?.kind === 'material-links') {
      setRows(result.materials); setOffset(page); setNext(result.next); setComparisonOffset(notes);
      onLinks?.(result.materials);
    }
  }
  return <div className="arsenal-material-links">
    <ArsenalDossier anchor={anchor} invoke={invoke} locked={locked || busy} />
    <ArsenalRelatedMaterials anchor={anchor} invoke={invoke} locked={locked || busy} />
    <ArsenalAuthorNotes key={authorRevision} anchor={anchor} invoke={invoke} locked={locked || busy} />
    <Button variant="secondary" disabled={locked || busy} aria-expanded={!!rows}
      onClick={() => rows ? (setRows(undefined), setDescription(undefined)) : void perform(() => load(0, 0))}>关联材料</Button>
    {rows && <>
      {!rows.length && <small>没有同名材料</small>}
      {rows.map(row => <div key={JSON.stringify(fileOf(row))} className="arsenal-material-link">
        <span title={row.relativePath}>{row.relativePath.split('/').pop()} {row.detached ? '（已解除）' : ''}</span>
        {!row.detached && row.kind === 'description' && <Button variant="secondary" disabled={locked || busy}
          onClick={() => void perform(async () => {
            const result = await invoke({ kind: 'shelf', action: { type: 'material-description', file: pair(row) } });
            if (alive.current && result?.kind === 'material-description') setDescription(result.text);
          })}>读说明</Button>}
        {!row.detached && row.kind === 'source' && onSource && <Button variant="secondary" disabled={locked || busy}
          onClick={() => onSource(row.relativePath)}>{rows.filter(item => item.kind === 'source').length === 1 ? '查看文件中的元件' : '查看源稿'}</Button>}
        {!row.detached && row.kind === 'preview' && onCompare && <Button variant="secondary" disabled={locked || busy}
          onClick={() => onCompare(pair(row))}>对照</Button>}
        <Button variant="secondary" disabled={locked || busy} onClick={() => void perform(async () => {
          const source = fileOf(row.kind === 'source' ? row : anchor), companion = pair(row.kind === 'source' ? anchor : row);
          const result = await invoke({ kind: 'shelf', action: { type: row.detached ? 'material-attach' : 'material-detach', source, companion } });
          if (result?.kind !== 'material-links') throw Error('关联更正未确认。');
          if (alive.current) { setAuthorRevision(value => value + 1); setDescription(undefined); await load(); }
        })}>{row.detached ? '恢复关联' : '解除关联'}</Button>
        {row.comparisons.map((note, index) => <small className="arsenal-material-note" key={index}>
          {note.target.libraryItemName ?? '场景 ' + ((note.target.sourceTimelineIndex ?? 0) + 1)} · 第 {note.target.frameIndex + 1}/{note.target.frameCount} 帧
          {note.companionTimeMs === undefined ? '' : ' · 配图 ' + note.companionTimeMs + ' ms'} · {note.text}
        </small>)}
      </div>)}
      {offset > 0 && <Button variant="secondary" disabled={locked || busy} onClick={() => void perform(() => load(Math.max(0, offset - 48), 0))}>上一页材料</Button>}
      {next !== undefined && <Button variant="secondary" disabled={locked || busy} onClick={() => void perform(() => load(next, 0))}>下一页材料</Button>}
      {comparisonOffset > 0 && <Button variant="secondary" disabled={locked || busy}
        onClick={() => void perform(() => load(offset, Math.max(0, comparisonOffset - 8)))}>上一页差异</Button>}
      {rows.some(row => row.nextComparisonOffset !== undefined) && <Button variant="secondary" disabled={locked || busy}
        onClick={() => void perform(() => load(offset, comparisonOffset + 8))}>下一页差异</Button>}
      {description !== undefined && <pre className="arsenal-material-description">{description}</pre>}
    </>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
