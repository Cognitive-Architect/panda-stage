import { useState } from 'react';
import type { ImageAsset, Layer, Project } from '../../../domain';
import type { CompositionCrop } from '../../../domain/models/compositionCrop';
import { inspectGapTarget, listRegisteredGapDonors, listRegisteredGapFrameDonors } from '../../../domain/services/LocalGapPatchService';
import type { GenesisVisualEdit } from '../../../shared/genesis-visual-api';
import { Button } from '../../ui';

export function LocalGapPatchControls({ project, shotId, layer, busy, preview, invalidate }: {
  project: Project; shotId: string; layer: Layer; busy: boolean;
  preview(edit: GenesisVisualEdit): void; invalidate(): void;
}) {
  const [opened, setOpened] = useState(false);
  const [fields, setFields] = useState({ x: '', y: '', width: '', height: '' });
  const [mode, setMode] = useState<'registered-hidden' | 'registered-frame' | 'inferred-color'>('registered-hidden');
  const [donorId, setDonorId] = useState('');
  const [frameKey, setFrameKey] = useState('');
  const [color, setColor] = useState('#999999');
  const [note, setNote] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
  const original = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === assetId);
  if (!original) return null;
  const provenance = original.derivedSource?.gapPatch;
  if (provenance) return <details><summary>独立缺口补片的依据</summary>
    <p>{provenance.basis === 'registered-hidden' ? '登记隐藏原画的裁片（内容适配需看片）' : provenance.basis === 'registered-frame' ? '登记序列原画裁片 · 源帧 ' + provenance.sourceFrameIndex + '（内容适配需看片）' :
      provenance.basis === 'supplement' ? '补件候选 · ' + provenance.candidateSha256.slice(0, 12) : '推测补色 · ' + provenance.note}
      {' · 原件像素范围 ' + JSON.stringify(provenance.crop)}</p>
    <p>来源版本 {provenance.sourceSha256.slice(0, 12)} · 目标原件版本 {provenance.targetSha256.slice(0, 12)}</p>
    <p>此为独立普通图片图层，可用原有图层显隐、位置和撤销操作单独处理；换源后旧补片依据仍在旧素材中。</p>
  </details>;
  if (!inspectGapTarget(project, shotId, layer.id)) return null;
  const donors = opened ? listRegisteredGapDonors(project, shotId, layer.id) : [];
  const donor = donors.find(row => row.layerId === donorId);
  const frameDonors = opened ? listRegisteredGapFrameDonors(project,shotId,layer.id) : [];
  const frameId = (row: typeof frameDonors[number]) => JSON.stringify([row.layerId,row.animationId,row.sourceFrameIndex,row.asset.sha256,row.animationSha256]);
  const selectedFrame = frameDonors.find(row=>frameId(row)===frameKey);
  const numeric = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Number(value)])) as CompositionCrop;
  const crop = Object.values(fields).every(value => value.trim()) && Object.values(numeric).every(Number.isSafeInteger) &&
    numeric.x >= 0 && numeric.y >= 0 && numeric.width > 0 && numeric.height > 0 &&
    numeric.x + numeric.width <= original.width && numeric.y + numeric.height <= original.height &&
    numeric.width * numeric.height < original.width * original.height ? numeric : undefined;
  function request() {
    if (!crop || !original?.sha256) return;
    if (mode === 'registered-hidden' && donor?.asset.sha256) preview({ kind: 'gap-patch', shotId, layerId: layer.id,
      sourceSha256: original.sha256, crop, fill: { kind: mode, layerId: donor.layerId, sourceSha256: donor.asset.sha256 } });
    else if (mode === 'registered-frame' && selectedFrame?.asset.sha256) preview({kind:'gap-patch',shotId,layerId:layer.id,
      sourceSha256:original.sha256,crop,fill:{kind:mode,layerId:selectedFrame.layerId,animationId:selectedFrame.animationId,
        animationSha256:selectedFrame.animationSha256,sourceFrameIndex:selectedFrame.sourceFrameIndex,sourceSha256:selectedFrame.asset.sha256}});
    else if (mode === 'inferred-color' && reviewed && note.trim()) preview({ kind: 'gap-patch', shotId, layerId: layer.id,
      sourceSha256: original.sha256, crop, fill: { kind: mode, color, note: note.trim(), confirmedNoSuitableOriginal: true } });
  }
  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>局部缺口：先查原画，再补色</summary>
    {opened && <>
      <p>在静态原件上圈出缺口。优先检查同一镜头内已隐藏、原图尺寸与登记位置完全相同的 PNG；也可明确选择同登记、完整画幅且已导入的隐藏序列 PNG 源画格；不推断其他画格的位置或人物结构。</p>
      <p>源图 {original.width} × {original.height} px（左上角为原点）。先按画布及已知源图范围填写局部；实际裁片只在确认本机文件后通过正式试演显示。</p>
      {([['x', '左'], ['y', '上'], ['width', '宽'], ['height', '高']] as const).map(([key, label]) =>
        <label key={key}>{label}<input aria-label={'缺口' + label} type="number" min={key === 'x' || key === 'y' ? 0 : 1}
          value={fields[key]} disabled={busy} onChange={event => {
            invalidate(); setReviewed(false); setFields(old => ({ ...old, [key]: event.target.value }));
          }} /></label>)}
      <label>登记隐藏来源<select aria-label="隐藏原画来源" value={donorId} disabled={busy} onChange={event => {
        invalidate(); setReviewed(false); setDonorId(event.target.value);
      }}>
        <option value="">选择隐藏原件</option>
        {donors.map(row => <option value={row.layerId} key={row.layerId}>{row.name} · {row.asset.name}</option>)}
      </select></label>
      {!donors.length && <p>没有符合当前登记的隐藏静态 PNG。</p>}
      <label>其他已登记源画格<select aria-label="登记序列源画格" value={frameKey} disabled={busy} onChange={event=>{
        invalidate();setReviewed(false);setFrameKey(event.target.value);
      }}><option value="">选择确切源画格</option>{frameDonors.map(row=><option key={frameId(row)} value={frameId(row)}>{row.name} · 源帧 {row.sourceFrameIndex} · {row.asset.name}</option>)}</select></label>
      <p>仅列首 48 个符合登记的候选；画格内容适配及连续运动仍需试看。</p>
      {donor && <p>已选择登记隐藏原件 {donor.asset.name}，版本 {donor.asset.sha256?.slice(0, 12)}。仅正式试演核对本机字节。</p>}
      <label>补片依据<select aria-label="补片依据" value={mode} disabled={busy} onChange={event => {
        invalidate(); setReviewed(false); setMode(event.target.value as typeof mode);
      }}><option value="registered-hidden">采用登记隐藏图层裁片</option><option value="registered-frame">采用登记序列画格裁片</option><option value="inferred-color">推测补色（非原画）</option></select></label>
      {mode === 'inferred-color' && <>
        <label><input type="checkbox" checked={reviewed} disabled={busy} onChange={event => {
          invalidate(); setReviewed(event.target.checked);
        }} />我已核对隐藏候选及可用原画，没有适用此处的原画。</label>
        <label>补片颜色<input type="color" value={color} disabled={busy} onChange={event => {
          invalidate(); setColor(event.target.value);
        }} /></label>
        <label>推测理由<input aria-label="推测理由" value={note} maxLength={400} disabled={busy} onChange={event => {
          invalidate(); setNote(event.target.value);
        }} /></label>
      </>}
      <Button variant="secondary" disabled={busy || !crop || (mode === 'registered-hidden' ? !donor : mode === 'registered-frame' ? !selectedFrame : !reviewed || !note.trim())}
        onClick={request}>预演独立缺口补片</Button>
      <p>试算仅新增一层局部补片，不改原件、隐藏来源或已有其他补片。</p>
    </>}
  </details>;
}
