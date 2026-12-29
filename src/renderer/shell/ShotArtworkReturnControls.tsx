import { ArtworkCalibrationSchema, type ArtworkCalibration } from '../../domain/models/artworkRegistration';
import { lazy, Suspense, useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { groupArtworkReturnMatches, planShotArtworkReturn } from '../../domain/services/ShotArtworkReturnService';
import type { ArtworkGripReview } from './artworkGripSource';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { prepareShotCamera } from '../../domain/shot-camera';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Impact = Pick<ReturnType<typeof planShotArtworkReturn>, 'rows' | 'dimensions' | 'referenceOnly'> &
  { revision: number; gripReview?: ArtworkGripReview };
type Run = (action: Action) => Promise<Record<string, unknown>>;
const Playback = lazy(() => import('../features/shots/GenesisTrialPlayback').then(m => ({ default: m.GenesisTrialPlayback })));

export function ShotArtworkReturnControls({ assets, revision, pending, handle, snapshot }: {
  assets: Project['assets']; revision: number; pending: boolean;
  snapshot?: EditorProjectSnapshot | null;
  handle: (task: (run: Run) => Promise<void>) => void;
}) {
  const [source, setSource] = useState('');
  const [replacement, setReplacement] = useState('');
  const [calibrate, setCalibrate] = useState(false);
  const [points, setPoints] = useState(['', '', '', '']);
  const [storedImpact, setImpact] = useState<Impact>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [review, setReview] = useState<{ setId: string; candidateId: string; originalId: string; seen: string[]; seenFrames: string[]; partialMedia?: true }>();
  const [notice, setNotice] = useState('');
  const [compare, setCompare] = useState<{ shotId: string; candidate: Project; setId: string }>();
  const images = assets.filter(asset => asset.kind === 'image' && asset.sha256);
  const pointValues = points.map(value => {
    const fields = value.trim().split(/[,，\s]+/u);
    return fields.length === 2 && fields.every(Boolean) ? { x: Number(fields[0]), y: Number(fields[1]) } : undefined;
  });
  const calibration = ArtworkCalibrationSchema.safeParse({ original: pointValues.slice(0, 2), replacement: pointValues.slice(2) });
  const input = { originalAssetId: source, replacementAssetId: replacement, ...(calibrate && calibration.success && { calibration: calibration.data }) };
  const reset = () => { setImpact(undefined); setReview(undefined); setChosen([]); setNotice(''); setCompare(undefined); };
  const impact = storedImpact?.revision === revision ? storedImpact : undefined;
  const grips = impact?.gripReview;
  const inspect = (fit?: ArtworkCalibration) => handle(async run => {
    reset();
    if (fit) {
      setPoints([...fit.original, ...fit.replacement].map(p => p.x + ', ' + p.y));
      setCalibrate(true);
    }
    const response = await run({ kind: 'artwork-return-impact', expectedRevision: revision,
      input: fit ? { ...input, calibration: fit } : input });
    setImpact(response as unknown as Impact);
  });
  const shotRows = new Map<string, Impact['rows']>();
  for (const row of impact?.rows ?? []) {
    const rows = shotRows.get(row.shotId) ?? [];
    rows.push(row);
    shotRows.set(row.shotId, rows);
  }
  const key = (row: Impact['rows'][number]) => row.shotId + '/' + row.layerId + '/' + (row.partId ?? '');
  const selected = [...shotRows].filter(([, rows]) => rows.some(row => chosen.includes(key(row)))).map(([id]) => id);
  const reviewed = (id: string) => {
    if (review?.seen.includes(id)) return true;
    const rows = (shotRows.get(id) ?? []).filter(row => chosen.includes(key(row)));
    return !!rows.length && rows.every(row => row.reviewFrames?.length && row.reviewFrames.every((_, index) =>
      ['原画', '新画稿'].every(label => review?.seenFrames.includes(key(row) + '/' + index + '/' + label))));
  };
  const selectionPlan = groupArtworkReturnMatches((impact?.rows ?? []).filter(row => chosen.includes(key(row))), input);
  const toggle = (rows: Impact['rows'], checked: boolean) => {
    setReview(undefined);
    setNotice('');
    const keys = rows.filter(row => !row.blocked).map(key);
    setChosen(checked ? [...new Set([...chosen, ...keys])] : chosen.filter(id => !keys.includes(id)));
  };
  const options = (except: string) => images.filter(asset => asset.id !== except)
    .map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>);

  return <details>
    <summary>新画稿回旧镜</summary>
    <div className="rehearsal-workbench-row">
      <label>原画 <select value={source} disabled={pending} onChange={event => { reset(); setSource(event.target.value); }}>
        <option value="">选择图片</option>{options(replacement)}
      </select></label>
      <label>新画稿 <select value={replacement} disabled={pending} onChange={event => { reset(); setReplacement(event.target.value); }}>
        <option value="">选择图片</option>{options(source)}
      </select></label>
      <Button variant="secondary" disabled={pending || !source || !replacement || (calibrate && !calibration.success)}
        onClick={() => inspect()}>查找同源镜头</Button>
    </div>
    <details open={calibrate} onToggle={event => { if (event.currentTarget.open !== calibrate) { reset(); setCalibrate(event.currentTarget.open); } }}>
      <summary>边距不同：校准握点与朝向</summary>
      <p>填写原画、新画稿各自的两个对应像素点（左上为 0,0）。自动对齐两点，不移动原有道具动作。点不准时可修改后再试演。</p>
      {['原画握点', '原画朝向点', '新画稿握点', '新画稿朝向点'].map((label, i) => <label key={label}>{label}
        <input aria-label={label} placeholder="x, y" value={points[i]} disabled={pending} onChange={event => {
          const value = event.currentTarget.value; reset(); setPoints(current => current.map((p, index) => index === i ? value : p));
        }} /></label>)}
    </details>
    {grips?.fits && !review && <div className="rehearsal-workbench-row">
      <Button variant="secondary" disabled={pending} onClick={() => inspect(grips.fits?.fitWidth)}>贴合可见宽度</Button>
      <Button variant="secondary" disabled={pending} onClick={() => inspect(grips.fits?.keepSize)}>保留新图尺寸</Button>
    </div>}
    {impact && <p>{impact.rows.length ? '画幅 ' + impact.dimensions.old.join(' × ') + ' → ' +
      impact.dimensions.new.join(' × ') + '。看片时核对朝向、遮挡、关节和握点。' : '没有可在此入口换源的同源镜头。'}</p>}
    {impact && impact.rows.some(row => !row.blocked) && <Button variant="secondary" disabled={pending}
      onClick={() => toggle(impact.rows, true)}>选择所有可返工匹配项</Button>}
    {selectionPlan.status === 'split-required' && <p role="status">所选范围过大，请缩小镜头或部件选择，原画保留。</p>}
    {[...shotRows].map(([id, rows]) => <div className="rehearsal-workbench-row" key={id}>
      <label><input type="checkbox" checked={rows.some(row => !row.blocked) && rows.every(row => row.blocked || chosen.includes(key(row)))}
        disabled={pending || !rows.some(row => !row.blocked)}
        onChange={event => toggle(rows, event.target.checked)} /> {rows[0]?.shotName}</label>
      <div>{rows.map(row => row.blocked ? <small key={key(row)}>{row.label}：{row.blocked}</small>
        : <label key={key(row)}><input type="checkbox" checked={chosen.includes(key(row))} disabled={pending}
            onChange={event => toggle([row], event.target.checked)} /> {row.label}
          {row.reviewNotice && <small>：{row.reviewNotice}</small>}</label>)}</div>
      {grips?.rows.filter(row => row.shotId === id).flatMap(row => row.replacement.map((sample, i) =>
        <output key={row.layerId + i} title="沿上下左右量到最近透明边，按原道具像素换算。手指遮挡请看同帧对照">
          第 {sample.frame + 1} 帧 · {sample.label ?? '握点'} · {row.original[i]?.status ?? '未查'} → {sample.status}
          {row.original[i]?.axisEdgePx !== undefined && sample.axisEdgePx !== undefined &&
            ' · 距边 ' + row.original[i].axisEdgePx.toFixed(1) + ' → ' + sample.axisEdgePx.toFixed(1) + ' px'}
        </output>))}
      {review && snapshot?.revision === revision && rows.some(row => chosen.includes(key(row)) &&
        grips?.rows.some(g => g.shotId === id && g.layerId === row.layerId)) &&
        <Button variant="secondary" disabled={pending} onClick={() => {
          if (compare?.shotId === id && compare.setId === review.setId) { setCompare(undefined); return; }
          try {
            const targets = rows.filter(row => chosen.includes(key(row))).map(({ layerId, partId }) => ({ layerId, partId }));
            const candidate = planShotArtworkReturn(snapshot.project, { ...input, targets }, id).project;
            setCompare({ shotId: id, candidate, setId: review.setId });
          } catch (error) { setNotice(error instanceof Error ? error.message : '请重新检查画稿。'); }
        }}>{compare?.shotId === id && compare.setId === review.setId ? '收起对照' : '同帧对照'}</Button>}
      {review && rows.filter(row => chosen.includes(key(row))).flatMap(row => (row.reviewFrames ?? []).map((frame, index) => <span key={key(row) + index}>
        {row.label} · {frame.label}：{(['原画', '新画稿'] as const).map(label => <Button key={label} variant="secondary" disabled={pending}
          onClick={() => handle(async run => {
            const reply = await run({ kind: 'preview', setId: review.setId, candidateId: label === '原画' ? review.originalId : review.candidateId,
              shotId: id, auditLocation: { revision, timeMs: frame.timeMs, layerIds: [row.layerId] } });
            if (reply.status !== 'previewed') throw Error('此接触帧不可预览。');
            const seenFrame = key(row) + '/' + index + '/' + label;
            setReview(current => current?.setId === review.setId && !current.seenFrames.includes(seenFrame)
              ? { ...current, seenFrames: [...current.seenFrames, seenFrame] } : current);
          })}>{label} · {frame.label}</Button>)}
      </span>))}
      {review && selected.includes(id) && (['原画', '新画稿'] as const).map(label => <Button key={label} variant="secondary"
        disabled={pending} onClick={() => handle(async run => {
          const reply = await run({ kind: 'preview', setId: review.setId, candidateId: label === '原画' ? review.originalId : review.candidateId, shotId: id });
          if (reply.status !== 'previewed') throw Error('画布不能播放该候选。');
          if (label === '新画稿' && !review.seen.includes(id)) setReview({ ...review, seen: [...review.seen, id] });
        })}>{label}</Button>)}
    </div>)}
    {impact && review && compare?.setId === review.setId && snapshot?.revision === revision && (() => {
      const lane = (project: Project) => {
        const shot = project.shots.find(s => s.id === compare.shotId)!;
        const camera = prepareShotCamera(project, shot, 'static')(0) ??
          { centerX: project.width / 2, centerY: project.height / 2, zoom: 1 };
        return { project, shot, trial: { camera }, performances: [] };
      };
      return <Suspense fallback={null}><Playback key={compare.shotId} root={snapshot.projectRoot}
        a={lane(snapshot.project)} b={lane(compare.candidate)} /></Suspense>;
    })()}
    {impact?.referenceOnly.map(shot => <small key={shot.shotId}>{shot.shotName}：仅引用，原样保留</small>)}
    {impact && selected.length > 0 && !review && <Button variant="secondary" disabled={pending || selectionPlan.status !== 'ready'}
      onClick={() => handle(async run => {
        const result = await run({ kind: 'start', expectedRevision: revision, shotIds: selectionPlan.shotIds,
          goal: '让新画稿回到选中旧镜', variants: [{ label: '新画稿', operations: selectionPlan.operations }] });
        const [original, candidate] = result.candidates as { id: string }[];
        if (!original || !candidate) throw Error('未建立原画与新画稿试演。');
        setReview({ setId: String(result.setId), candidateId: candidate.id, originalId: original.id, seen: [], seenFrames: [] });
      })}>建立试演</Button>}
    {impact && review && <Button variant="secondary" disabled={pending} onClick={() => handle(async run => {
      await run({ kind: 'release', setId: review.setId });
      setReview(undefined); setCompare(undefined); setNotice('');
    })}>取消试演</Button>}
    {impact && review && <Button disabled={pending || !selected.every(reviewed)} onClick={() => handle(async run => {
      const result = await run({ kind: 'confirm', expectedRevision: revision, setId: review.setId, candidateId: review.candidateId,
        ...(review.partialMedia && { acceptPartialMedia: true }) });
      if (result.status === 'retention-incomplete') {
        setReview({ ...review, partialMedia: true });
        setNotice('有其他声音或画面不能写入历史留档。确认继续会采用新画稿，其他素材保持现状。');
        return;
      }
      if (result.directorReviewStatus !== 'recorded') throw Error(result.changed
        ? '已采用，但返工回执未记录。不要重复提交。' : '未采用。请检查图片可用性。');
      setNotice('已采用。保存后可从指定镜头的返工回执单独撤回。');
    })}>{review.partialMedia ? '接受留档缺项并采用' : '采用所选 ' + selected.length + ' 镜'}</Button>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
