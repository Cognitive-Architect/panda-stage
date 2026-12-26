import { useEffect, useState } from 'react';
import { FLA_RENDERABLE_TARGET_DIRECTORY_PAGE_SIZE, type FlaRenderableTargetDirectoryPage } from '../../shared/fla-static-snapshot-api';
import { Button } from '../ui/Button';
import { flaStaticSnapshotClient } from './fla-static-snapshot-render';
import { readableRenderTargetLabel } from './fla-workbench-candidates';

/** Read-only remainder of the bounded catalog, using the existing metadata page owner. */
export function FlaOmittedCatalogDetails({ sessionId, count }: { sessionId: string; count: number }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<FlaRenderableTargetDirectoryPage>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setPage(undefined);
    setError('');
    void flaStaticSnapshotClient.catalog(sessionId, {
      includeAuthoredStates: true,
      directoryFor: { search, offset, onlyOmitted: true },
    }).then(response => {
      if (!current) return;
      if (response.ok && response.sessionId === sessionId && response.directory) setPage(response.directory);
      else setError(response.ok ? '候选目录已变化。' : response.error.message);
    }).catch(() => { if (current) setError('候选名称读取失败。'); });
    return () => { current = false; };
  }, [sessionId, open, search, offset, retry, count]);

  return <details className="fla-c03-source-frames" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>另有 {count} 项未列出，尚未检查</summary>
    {open && <>
      <input type="search" aria-label="搜索未检查候选" placeholder="名称或帧号" maxLength={500}
        value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
      {error ? <div role="alert">{error} <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>重试</Button></div> : null}
      {!error && !page ? <p role="status">正在读取候选名称…</p> : null}
      {page?.items.length === 0 ? <p>没有匹配的未检查候选。</p> : null}
      {page?.items.length ? <ul className="fla-c03-source-frame-results">
        {page.items.map(({ target, sourceFrameLabels, omissionReason }) => <li key={target.renderTargetId}>
          {readableRenderTargetLabel(target, false)} · 第 {(target.selectedFrameIndex ?? 0) + 1} 帧
          {sourceFrameLabels?.length ? `（${sourceFrameLabels.join('、')}）` : ''}
          {' · 未检查：'}{omissionReason === 'graphic-cover' ? '长元件按封面列出' : '超出本次检查数量上限'}
        </li>)}
      </ul> : null}
      {offset > 0 || page?.hasMore ? <div className="fla-c03-source-frame-pages">
        <Button variant="secondary" disabled={!page || offset === 0} onClick={() => setOffset(value => value - FLA_RENDERABLE_TARGET_DIRECTORY_PAGE_SIZE)}>上一页</Button>
        <Button variant="secondary" disabled={!page?.hasMore} onClick={() => setOffset(value => value + FLA_RENDERABLE_TARGET_DIRECTORY_PAGE_SIZE)}>下一页</Button>
      </div> : null}
    </>}
  </details>;
}
