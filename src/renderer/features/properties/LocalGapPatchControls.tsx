import { useState } from 'react';
import type { ImageAsset, Layer, Project } from '../../../domain';
import type { CompositionCrop } from '../../../domain/models/compositionCrop';
import { gapAttachmentOptions, gapPatchLabel, inspectGapTarget, listGapBorrowDonors,
  listRegisteredGapDonors, listRegisteredGapFrameDonors, type GapPatchEdit } from '../../../domain/services/LocalGapPatchService';
import type { GenesisVisualEdit } from '../../../shared/genesis-visual-api';
import { Button } from '../../ui';
import { timelineUiStore } from '../timeline/timelineUiStore';

type Props = { project: Project; shotId: string; layer: Layer; busy: boolean;
  preview(edit: GenesisVisualEdit): void; invalidate(): void };
type Finish = NonNullable<GapPatchEdit['finish']>;
type Record = NonNullable<NonNullable<ImageAsset['derivedSource']>['gapPatch']>;
const route = { 'registered-shot': '别镜原画', 'registered-version': '备用版原画', similar: '相似件' };
const cropLabels = [['x', '左'], ['y', '上'], ['width', '宽'], ['height', '高']] as const;

export function LocalGapPatchControls(props: Props) {
  const { project, shotId, layer } = props;
  const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
  const image = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === assetId);
  if (!image) return null;
  const entry = image.derivedSource?.gapPatch;
  const target = inspectGapTarget(project, shotId, entry?.targetLayerId ?? layer.id);
  return <>
    {entry && <details><summary>独立缺口补片的依据</summary>
      <p>{gapPatchLabel(entry)}</p>
      <p>原件范围 {entry.crop.x}, {entry.crop.y} · {entry.crop.width} × {entry.crop.height}</p>
      <p>来源 {entry.sourceSha256.slice(0, 12)} · 底图 {entry.targetSha256.slice(0, 12)}</p>
      {entry.finish && <p>柔边 {entry.finish.feather} px · RGB {entry.finish.red}, {entry.finish.green}, {entry.finish.blue} {entry.finish.note}</p>}
      {entry.interval && <p>{entry.interval.startMs}–{entry.interval.endMs} ms</p>}
      {entry.follow && <p>{layer.parentLayerId === entry.follow.layerId ? '跟随挂点' : '静态保留'} · {entry.follow.timeMs} ms</p>}
    </details>}
    {target && (!entry || (!layer.locked && entry.shotId === shotId && entry.targetSha256 === target.original.sha256)) &&
      <GapEditor {...props} target={target} entry={entry} replacing={entry && image.sha256 ? { layerId: layer.id, assetSha256: image.sha256 } : undefined} />}
  </>;
}

function GapEditor({ project, shotId, target, busy, preview, invalidate, entry, replacing }: Props & {
  target: NonNullable<ReturnType<typeof inspectGapTarget>>; entry?: Record; replacing?: GapPatchEdit['replace'];
}) {
  const { original, shot } = target;
  const layerId = target.target.id;
  const [opened, setOpened] = useState(false);
  const [fields, setFields] = useState({ x: '', y: '', width: '', height: '' });
  const [mode, setMode] = useState<GapPatchEdit['fill']['kind']>('registered-hidden');
  const [donorId, setDonorId] = useState('');
  const [frameKey, setFrameKey] = useState('');
  const [borrowKey, setBorrowKey] = useState('');
  const [sample, setSample] = useState({ x: '', y: '' });
  const [color, setColor] = useState('#999999');
  const [note, setNote] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [finish, setFinish] = useState<Finish>(entry?.finish ?? { feather: 0, direction: 'original', red: 0, green: 0, blue: 0 });
  const [follow, setFollow] = useState<GapPatchEdit['follow']>();
  const [interval, setIntervalRange] = useState<GapPatchEdit['interval']>();
  const [alternatives, setAlternatives] = useState<GapPatchEdit[]>([]);
  const donors = opened ? listRegisteredGapDonors(project, shotId, layerId) : [];
  const donor = donors.find(row => row.layerId === donorId);
  const frameDonors = opened ? listRegisteredGapFrameDonors(project, shotId, layerId) : [];
  const frameId = (row: typeof frameDonors[number]) => JSON.stringify([row.layerId, row.animationId, row.sourceFrameIndex, row.asset.sha256, row.animationSha256]);
  const selectedFrame = frameDonors.find(row => frameId(row) === frameKey);
  const borrowed = opened ? listGapBorrowDonors(project, shotId, layerId) : [];
  const borrowId = (row: typeof borrowed[number]) => [row.shotId, row.takeId, row.layerId, row.asset.sha256].join('/');
  const selected = borrowed.find(row => borrowId(row) === borrowKey);
  const numeric = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Number(value)])) as CompositionCrop;
  const crop = entry?.crop ?? (Object.values(fields).every(value => value.trim()) && Object.values(numeric).every(Number.isSafeInteger) &&
    numeric.x >= 0 && numeric.y >= 0 && numeric.width > 0 && numeric.height > 0 &&
    numeric.x + numeric.width <= original.width && numeric.y + numeric.height <= original.height &&
    numeric.width * numeric.height < original.width * original.height ? numeric : undefined);
  const pickLocation = mode === 'nearby' || (mode === 'borrowed' && !!selected);
  function choice(): GapPatchEdit['fill'] | undefined {
    if (!crop) return;
    if (mode === 'registered-hidden' && donor?.asset.sha256) return { kind: mode, layerId: donor.layerId, sourceSha256: donor.asset.sha256 };
    if (mode === 'registered-frame' && selectedFrame?.asset.sha256) return { kind: mode, layerId: selectedFrame.layerId,
      animationId: selectedFrame.animationId, animationSha256: selectedFrame.animationSha256,
      sourceFrameIndex: selectedFrame.sourceFrameIndex, sourceSha256: selectedFrame.asset.sha256 };
    if (mode === 'inferred-color' && reviewed && note.trim()) return { kind: mode, color, note: note.trim(), confirmedNoSuitableOriginal: true };
    if (pickLocation && !Object.values(sample).every(value => value.trim() && Number.isSafeInteger(Number(value)) && Number(value) >= 0)) return;
    const sourceX = pickLocation ? Number(sample.x) : crop.x, sourceY = pickLocation ? Number(sample.y) : crop.y;
    if (mode === 'nearby') return { kind: mode, sourceX, sourceY };
    if (mode === 'borrowed' && selected?.asset.sha256) return { kind: mode, route: selected.route, shotId: selected.shotId,
      takeId: selected.takeId, layerId: selected.layerId, sourceSha256: selected.asset.sha256, sourceX, sourceY };
  }
  const fill = choice();
  function request() {
    if (!crop || !original.sha256 || !fill) return;
    const edit: GapPatchEdit = { kind: 'gap-patch', shotId, layerId, sourceSha256: original.sha256, crop, fill,
      ...(finish.feather || finish.red || finish.green || finish.blue || finish.direction !== 'original' || finish.note ? { finish } : {}),
      ...(replacing ? { replace: replacing } : { interval, follow }) };
    setAlternatives(rows => rows.some(row => JSON.stringify(row) === JSON.stringify(edit)) ? rows : [...rows, edit]);
    preview(edit);
  }
  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>{entry ? '原位换源' : '局部缺口'}</summary>
    {opened && <>
      {entry ? <p>{entry.crop.width} × {entry.crop.height} px</p> : <>
        <p>{original.width} × {original.height} px</p>
        {cropLabels.map(([key, label]) => <label key={key}>{label}<input aria-label={'缺口' + label} type="number"
          min={key === 'x' || key === 'y' ? 0 : 1} value={fields[key]} disabled={busy} onChange={event => {
            invalidate(); setReviewed(false); setFields(old => ({ ...old, [key]: event.target.value }));
          }} /></label>)}
      </>}
      <label>补片依据<select aria-label="补片依据" value={mode} disabled={busy} onChange={event => {
        invalidate(); setReviewed(false); setMode(event.target.value as typeof mode);
      }}>
        <option value="registered-hidden">隐藏原画 · {donors.length}</option>
        <option value="registered-frame">登记画格 · {frameDonors.length}</option>
        <option value="borrowed">别镜、备用版与相似件 · {borrowed.length}</option>
        <option value="nearby">邻近纹理</option>
        <option value="inferred-color">推测补色</option>
      </select></label>
      <select hidden={mode !== 'registered-hidden'} aria-label="隐藏原画来源" value={donorId} disabled={busy} onChange={event => {
        invalidate(); setReviewed(false); setDonorId(event.target.value);
      }}><option value="">选择隐藏原件</option>{donors.map(row =>
        <option value={row.layerId} key={row.layerId}>{row.name} · {row.asset.name}</option>)}</select>
      <select hidden={mode !== 'registered-frame'} aria-label="登记序列源画格" value={frameKey} disabled={busy} onChange={event => {
        invalidate(); setReviewed(false); setFrameKey(event.target.value);
      }}><option value="">选择确切源画格</option>{frameDonors.map(row =>
        <option key={frameId(row)} value={frameId(row)}>{row.name} · 源帧 {row.sourceFrameIndex} · {row.asset.name}</option>)}</select>
      {mode === 'borrowed' && <select aria-label="跨镜供图" value={borrowKey} disabled={busy}
        onChange={e => { invalidate(); setBorrowKey(e.target.value); setSample({ x: String(crop?.x ?? 0), y: String(crop?.y ?? 0) }); }}>
        <option value="">选择供图</option>
        {borrowed.map(row => <option key={borrowId(row)} value={borrowId(row)}>{route[row.route]} · {row.name}</option>)}
      </select>}
      {pickLocation && <>
        {(['x','y'] as const).map(axis => <label key={axis}>{axis === 'x' ? '取样左' : '取样上'}
          <input type="number" min={0} aria-label={axis === 'x' ? '取样左' : '取样上'} disabled={busy} value={sample[axis]}
            onChange={e => { invalidate(); setSample({ ...sample, [axis]: e.target.value }); }} /></label>)}
        {mode === 'nearby' && crop && [['左', -crop.width, 0], ['右', crop.width, 0], ['上', 0, -crop.height], ['下', 0, crop.height]].map(([label, dx, dy]) => {
          const x = crop.x + Number(dx), y = crop.y + Number(dy);
          if (x < 0 || y < 0 || x + crop.width > original.width || y + crop.height > original.height) return null;
          return <Button key={label} variant="secondary" disabled={busy} onClick={() => {
            invalidate(); setSample({ x: String(x), y: String(y) });
          }}>借{label}侧</Button>;
        })}
      </>}
      {mode === 'inferred-color' && <>
        <label><input type="checkbox" checked={reviewed} disabled={busy} onChange={event => {
          invalidate(); setReviewed(event.target.checked);
        }} />已检查原画，没有合适供图</label>
        <label>补片颜色<input type="color" value={color} disabled={busy} onChange={event => {
          invalidate(); setColor(event.target.value);
        }} /></label>
        <label>推测理由<input aria-label="推测理由" value={note} maxLength={400} disabled={busy} onChange={event => {
          invalidate(); setNote(event.target.value);
        }} /></label>
      </>}
      <details><summary>接缝与色差</summary>
        <select aria-label="纹理方向" value={finish.direction} disabled={busy}
          onChange={e => { invalidate(); setFinish({ ...finish, direction: e.target.value as Finish['direction'] }); }}>
          <option value="original">保留方向</option><option value="mirror-x">左右翻</option>
          <option value="mirror-y">上下翻</option><option value="turn">转 180°</option>
        </select>
        {([['feather','柔边'],['red','红'],['green','绿'],['blue','蓝']] as const).map(([field,label]) =>
          <label key={field}>{label}<input type="number" aria-label={label} min={field === 'feather' ? 0 : -255}
            value={finish[field]} disabled={busy} onChange={e => { invalidate(); setFinish({ ...finish, [field]: Number(e.target.value) }); }} /></label>)}
        <input aria-label="手修说明" placeholder="手修说明" maxLength={400} value={finish.note ?? ''} disabled={busy}
          onChange={e => { invalidate(); setFinish({ ...finish, note: e.target.value || undefined }); }} />
      </details>
      {!entry && <details><summary>跟随与分段</summary>
        <select aria-label="跟随对象" value={follow?.layerId ?? ''} disabled={busy} onChange={e => {
          invalidate(); setFollow(e.target.value ? { layerId: e.target.value, timeMs: Math.round(timelineUiStore.getSnapshot().currentTimeMs) } : undefined);
        }}><option value="">固定在底图</option>{shot.layers.filter(row => row.id !== layerId && row.id !== shot.backgroundLayerId)
          .map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select>
        {follow && <select aria-label="跟随部件" disabled={busy} value={follow.attachment ?? ''} onChange={e => {
          invalidate(); setFollow({ ...follow, attachment: e.target.value || undefined });
        }}><option value="">图层整体</option>{gapAttachmentOptions(project, shotId, follow.layerId, follow.timeMs)
          .map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select>}
        <label><input type="checkbox" checked={!!interval} disabled={busy} onChange={e => {
          invalidate(); setIntervalRange(e.target.checked ? { startMs: 0, endMs: shot.durationMs } : undefined);
        }} />限定时段</label>
        {interval && (['startMs', 'endMs'] as const).map(key => <label key={key}>{key === 'startMs' ? '入点 ms' : '出点 ms'}
          <input type="number" disabled={busy} min={0} max={shot.durationMs} value={interval[key]}
            onChange={e => { invalidate(); setIntervalRange({ ...interval, [key]: Number(e.target.value) }); }} /></label>)}
      </details>}
      <Button variant="secondary" disabled={busy || !fill} onClick={request}>{entry ? '预演原位换源' : '预演独立缺口补片'}</Button>
      {alternatives.length > 1 && <select aria-label="重看方案" value="" disabled={busy} onChange={e => {
        const chosen = alternatives[Number(e.target.value)];
        if (chosen) preview(chosen);
      }}><option disabled value="">重看方案</option>{alternatives.map((row, index) =>
        <option value={index} key={index}>方案 {index + 1} · {row.crop.x}, {row.crop.y}</option>)}</select>}
    </>}
  </details>;
}
