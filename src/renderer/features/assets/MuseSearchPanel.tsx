import { matchesMuseSearchEditor, museSearchJump, type MuseSearchEditorBinding } from './museSearchNavigation';
import { AssetImagePreview } from './AssetImagePreview';
import type { ImageAsset } from '../../../domain';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import type { MuseHistorySelection, MuseSearchBasis, MuseSearchResult, MuseSearchRow } from '../../../shared/muse-search-api';
import type { ProjectResourceImportChooseRequest } from '../../../shared/project-resource-import-api';
import { Button } from '../../ui';

const words = (input: string) => input.split(/[,，\s]+/u).map(value => value.trim()).filter(Boolean).slice(0, 10);
const scopeNames = { project: '工程', library: '本地库', history: '获准旧作', folder: '目录' } as const;

export function MuseSearchPanel({ snapshot, libraryToken, scope, close, inspectLibrary, librarySelection, dismissStillRef }: {
  snapshot: EditorProjectSnapshot; libraryToken: string;
  scope(): ProjectResourceImportChooseRequest; close(): void; inspectLibrary(entryId: string, versionId: string): void; librarySelection?: string; dismissStillRef?: RefObject<(() => void) | undefined>;
}) {
  const panel = useRef<HTMLDetailsElement>(null);
  const navigation = useRef(0);
  type Origin = { button: HTMLButtonElement; scroller: HTMLElement | null; top: number; left: number };
  const [still, setStill] = useState<{ label: string; image: string; selection?: string; origin: Origin }>();
  const closeStillButton = useRef<HTMLButtonElement>(null);
  const restore = useRef<Origin>(undefined);
  useLayoutEffect(() => { navigation.current++; setStill(undefined); restore.current = undefined; }, [librarySelection]);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [order, setOrder] = useState<MuseSearchResult['filters']['order']>('text');
  const [screenshot, setScreenshot] = useState('');
  const [cropPreview, setCropPreview] = useState(false);
  const [crop, setCrop] = useState('');
  const [clipShot, setClipShot] = useState('');
  const [clipLayer, setClipLayer] = useState('');
  const [start, setStart] = useState('0');
  const [end, setEnd] = useState('');
  const [history, setHistory] = useState<MuseHistorySelection[]>([]);
  const [loose, setLoose] = useState(false);
  const [result, setResult] = useState<MuseSearchResult>();
  const presented = useRef(result);
  useLayoutEffect(() => { presented.current = result; }, [result]);
  const [binding, setBinding] = useState<MuseSearchEditorBinding>();
  const [staleBasis, setStaleBasis] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const screenshotAsset = snapshot.project.assets.find((asset): asset is ImageAsset => asset.kind === 'image' && asset.id === screenshot);
  const scopeShot = snapshot.project.shots.find(shot => shot.id === clipShot);
  const current = !!(binding && matchesMuseSearchEditor(binding, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId()));
  const markChanged = () => setStaleBasis(true);
  const visibleStill = current && still?.selection === librarySelection ? still : undefined;
  function closeStill() {
    if (!visibleStill) return;
    restore.current = visibleStill.origin;
    setStill(undefined);
  }
  useLayoutEffect(() => {
    if (dismissStillRef) dismissStillRef.current = visibleStill ? closeStill : undefined;
    if (visibleStill) closeStillButton.current?.focus();
    else if (restore.current) {
      const { button, scroller, top, left } = restore.current;
      restore.current = undefined;
      if (button.isConnected) button.focus({ preventScroll: true });
      if (scroller?.isConnected) { scroller.scrollTop = top; scroller.scrollLeft = left; }
    }
    return () => { if (dismissStillRef) dismissStillRef.current = undefined; };
  }, [visibleStill, dismissStillRef]);

  async function search(resume: boolean) {
    if (working) return;
    setStill(undefined);
    setWorking(true); setError('');
    try {
      const filter = { include: words(include), exclude: words(exclude), order };
      const basis: MuseSearchBasis = { history, looseFiles: loose };
      const image = screenshotAsset;
      if (image?.sha256) {
        let region: NonNullable<MuseSearchBasis['appearance']>['region'];
        if (crop.trim()) {
          const [x, y, width, height] = crop.trim().split(/[，,\s]+/u).map(Number);
          if (x === undefined || y === undefined || !width || !height || x < 0 || y < 0 || width < 1 || height < 1 ||
            x + width > image.width || y + height > image.height || ![x, y, width, height].every(Number.isInteger))
            throw new Error('圈图请填写 4 个原图像素值：左、上、宽、高。');
          region = { x: x / image.width, y: y / image.height, width: width / image.width, height: height / image.height };
        }
        basis.appearance = { assetId: image.id, sha256: image.sha256, ...(region ? { region } : {}) };
      }
      if (clipShot && clipLayer) {
        const startMs = Number(start), endMs = Number(end);
        if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || startMs < 0 || endMs <= startMs || endMs > (scopeShot?.durationMs ?? 0))
          throw new Error('片段需要位于镜头内，并指定起止毫秒。');
        basis.rhythm = { shotId: clipShot, layerId: clipLayer, startMs, endMs };
      }
      const target = scope();
      if (target.openInstanceId === undefined) throw new Error('找不到当前打开的工程实例。');
      const expected = { projectId: target.project.id, projectRoot: target.projectRoot, revision: target.baseRevision, openInstanceId: target.openInstanceId };
      const library = window.pandaStage.projectResourceImport.library;
      if (!library) throw new Error('当前环境没有本地素材库入口。');
      const reply = await library({ kind: 'muse-search', libraryToken, scope: target,
        search: resume && result ? { kind: 'continue', searchId: result.searchId, filters: filter } : { kind: 'start', basis, filters: filter } });
      if (reply.status !== 'muse-search') throw new Error(reply.status === 'error' ? reply.message : '未取得联查结果。');
      if (reply.museSearch.revision !== expected.revision ||
        !matchesMuseSearchEditor(expected, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId())) return;
      setBinding(expected); setResult(reply.museSearch); setStaleBasis(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法查询。'); }
    finally { setWorking(false); }
  }

  async function openHistoric(rowKey: string, locator: Extract<MuseSearchRow['locator'], { scope: 'history' }>) {
    if (!locator.use.layerId || !locator.use.eventId || !result || !binding || !current || working) return;
    // Library navigation dismisses its own still, not a withdrawal from this search.
    const bound = () => panel.current?.isConnected && presented.current === result &&
      matchesMuseSearchEditor(binding, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId());
    setWorking(true); setError('');
    try {
      const { seriesId, resourceRecordId, use } = locator;
      const library = window.pandaStage.projectResourceImport.library;
      if (!library) throw new Error('当前环境没有本地素材库入口。');
      const range = { seriesId, resourceRecordId, shotId: use.shotId, layerId: locator.use.layerId, eventId: locator.use.eventId,
        startMs: use.startMs, endMs: use.endMs };
      const reply = await library({ kind: 'muse-open-history', libraryToken, scope: scope(),
        searchId: result.searchId, rowKey, frameMs: use.frameMs ?? use.startMs });
      if (!bound()) return;
      if (reply.status === 'muse-history-stale' || reply.status === 'muse-history-unavailable') {
        const matches = (other: MuseHistorySelection) => other.seriesId === range.seriesId &&
          other.resourceRecordId === range.resourceRecordId && other.shotId === range.shotId &&
          other.layerId === range.layerId && other.eventId === range.eventId &&
          other.startMs === range.startMs && other.endMs === range.endMs;
        const inRange = (row: MuseSearchRow) => row.locator.scope === 'history' && matches({
          seriesId: row.locator.seriesId, resourceRecordId: row.locator.resourceRecordId,
          ...row.locator.use, layerId: row.locator.use.layerId ?? '', eventId: row.locator.use.eventId ?? '',
        });
        if (reply.status === 'muse-history-stale') {
          setHistory(previous => previous.filter(other => !matches(other)));
          setResult({ ...result, rows: result.rows.filter(row => !inRange(row)),
            historyChoices: result.historyChoices.filter(choice => !matches(choice.range)) });
        } else {
          setResult({ ...result, rows: result.rows.map(row => row.locator.scope === 'history' && inRange(row)
            ? { ...row, locator: { ...row.locator, canOpenFrame: false } } : row) });
        }
        setError(reply.message);
        return;
      }
      if (reply.status !== 'muse-opened') throw new Error(reply.status === 'error' ? reply.message : '无法打开旧作原帧。');
    } catch (cause) { if (bound()) setError(cause instanceof Error ? cause.message : '无法打开旧作。'); }
    finally { if (panel.current?.isConnected) setWorking(false); }
  }

  async function openLibraryUse(rowKey: string, useIndex: number, label: string, button: HTMLButtonElement) {
    if (!result || !binding || !current || working) return;
    const scroller = button.closest<HTMLElement>('.project-resource-import-body');
    const origin = { button, scroller, top: scroller?.scrollTop ?? 0, left: scroller?.scrollLeft ?? 0 };
    const generation = navigation.current;
    const bound = () => panel.current?.isConnected && navigation.current === generation && matchesMuseSearchEditor(binding,
      editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId());
    setStill(undefined); setWorking(true); setError('');
    try {
      const library = window.pandaStage.projectResourceImport.library;
      if (!library) throw new Error('当前环境没有本地素材库入口。');
      const reply = await library({ kind: 'muse-open-library-use', libraryToken, scope: scope(),
        searchId: result.searchId, rowKey, useIndex });
      if (!bound()) return;
      if (reply.status !== 'muse-frame') throw new Error(reply.status === 'error' ? reply.message : '无法打开库中片段原帧。');
      setStill({ label, image: reply.image, selection: librarySelection, origin });
    } catch (cause) { if (bound()) setError(cause instanceof Error ? cause.message : '无法打开库中片段。'); }
    finally { if (panel.current?.isConnected) setWorking(false); }
  }

  function jump(locator: Extract<MuseSearchRow['locator'], { scope: 'project' }>, use: typeof locator.uses[number]) {
    const jump = binding && museSearchJump(binding, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId(), locator, use);
    if (!jump) return;
    shotStore.select(jump.shotId);
    if (jump.layerId) selectionStore.selectExplicit(jump.layerId);
    timelineUiStore.seek(jump.timeMs, jump.durationMs);
    close();
  }
  return <details ref={panel}>
    <summary>联查素材与实际使用</summary>
    <label>包含 <input value={include} onChange={event => setInclude(event.target.value)} placeholder="如：老板，西装" /></label>
    <label>排除 <input value={exclude} onChange={event => setExclude(event.target.value)} placeholder="如：雨衣" /></label>
    <label>排序 <select value={order} onChange={event => setOrder(event.target.value as typeof order)}>
      <option value="text">名称</option><option value="appearance">外观比较</option><option value="rhythm">落脚节拍</option>
    </select></label>
    <details><summary>参考截图、片段与旧作</summary>
      <label>已导入截图 <select value={screenshot} onChange={event => { markChanged(); setScreenshot(event.target.value); }}>
        <option value="">不用截图</option>
        {snapshot.project.assets.filter(asset => asset.kind === 'image' && asset.sha256).map(asset =>
          <option key={asset.id} value={asset.id}>{asset.name}</option>)}
      </select></label>
      {screenshotAsset && <>
        <Button variant="secondary" onClick={() => setCropPreview(true)}>拖框圈选截图</Button>
        <label>圈图（左，上，宽，高；留空为全图） <input value={crop}
          onChange={event => { markChanged(); setCrop(event.target.value); }} placeholder="100, 40, 200, 380" /></label>
        {cropPreview && <AssetImagePreview asset={screenshotAsset} projectRoot={snapshot.projectRoot} onClose={() => setCropPreview(false)}
          onPickRegion={region => {
            const x = Math.floor(region.x * screenshotAsset.width), y = Math.floor(region.y * screenshotAsset.height);
            const right = Math.min(screenshotAsset.width, Math.ceil((region.x + region.width) * screenshotAsset.width));
            const bottom = Math.min(screenshotAsset.height, Math.ceil((region.y + region.height) * screenshotAsset.height));
            markChanged(); setCrop([x, y, right - x, bottom - y].join(', ')); setCropPreview(false);
          }} />}
      </>}
      <label>节拍来源镜头 <select value={clipShot} onChange={event => { markChanged(); setClipShot(event.target.value); setClipLayer(''); }}>
        <option value="">不用片段</option>{snapshot.project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
      </select></label>
      {scopeShot && <>
        <label>角色图层 <select value={clipLayer} onChange={event => { markChanged(); setClipLayer(event.target.value); }}>
          <option value="">选择</option>{scopeShot.layers.filter(layer => layer.source.kind === 'character')
            .map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select></label>
        <label>起点（ms） <input type="number" value={start} onChange={event => { markChanged(); setStart(event.target.value); }} /></label>
        <label>终点（ms） <input type="number" value={end} onChange={event => { markChanged(); setEnd(event.target.value); }} /></label>
      </>}
      <label><input type="checkbox" checked={loose} onChange={event => { markChanged(); setLoose(event.target.checked); }} />同时按文件名查所选目录</label>
      {!!result?.historyChoices.length && <fieldset><legend>明确选择可核查的旧作片段（最多 8 段）</legend>
        {result.historyChoices.map(choice => {
          const key = JSON.stringify(choice.range);
          return <label key={key}><input type="checkbox" checked={history.some(row => JSON.stringify(row) === key)}
            onChange={event => { markChanged(); setHistory(rows => event.target.checked ? [...rows, choice.range].slice(0, 8)
              : rows.filter(row => JSON.stringify(row) !== key)); }} />{choice.label}（{choice.range.startMs}–{choice.range.endMs} ms）</label>;
        })}
      </fieldset>}
    </details>
    <Button disabled={working} onClick={() => void search(false)}>联查所选来源</Button>
    {result && <Button variant="secondary" disabled={working || !current || staleBasis} onClick={() => void search(true)}>沿用来源继续筛选</Button>}
    {error && <p role="alert">{error}</p>}
    {visibleStill && <figure onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation(); closeStill();
    }}>
      <img src={visibleStill.image} alt={visibleStill.label} style={{ maxWidth: '100%', height: 'auto' }} />
      <figcaption>{visibleStill.label}</figcaption>
      <Button ref={closeStillButton} variant="secondary" onClick={closeStill}>关闭片段原帧</Button>
    </figure>}
    {result && <>
      <p>{result.appearanceMode === 'color-layout' ? '只比较颜色布局，不识别画风或姿势。' : '没有可用图像比较，仍可按文字和正式记录筛选。'}
        {result.historyUnavailable > 0 ? ` ${result.historyUnavailable} 段旧作未通过重查，未加入。` : ''}
        {result.libraryVersionsUnavailable
          ? ` 暂时读不到 ${result.libraryVersionsUnavailable} 个库版本；恢复后可沿用来源继续筛选以重试。` : ''}
        {result.libraryVersionsUnsearched
          ? ` 未打开 ${result.libraryVersionsUnsearched} 个库版本的细项，可排除不相关的库条目后继续筛选。`
          : result.truncated ? ' 只显示有界结果，可继续筛选。' : ''}</p>
      <ul>{result.rows.map(row => <li key={row.key}>
        <strong>{row.name}</strong> · {scopeNames[row.locator.scope]}
        <p>{row.appearance.reason} {row.rhythm.reason}</p>
        {row.locator.scope === 'project' && row.locator.uses.length === 0 && <p>本次没有核对到该原件的使用位置。</p>}
        {row.locator.scope === 'project' && row.locator.uses.map((use, index) =>
          <Button key={index} variant="secondary" disabled={!current} onClick={() => {
            if (row.locator.scope === 'project') jump(row.locator, use);
          }}>{use.shotName} · {use.startMs}–{use.endMs} ms</Button>)}
        {row.locator.scope === 'library' && <Button variant="secondary" onClick={() => {
          if (row.locator.scope === 'library') inspectLibrary(row.locator.entryId, row.locator.versionId);
        }}>{row.locator.subObjectId ? '查看该部件所属的库版本' : '查看库中版本'}</Button>}
        {row.locator.scope === 'library' && (row.kind === 'character-action' || row.kind === 'part' || row.kind === 'interaction') &&
          row.locator.uses.map((use, index) =>
            <Button key={index} variant="secondary" disabled={working || !current} onClick={event =>
              void openLibraryUse(row.key, index, `${use.shotName} · ${use.frameMs ?? use.startMs} ms`, event.currentTarget)}>
              {use.shotName} · {row.kind === 'interaction' && use.frameMs !== undefined && use.frameMs < use.startMs
                ? `末帧 ${use.frameMs}` : `${use.startMs}–${use.endMs}`} ms · 查看库中片段原帧
            </Button>)}
        {row.locator.scope === 'history' && (!row.locator.canOpenFrame
          ? <span> {row.locator.use.shotName} · {row.locator.use.startMs}–{row.locator.use.endMs} ms · 仅可查阅表演</span>
          : <Button variant="secondary" disabled={working || !current} onClick={() => {
            if (row.locator.scope === 'history') void openHistoric(row.key, row.locator);
          }}>{row.locator.use.shotName} · {row.locator.use.startMs}–{row.locator.use.endMs} ms · 查看片段原帧</Button>)}
        {row.locator.scope === 'folder' && <p>{row.locator.relativePath}</p>}
      </li>)}</ul>
    </>}
  </details>;
}
