import { useState } from 'react';
import type { ImageAsset, Layer, Project } from '../../../domain';
import type { CompositionCrop } from '../../../domain/models/compositionCrop';
import type { GenesisVisualEdit, PropExternalReview } from '../../../shared/genesis-visual-api';
import { Button } from '../../ui';
import { AssetReferenceRegionPicker } from '../assets/AssetVideoReference';

type ExternalReviewEdit = Extract<GenesisVisualEdit, { kind: 'prop-external-review' }>;
type ExternalApproval = { key: string; bounds: NonNullable<ExternalReviewEdit['bounds']> };
export function LocalPropControls({ project, projectRoot, shotId, layer, busy, preview, review, invalidate }: {
  project: Project; projectRoot: string; shotId: string; layer: Layer; busy: boolean;
  preview(edit: GenesisVisualEdit): void; review?: PropExternalReview; invalidate(): void;
}) {
  const [opened, setOpened] = useState(false);
  const [region, setRegion] = useState<CompositionCrop>();
  const [foreground, setForeground] = useState<'crop' | 'placeholder' | 'imported'>('crop');
  const [material, setMaterial] = useState('');
  const [repair, setRepair] = useState<'color-fill' | 'clean-plate'>('color-fill');
  const [plate, setPlate] = useState('');
  const [fill, setFill] = useState('#8b8c81');
  const [placeholder, setPlaceholder] = useState('#777777');
  const [approval, setApproval] = useState<ExternalApproval>();
  const [cost, setCost] = useState('0');
  const [attempts, setAttempts] = useState('1');
  const [currency, setCurrency] = useState('CNY');
  const shot = project.shots.find(row => row.id === shotId);
  const registered = layer.localProp;
  if (!shot || (!registered && shot.backgroundLayerId !== layer.id) || layer.source.kind !== 'asset') return null;
  const assetId = registered ? registered.sourceAssetId : layer.source.assetId;
  const original = project.assets.find((asset): asset is ImageAsset => asset.kind === 'image' && asset.id === assetId);
  const crop = registered?.crop ?? region;
  const images = project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image' && asset.id !== assetId && !!asset.sha256);
  const version = registered?.sourceVersion ?? original?.sha256;
  const source = crop && version ? { shotId, crop, sourceVersion: version, backgroundLayerId: registered?.backgroundLayerId ?? layer.id } : undefined;
  const externalScope = { currency, costMinor: Number(cost), attempts: Number(attempts) };
  const requestValid = /^[A-Z]{3}$/u.test(currency) && cost.trim() !== '' && Number.isSafeInteger(externalScope.costMinor) &&
    externalScope.costMinor >= 0 && externalScope.costMinor <= 1_000_000_000 &&
    Number.isSafeInteger(externalScope.attempts) && externalScope.attempts >= 1 && externalScope.attempts <= 32;
  const approvalKey = JSON.stringify([project.id, projectRoot, shotId, layer.id, assetId, source?.sourceVersion]);
  const approved = approval?.key === approvalKey ? approval.bounds : undefined;
  const declareBounds = (enabled: boolean) => {
    invalidate();
    setApproval(enabled && source && requestValid ? { key: approvalKey,
      bounds: { allowedCrop: { ...source.crop }, currency, maxCostMinor: externalScope.costMinor, maxAttempts: externalScope.attempts } } : undefined);
  };
  const requestExternal = () => {
    if (!source) return;
    preview({ ...source, kind: 'prop-external-review', ...(registered ? { propLayerId: layer.id } : {}),
      ...(approved && requestValid ? { bounds: approved, requested: externalScope } : {}) });
  };
  const chooseRegion = (picked: { x: number; y: number; width: number; height: number }) => {
    if (!original) return;
    const x = Math.floor(picked.x * original.width), y = Math.floor(picked.y * original.height);
    const right = Math.min(original.width, Math.ceil((picked.x + picked.width) * original.width));
    const bottom = Math.min(original.height, Math.ceil((picked.y + picked.height) * original.height));
    invalidate();
    setRegion({ x, y, width: right - x, height: bottom - y });
  };
  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>{registered ? '独立道具的来源与补件' : '把桌子拆为独立道具'}</summary>
    {opened && <>
      {registered ? <>
        <p>来自 {original?.name ?? '已记录的背景原图'} · {registered.crop.width} × {registered.crop.height}。可人工导入后使用上方“更换视觉来源”。</p>
        <Button disabled={busy || layer.locked} variant="secondary" onClick={() =>
          preview({ kind: 'prop-placeholder', shotId, layerId: layer.id, color: placeholder })}>预演退回占位</Button>
      </> : original ? <>
        <p>在原图上圈出桌子。矩形内的其他像素也会一并裁出。</p>
        <AssetReferenceRegionPicker asset={original} projectRoot={projectRoot}
          region={region && { x: region.x / original.width, y: region.y / original.height,
            width: region.width / original.width, height: region.height / original.height }}
          onPickRegion={chooseRegion} />
        <label>独立外观 <select value={foreground} onChange={event => { invalidate(); setForeground(event.target.value as typeof foreground); }}>
          <option value="crop">本地裁片（PNG）</option><option value="placeholder">先用占位</option><option value="imported">已有独立图片</option>
        </select></label>
        {foreground === 'placeholder' && <label>占位颜色 <input type="color" value={placeholder} onChange={event => { invalidate(); setPlaceholder(event.target.value); }} /></label>}
        {foreground === 'imported' && <label>与框选同尺寸的成品 <select value={material} onChange={event => { invalidate(); setMaterial(event.target.value); }}>
          <option value="">选择</option>
          {images.filter(asset => crop && asset.width === crop.width && asset.height === crop.height).map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
        </select></label>}
        <label>背景缺口 <select value={repair} onChange={event => { invalidate(); setRepair(event.target.value as typeof repair); }}>
          <option value="color-fill">指定颜色补缺（暂用）</option><option value="clean-plate">已有清洁底图</option>
        </select></label>
        {repair === 'color-fill' ? <label>补缺颜色 <input type="color" value={fill} onChange={event => { invalidate(); setFill(event.target.value); }} /></label>
          : <label>原图同尺寸底图 <select value={plate} onChange={event => { invalidate(); setPlate(event.target.value); }}>
            <option value="">选择</option>
            {images.filter(asset => asset.width === original.width && asset.height === original.height)
              .map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
          </select></label>}
        <Button disabled={busy || !source || foreground === 'imported' && !material || repair === 'clean-plate' && !plate}
          onClick={() => source && preview({ ...source, kind: 'prop-cutout',
            foreground: foreground === 'crop' ? { kind: 'crop' } : foreground === 'placeholder' ? { kind: 'placeholder', color: placeholder }
              : { kind: 'imported', assetId: material },
            repair: repair === 'color-fill' ? { kind: 'color-fill', color: fill } : { kind: 'clean-plate', assetId: plate },
          })}>预演独立道具</Button>
      </> : <p>当前背景原件不可核对。</p>}
      <details>
        <summary>只核对外制范围</summary>
        <p>不会调用服务或传出图片。未核准时请直接使用本地占位或人工导入。</p>
        {crop && <p>核对局部：左 {crop.x}，上 {crop.y}，宽 {crop.width}，高 {crop.height}（原图像素）。</p>}
        <label>货币 <input maxLength={3} value={currency} onChange={event => { invalidate(); setCurrency(event.target.value.toUpperCase()); }} /></label>
        <label>金额上限（最小货币单位） <input type="number" min={0} value={cost} onChange={event => { invalidate(); setCost(event.target.value); }} /></label>
        <label>最多次数 <input type="number" min={1} max={32} value={attempts} onChange={event => { invalidate(); setAttempts(event.target.value); }} /></label>
        <label><input type="checkbox" checked={!!approved} disabled={!approved && (!source || !requestValid)}
          onChange={event => declareBounds(event.target.checked)} />我已核对明确允许这块局部与以上预算和次数</label>
        {approved && <p>已核准范围 {approved.allowedCrop.width} × {approved.allowedCrop.height}；{approved.currency} {approved.maxCostMinor}，至多 {approved.maxAttempts} 次。</p>}
        <Button variant="secondary" disabled={busy || !source} onClick={requestExternal}>核对，不发送</Button>
        {review && <p role="status">{review.reason}</p>}
      </details>
    </>}
  </details>;
}
