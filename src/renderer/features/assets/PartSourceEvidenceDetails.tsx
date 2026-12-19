import { useEffect, useState } from 'react';
import type { CharacterPartVisualSource } from '../../../domain/models/character';
import type { PartSourceEvidenceInput, PartSourceUse } from '../../../domain/models/partSourceEvidence';
import type { Project } from '../../../domain/models/project';
import { permittedPartSourceAlternatives, readImageSourceEvidence, readInstancePartSourceEvidence, type PartSourceAddress } from '../../../domain/services/PartSourceEvidenceService';
import { Button } from '../../ui';
import { verifyPartSourceFile } from './verifyPartSourceFile';

const uses: Record<PartSourceUse, string> = { 'project-use': '在本工程使用', adaptation: '改编', 'external-distribution': '对外分发' };
const statuses = { allowed: '已记录允许', restricted: '明确受限', unknown: '未知' };
type Save = (assetId: string, version: string, input: PartSourceEvidenceInput) => void | Promise<void>;

export function PartSourceEvidenceDetails({ project, projectRoot, source, address, save, disabled }: {
  project: Project; projectRoot: string; source?: CharacterPartVisualSource | { kind: 'image'; assetId: string }; address?: PartSourceAddress; save?: Save; disabled?: boolean;
}) {
  const [use, setUse] = useState<PartSourceUse>('project-use');
  const [expanded, setExpanded] = useState(false);
  const referenceAssetId = source?.kind === 'image' ? source.assetId : undefined;
  const asset = referenceAssetId ? project.assets.find(row => row.kind === 'image' && row.id === referenceAssetId) : undefined;
  const result = (() => {
    if (!expanded) return undefined;
    try {
      return address ? readInstancePartSourceEvidence(project, address, use) : asset ? readImageSourceEvidence(project, asset.id, use) : undefined;
    } catch { return undefined; }
  })();
  const readAssetId = result && 'assetId' in result ? result.assetId : undefined;
  const expected = result && 'source' in result ? result.source?.version : undefined;
  const [generation, setGeneration] = useState(0);
  const [receipt, setReceipt] = useState<{ key: string; ok: boolean }>();
  const verificationKey = JSON.stringify([projectRoot, readAssetId, expected, generation]);
  useEffect(() => {
    if (!expanded || !readAssetId || !expected) return;
    let alive = true;
    const reader = window.pandaStage?.assets;
    const stop = reader?.onCanvasImageSourceChanges?.(changes => {
      if (changes.some(change => change.assetId === readAssetId && change.projectRoot === projectRoot && change.sha256 === expected)) {
        setGeneration(value => value + 1);
      }
    });
    void verifyPartSourceFile(reader, projectRoot, readAssetId, expected).then(ok => {
      if (alive) setReceipt({ key: verificationKey, ok });
    });
    return () => { alive = false; stop?.(); };
  }, [expanded, projectRoot, readAssetId, expected, verificationKey]);
  const fileVerified = receipt?.key === verificationKey && receipt.ok;
  const status = fileVerified ? result?.status : 'unknown';
  const current = result && 'evidence' in result ? result.evidence?.declaration : undefined;
  const origin = result && 'source' in result ? result.source : undefined;
  const alternatives = !result || result.status === 'allowed' ? [] : 'alternatives' in result ? result.alternatives
    : permittedPartSourceAlternatives(project, use, asset?.id);
  return <details onToggle={event => {
    const open = event.currentTarget.open;
    if (open) setGeneration(value => value + 1);
    setExpanded(open);
  }}>
    <summary>来源与许可{result && status ? ' · ' + statuses[status] : ''}</summary>
    {expanded && !result && <p>此时刻没有可核对的独立部件。</p>}
    {result && <>
    <p>{result.name} · {project.name}</p>
    {readAssetId && !fileVerified && <p>{expected && receipt?.key !== verificationKey ? '正在核对文件。' : '当前文件无法核对，目录中的记录不适用于当前文件。'}</p>}
    <label>用途 <select value={use} onChange={event => setUse(event.target.value as PartSourceUse)}>
      {Object.entries(uses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    {current?.author && <p>作者：{current.author}</p>}
    {current?.basis && <p>{fileVerified ? '已记录依据：' : '目录历史依据：'}{current.basis}</p>}
    {current?.conditions && <p>条件：{current.conditions}</p>}
    {current?.attribution && <p>署名：{current.attribution}</p>}
    {'graphicSource' in result && result.graphicSource && <p>{result.graphicSource.name} · {result.graphicSource.symbol}（不能沿用单项素材的许可）</p>}
    {alternatives.length > 0 && <p>有允许记录的本地候选（换用前核对文件）：{alternatives.map(row => row.name).join('、')}</p>}
    {origin && <details>
      <summary>原件与版本</summary>
      <p>来源工程：{origin.projectId} · 原件：{origin.assetId}</p>
      <p>文件版本：{origin.version}</p>
      {'library' in result && result.library && <p>库版本：{result.library.versionId}</p>}
      {'derivedSource' in result && result.derivedSource?.originalBasename && <p>派生自：{result.derivedSource.originalBasename}</p>}
    </details>}
    {result.history.length > 0 && <details>
      <summary>以往记录</summary>
      <ul>{result.history.map((row, index) => <li key={index}>
        {row.recordedAt.slice(0, 10)} · {statuses[row.declaration.decision]} · {row.version.slice(0, 12)}
        {row.declaration.basis ? ' · ' + row.declaration.basis : ''}
      </li>)}</ul>
    </details>}
    </>}
    {expanded && fileVerified && asset?.sha256 && save && !disabled && <RecordEvidence key={JSON.stringify([project.id, asset.id, asset.sha256, use, current])}
      initial={current} use={use} onSave={input => save(asset.id, asset.sha256!, input)} />}
  </details>;
}

function RecordEvidence({ initial, use, onSave }: {
  initial?: PartSourceEvidenceInput; use: PartSourceUse; onSave: (input: PartSourceEvidenceInput) => void | Promise<void>;
}) {
  const [error, setError] = useState('');
  return <details>
    <summary>记录本工程依据</summary>
    <form onSubmit={async event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const value = (key: string) => String(fields.get(key) ?? '').trim() || undefined;
      try {
        await onSave({ use, decision: fields.get('decision') as PartSourceEvidenceInput['decision'],
          author: value('author'), basis: value('basis'), conditions: value('conditions'), attribution: value('attribution') });
        setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '未能记录许可依据。'); }
    }}>
      <label>情况 <select name="decision" defaultValue={initial?.decision ?? 'unknown'}>
        {Object.entries(statuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>作者 <input name="author" maxLength={200} defaultValue={initial?.author} /></label>
      <label>依据 <input name="basis" maxLength={1000} defaultValue={initial?.basis} /></label>
      <label>附带条件 <input name="conditions" maxLength={500} defaultValue={initial?.conditions} /></label>
      <label>署名文字 <input name="attribution" maxLength={500} defaultValue={initial?.attribution} /></label>
      <p>仅记录你已核对的依据，不是授权，也不随资源包传出。</p>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="secondary">保存本工程记录</Button>
    </form>
  </details>;
}
