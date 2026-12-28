import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { FileStack, GalleryVerticalEnd, Image, LayoutGrid, List, PanelLeft, PanelRight, TextCursorInput } from 'lucide-react';
import type { FlaLibraryOperation, FlaLibraryPicture, FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { thumbnailCanvas } from './useProjectResourceThumbnails';
import './fla-picture-grid.css';

export type PictureRequest = Extract<FlaLibraryOperation, { kind: 'visual' }>;
export type Pictures = Extract<FlaLibraryResult, { kind: 'pictures' }> & Pick<PictureRequest, 'aspect'>;
export type Invoke = (operation: FlaLibraryOperation) => Promise<FlaLibraryResult | null>;
export const leaf = (name: string) => name.split('/').pop()!;
export function fileCaption(name: string) {
  const base = leaf(name).replace(/\.[^.]+$/u, '');
  return base.replace(/[-_ ]?[0-9a-f]{24,64}$/iu, '').trim();
}
export const pictureKey = (item: Pick<FlaLibraryPicture, 'relativePath' | 'sourceVersion'>) => JSON.stringify([item.relativePath, item.sourceVersion]);
type PictureFile = Pick<FlaLibraryPicture, 'relativePath' | 'sourceVersion'>;
export const pictureFile = ({ relativePath, sourceVersion }: PictureFile) => ({ relativePath, sourceVersion });
export const focusNames = { appearance: '按外观', color: '按颜色', style: '按画风', pose: '按姿势轮廓', outfit: '按服装', composition: '按构图', identity: '按身份线索（推测）', mood: '按气质线索（推测）' };
const comparisonBasis = { 'whole-appearance': '外观相似', 'local-color-appearance': '局部配色和外观',
  'outline-or-appearance': '轮廓（无有效轮廓时为外观）', palette: '配色',
  'palette-texture-appearance': '配色、纹理和外观', 'spatial-color': '空间色彩', 'text-model': '文本模型',
  'identity-luminance-hypothesis': '选区明暗结构相似（身份未确认）', 'mood-visual-hypothesis': '纹理、配色与构图（气质推测）' };
const methods = { browse: '', filename: '按文件名', 'color-layout': '按色彩和构图', 'chinese-clip-vit-b-16': '按画面' };
const methodLimits = { IMAGE_MODEL_FAILED: '图像模型推理失败，已回退',
  TEXT_MODEL_FAILED: '文本模型推理失败', TEXT_MODEL_UNAVAILABLE: '未使用文本模型',
  LOW_DISK_VISUAL_PAUSED: '空间不足，识图暂缓', VISUAL_WORKLOAD_PAUSED: '识图已暂停' };
const layouts = [
  ['grid', '网格', LayoutGrid], ['masonry', '瀑布流', GalleryVerticalEnd], ['list', '紧凑列表', List],
] as const;
export type Layout = typeof layouts[number][0];
export const initialView = { layout: 'grid' as Layout, size: 154, captions: true, left: true, right: true };

export function PictureTools({ view, change, pictures }: {
  view: typeof initialView; change: (view: typeof initialView) => void; pictures: boolean;
}) {
  return <div className="arsenal-tools">
    <IconButton aria-label="来源栏" title="来源栏" aria-pressed={view.left} variant="secondary"
      icon={<PanelLeft size={16} />} onClick={() => change({ ...view, left: !view.left })} />
    {pictures && <>
      {layouts.map(([id, name, Icon]) => <IconButton key={id} aria-label={name} title={name}
        aria-pressed={id === view.layout} icon={<Icon size={16} />} variant="secondary"
        onClick={() => change({ ...view, layout: id })} />)}
      <input type="range" aria-label="缩略图大小" min={86} max={264} value={view.size}
        onChange={event => change({ ...view, size: event.currentTarget.valueAsNumber })} />
      <IconButton aria-label="纯图模式" title="纯图模式" aria-pressed={!view.captions} variant="secondary"
        icon={<TextCursorInput size={16} />} onClick={() => change({ ...view, captions: !view.captions })} />
    </>}
    <IconButton aria-label="预览栏" title="预览栏" aria-pressed={view.right} variant="secondary"
      icon={<PanelRight size={16} />} onClick={() => change({ ...view, right: !view.right })} />
  </div>;
}

export async function loadCover(file: PictureFile, invoke: Invoke) {
  const request = { kind: 'thumbnail' as const, ...pictureFile(file) };
  let result = await invoke(typeof createImageBitmap === 'function' ? { ...request, preferBitmap: true } : request);
  if (result?.kind === 'cover') {
    // Encoding via toBlob can wait an entire idle cycle on a busy stage.
    // Only encode the small canvas synchronously, never the source image.
    const source = new Blob([new Uint8Array(result.bytes)], { type: result.mimeType });
    const bitmap = await createImageBitmap(source).catch(() => null);
    if (bitmap) {
      try {
        const url = thumbnailCanvas(bitmap, 256)?.toDataURL();
        if (url?.startsWith('data:image/')) return url;
      } finally { bitmap.close(); }
    }
    result = await invoke(request);
  }
  return result?.kind === 'thumbnail' ? 'data:image/png;base64,' + result.pngBase64 : null;
}

// Use the same visibility-first strategy as the project library. Discard work
// that has scrolled out before dispatch, and share a thumbnail for a file version.
function useCovers(root: RefObject<HTMLDivElement | null>, items: FlaLibraryPicture[], invoke: Invoke) {
  const [cache] = useState(() => new Map<string, string | null>());
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!root.current || typeof IntersectionObserver === 'undefined') return;
    let disposed = false, active = 0;
    const visible = new Map<string, FlaLibraryPicture>(), pending = new Set<string>();
    function pump() {
      for (const [key, file] of visible) {
        if (disposed || active >= 3) break;
        if (cache.has(key) || pending.has(key) || file.availability) continue;
        active++;
        pending.add(key);
        void loadCover(file, invoke).catch(() => null).then(url => {
          if (disposed) return;
          active--;
          pending.delete(key);
          cache.set(key, url);
          if (cache.size > 128) {
            const evict = [...cache.keys()].find(old => !visible.has(old));
            if (evict) cache.delete(evict);
          }
          refresh(n => n + 1);
          pump();
        });
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const file = items[Number(entry.target.getAttribute('data-cover-index'))];
        if (!file) continue;
        if (entry.isIntersecting) visible.set(pictureKey(file), file);
        else visible.delete(pictureKey(file));
      }
      pump();
    }, { root: root.current, rootMargin: '72px 0px' });
    // Start the new page immediately. A background window may wait a second
    // for the first observer delivery. Subsequent scrolling stays observer-driven.
    const viewport = root.current.getBoundingClientRect();
    root.current.querySelectorAll('[data-cover-index]').forEach((node, i) => {
      observer.observe(node);
      const file = items[i];
      if (!viewport.height || !file || cache.has(pictureKey(file))) return;
      const rect = node.getBoundingClientRect();
      if (rect.top < viewport.bottom && rect.bottom > viewport.top) visible.set(pictureKey(file), file);
    });
    pump();
    return () => { disposed = true; observer.disconnect(); };
  }, [root, cache, items, invoke]);
  return cache;
}

export function FlaPictureGrid({ page, invoke, view, selected, select, onRetrieve, more, locked, busy, show, choices }: {
  page: Pictures; invoke: Invoke; view: typeof initialView; selected?: FlaLibraryPicture;
  select(item: FlaLibraryPicture): void; onRetrieve?(item: FlaLibraryPicture): void; more(): void; locked: boolean; busy: boolean; show: boolean; choices?: Record<string, 'keep' | 'exclude'>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const cache = useCovers(root, page.items, invoke);
  const names = page.items.map(item => fileCaption(item.relativePath));
  const showNames = view.captions && (view.layout === 'list' || names.length <= 1 || new Set(names).size > 1);
  return <div className="arsenal-pictures" hidden={!show} ref={root} aria-label="图片结果">
    {page.method !== 'browse' && <div className="arsenal-method"
      title={page.modelVersion ? '模型文件版本：' + page.modelVersion +
        (page.textModelVersion ? ' · 文本：' + page.textModelVersion : '') : undefined}>
      {page.aspect && page.aspect !== 'appearance' && focusNames[page.aspect] + ' · '}
      {methods[page.method]}{page.limitations?.map(reason => ' · ' + methodLimits[reason])} · {page.items.length} 张{page.skipped > 0 && ' · 未读取 ' + page.skipped}
      {page.execution && <small> · {page.execution.configuredProvider === 'dml' ? '配置 DirectML（可能混用 CPU，实际显卡未核对）' : page.execution.configuredProvider === 'cpu' ? 'CPU 模型' : '未使用模型'}{page.execution.gpuFallback && ' · 显卡路径未采用，已回退'}{page.elapsedMs !== undefined && ' · 本批 ' + page.elapsedMs + ' ms'}{page.reusedFiles !== undefined && ' · 复用 ' + page.reusedFiles}</small>}
      {page.visualProgress && <small title="本窗口去重比较数量，非演员身份验证。"> · 已发现 {page.visualProgress.discovered} · 已比图 {page.visualProgress.compared} · 文本识图 {page.visualProgress.semanticCompared} · 待核对 {page.visualProgress.notCompared}{page.visualProgress.verificationUnknown > 0 && ' · 复核未完 ' + page.visualProgress.verificationUnknown}{page.visualProgress.outsideWindow === 'unknown' && ' · 窗口外待查'}</small>}
    </div>}
    {!!page.partSuggestions?.length && <div className="arsenal-method" role="group" aria-label="独立分项组合建议">
      <strong>本次扫描窗口的分项建议 · 尚未组合成品，不判定完整匹配</strong>
      {page.partSuggestions.map(part => <div key={part.referenceIndex}>
        <span title={part.reference.relativePath}>{part.reference.aspect ? focusNames[part.reference.aspect] : '外观'} · 参考 {leaf(part.reference.relativePath)}
          {part.reference.region && '（选区）'}</span>
        {part.candidate ? <Button type="button" variant="secondary" title={part.candidate.relativePath} disabled={locked}
          onClick={() => { const item = part.candidate; if (item) select({ relativePath: item.relativePath, sourceVersion: item.sourceVersion, related: item.related }); }}>
          {leaf(part.candidate.relativePath)} · {comparisonBasis[part.candidate.comparison.basis]} · {part.candidate.comparison.similarity.toFixed(2)}
        </Button> : <span> · 本窗口暂无可核对建议</span>}
      </div>)}
    </div>}
    <div className="arsenal-tiles" data-layout={view.layout} data-captions={view.captions}
      style={{ '--cover-size': view.size + 'px' } as CSSProperties}>
      {page.items.map((item, i) => {
        const key = pictureKey(item), url = cache.get(key);
        return <button key={key} type="button" data-cover-index={i} aria-label={leaf(item.relativePath)}
          title={[item.relativePath, ...(item.comparisons ?? []).map(row =>
            (row.avoid ? '变化' : '保留') + ' · ' + comparisonBasis[row.basis] + ' · ' + row.similarity.toFixed(2) + ' · 权重 ' + row.weight),
            ...(item.comparisons?.length ? ['仅相似依据，不确认演员身份或气质'] : [])].join('\n')} aria-pressed={!!selected && pictureKey(selected) === key}
          onClick={() => select(item)} disabled={locked}>
          <span className="arsenal-cover">
            {url ? <img src={url} alt="" draggable={false} /> :
              <Image size={20} aria-label={item.availability === 'cloud-only' ? '仅云端' : item.availability === 'unknown' ? '到件待核对' : url === null ? '无法读取' : '载入中'} />}
            {!!item.related.length && <span title="有同名源文件"><FileStack size={14} /></span>}
          </span>
          {choices?.[key] && <span className="arsenal-caption">{choices[key] === 'keep' ? '本轮保留' : '本轮排除'}</span>}
          {showNames && names[i] && <span className="arsenal-caption">{names[i]}</span>}
          {item.comparisons?.some(row => row.candidateRegion) && <span className="arsenal-caption" title="同相对位置比较，分数仅为相似度，不代表身份或气质确认">
            {item.comparisons.map((row, j) => <span key={j} style={{ display: 'block' }}>
              {row.avoid ? '变化' : '保留'} · {comparisonBasis[row.basis]} · {row.similarity.toFixed(2)}
            </span>)}
          </span>}
        </button>;
      })}
    </div>
    {selected?.availability === 'cloud-only' && onRetrieve && <Button disabled={locked || busy} variant="secondary"
      onClick={() => onRetrieve(selected)}>取回云端素材 · {leaf(selected.relativePath)}</Button>}
    {selected?.availability === 'unknown' && <span role="status">请在同步目录核对是否已到本机。</span>}
    {!busy && !page.items.length && <span>没有匹配的图片</span>}
    {!busy && page.next !== null && <Button variant="secondary" onClick={more}>继续查找</Button>}
  </div>;
}
