import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import type { VideoAsset } from '../../../domain/models/asset';
import type { ActionReferenceRegion } from '../../../domain/models/actionReference';
import { replaceEnsembleReferenceMark, type EnsembleReference, type EnsembleReferenceInput } from '../../../domain/models/ensembleReference';
import { AssetVideoReference } from '../assets/AssetVideoReference';
import { Button } from '../../ui';

type Mark = EnsembleReferenceInput['subjects'][number]['marks'][number];
type Draft = { assetId: string; expectedSha256: string; firstFrame: number; lastFrame: number; primaryLayerId?: string;
  subjects: Record<string, { region?: ActionReferenceRegion; regionFrame?: number; marks: Mark[] }>; handoffFrames: number[] };
export type { Draft as EnsembleReferenceDraft };

export function prepareEnsembleReferenceDraft(project: Project, picked: readonly string[], draft: Draft): EnsembleReferenceInput {
  const asset = project.assets.find(asset => asset.id === draft.assetId);
  if (asset?.kind !== 'video' || asset.sha256 !== draft.expectedSha256) throw Error('请选择有可信版本的参考片。');
  return { assetId: asset.id, expectedSha256: draft.expectedSha256, firstFrame: draft.firstFrame, lastFrame: draft.lastFrame,
    primaryLayerId: draft.primaryLayerId, handoffFrames: draft.handoffFrames,
    subjects: picked.map(layerId => {
      const subject = draft.subjects[layerId];
      if (!subject?.region || subject.regionFrame === undefined) throw Error('请先分别圈定选中的演员和道具。');
      return { layerId, region: subject.region, regionFrame: subject.regionFrame, marks: subject.marks };
    }) };
}

export function EnsembleReferencePanel({ project, projectRoot, shot, picked, draft, setDraft }: {
  project: Project; projectRoot: string; shot: Shot; picked: readonly string[];
  draft?: Draft; setDraft(draft: Draft | undefined): void;
}) {
  const [active, setActive] = useState('');
  const [frame, setFrame] = useState(0);
  const [tool, setTool] = useState<'region' | 'point'>('region');
  const videos = project.assets.filter((asset): asset is VideoAsset => asset.kind === 'video' && Boolean(asset.sha256));
  const subjects = shot.layers.filter(layer => picked.includes(layer.id));
  const selected = subjects.find(layer => layer.id === active) ?? subjects[0];
  const video = videos.find(asset => asset.id === draft?.assetId);
  const saved = selected && draft?.subjects[selected.id];
  const count = video?.videoTiming.presentationTicks.length ?? 0;
  const observation = saved?.marks.find(mark => mark.frame === frame);
  function updateMark(mark: Mark) {
    if (!draft || !selected || !saved?.region) return;
    setDraft({ ...draft, subjects: { ...draft.subjects, [selected.id]: {
      ...saved, marks: replaceEnsembleReferenceMark(saved.marks, mark),
    } } });
  }
  return <details><summary>参考片的演员、道具与交接</summary>
    <label>参考片<select aria-label="多人表演参考片" value={draft?.assetId ?? ''} onChange={event => {
      const next = videos.find(asset => asset.id === event.target.value);
      setFrame(0); setTool('region');
      setDraft(next?.sha256 ? { assetId: next.id, expectedSha256: next.sha256, firstFrame: 0, lastFrame: Math.min(143, next.videoTiming.presentationTicks.length - 1),
        subjects: {}, handoffFrames: [] } : undefined);
    }}><option value="">不附参考片</option>{videos.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}</select></label>
    {draft && video && <>
      <label>取用<select value={draft.primaryLayerId ?? ''} onChange={event =>
        setDraft({ ...draft, primaryLayerId: event.target.value || undefined })}>
        <option value="">保留全体表演</option>
        {subjects.filter(layer => layer.source.kind === 'character').map(layer =>
          <option key={layer.id} value={layer.id}>只取 {layer.name}</option>)}
      </select></label>
      <label>圈选对象<select value={selected?.id ?? ''} onChange={event => setActive(event.target.value)}>
        {subjects.map(layer => <option key={layer.id} value={layer.id}>{layer.name}{draft.subjects[layer.id]?.region ? '（已圈）' : ''}</option>)}
      </select></label>
      <label>参考标注方式<select value={tool} onChange={event => setTool(event.target.value === 'point' ? 'point' : 'region')}>
        <option value="region">拖框圈定对象</option><option value="point">点取手或道具位置</option>
      </select></label>
      <AssetVideoReference key={video.id} asset={video} projectRoot={projectRoot} region={saved?.regionFrame === frame ? saved.region : undefined} onSample={setFrame}
        onPickRegion={tool === 'region' && selected ? region => setDraft({ ...draft, subjects: {
          ...draft.subjects, [selected.id]: { marks: saved?.marks ?? [], regionFrame: frame, region },
        } }) : undefined}
        onPickNormalizedPoint={tool === 'point' ? (sample, point) => updateMark({ frame: sample, kind: 'point', point }) : undefined} />
      <div className="rehearsal-workbench-row">
        <Button type="button" variant="secondary" disabled={frame > draft.lastFrame} onClick={() =>
          setDraft({ ...draft, firstFrame: frame })}>用当前帧作起点</Button>
        <Button type="button" variant="secondary" disabled={frame < draft.firstFrame || frame - draft.firstFrame >= 144 || frame >= count}
          onClick={() => setDraft({ ...draft, lastFrame: frame })}>用当前帧作终点</Button>
        <span>第 {draft.firstFrame + 1}–{draft.lastFrame + 1} 帧</span>
      </div>
      <div className="rehearsal-workbench-row">
        <Button type="button" variant="secondary" disabled={!saved?.region} onClick={() => updateMark({ frame, kind: 'occluded' })}>本帧遮挡</Button>
        <Button type="button" variant="secondary" disabled={!saved?.region} onClick={() => updateMark({ frame, kind: 'missing' })}>本帧缺测</Button>
        <span>{observation?.kind === 'point' ? '已有手标位置' : observation?.kind === 'occluded' ? '已标遮挡' : '不使用此帧位置'}</span>
        <label><input type="checkbox" checked={draft.handoffFrames.includes(frame)} onChange={event => setDraft({
          ...draft, handoffFrames: event.target.checked ? [...draft.handoffFrames, frame] : draft.handoffFrames.filter(item => item !== frame),
        })} />本帧是交接</label>
      </div>
    </>}
  </details>;
}


export function EnsembleReferenceEvidence({ reference, project, projectRoot, names }: {
  reference: EnsembleReference; project: Project; projectRoot: string | undefined; names: ReadonlyMap<string, string>;
}) {
  const { selection, firstFrame, lastFrame, sourceHashes } = reference.source;
  const [frame, setFrame] = useState(firstFrame);
  const [slot, setSlot] = useState(reference.subjects[0]?.slot ?? '');
  const videoId = selection.kind === 'video' ? selection.assetId : undefined;
  const video = project.id === reference.projectId && project.assets.find(asset => asset.id === videoId &&
    asset.kind === 'video' && asset.sha256 === sourceHashes[0]);
  const subject = reference.subjects.find(subject => subject.slot === slot);
  return <details><summary>回看交接、原帧与缺测</summary>
    {video && video.kind === 'video' && projectRoot ? <>
      <label>对照对象<select value={slot} onChange={event => setSlot(event.target.value)}>
        {reference.subjects.map(subject => <option key={subject.slot} value={subject.slot}>{names.get(subject.slot)}</option>)}
      </select></label>
      <AssetVideoReference asset={video} projectRoot={projectRoot} range={[firstFrame, lastFrame]} region={subject?.regionFrame === frame ? subject.region : undefined} onSample={setFrame} />
    </> : <>
      <p role="status">原参考片未随配方拷贝或版本不同，不能播放；仍可查手标记录。</p>
      <label>参考原帧 <input type="range" min={firstFrame} max={lastFrame} value={frame}
        onChange={event => setFrame(event.currentTarget.valueAsNumber)} /></label>
      <output>第 {frame + 1} 帧 · {(reference.frameTimesMs[frame - firstFrame]! / 1000).toFixed(3)} 秒</output>
    </>}
    {reference.handoffFrames.length > 0 && <p>交接原帧：{reference.handoffFrames.map(frame => frame + 1).join('、')}</p>}
    <ul>{reference.subjects.map(row => {
      const mark = row.marks.find(mark => mark.frame === frame);
      return <li key={row.slot}>{names.get(row.slot)}：{mark?.kind === 'point'
        ? `手标位置 ${Math.round(mark.point.x * 100)}%, ${Math.round(mark.point.y * 100)}%`
        : mark?.kind === 'occluded' ? '手标遮挡' : mark?.kind === 'missing' ? '手标缺测' : '未取样'}</li>;
    })}</ul>
  </details>;
}
