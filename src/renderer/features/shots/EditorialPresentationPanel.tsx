import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import type { EditorialPresentation, EditorialSubtitle } from '../../../domain/models/editorialPresentation';
import type { Project } from '../../../domain/models/project';
import { editorialSubtitles, inspectSrt, inspectPresentationCaptionLayout, projectEditorialPresentation, saveSequencePresentation, writeSrt } from '../../../domain/services/EditorialPresentationService';
import { editorialView } from '../../../domain/selectors/editorialClock';
import { mapProjectTime } from '../../../domain/selectors/projectTime';
import { GenesisScriptContext } from './GenesisScriptContext';

const WARNING_PAGE_SIZE = 24;
const defaultProfile = (): EditorialPresentation => ({ id: crypto.randomUUID(), name: '竖版', width: 1080, height: 1920, fit: 'cover', subtitleFit: 'viewport', subtitleAnchorY: .85 });

export function EditorialPresentationPanel({ project, sequence, durationMs, saveCaptions, saveProfile }: {
  project: Project; sequence: EditorialSequence; durationMs: number;
  saveCaptions: (cues: EditorialSubtitle[]) => void; saveProfile: (profile: EditorialPresentation) => void;
}) {
  const [text, setText] = useState('');
  const [inspection, setInspection] = useState<ReturnType<typeof inspectSrt>>();
  const [profile, setProfile] = useState(defaultProfile);
  const [issue, setIssue] = useState('');
  const [reviewMs, setReviewMs] = useState(0);
  const [batchOffset, setBatchOffset] = useState(0);
  const [styleId, setStyleId] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const actions = useContext(GenesisScriptContext);
  const captions = editorialSubtitles(project, sequence.id);
  const options = sequence.presentations ?? [];
  function guard(step: () => void) {
    try { setIssue(''); step(); } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
  }
  function draftProjection() {
    return projectEditorialPresentation(saveSequencePresentation(project, sequence.id, profile), sequence.id, profile.id);
  }
  function preview(portrait: boolean, at = reviewMs, absolute = false) {
    const selected = portrait ? draftProjection() : undefined;
    const view = selected?.project ?? editorialView(project, sequence.id);
    const startTimeMs = absolute ? at : at + (selected?.prependedMs ?? 0);
    const shot = mapProjectTime(view, startTimeMs).shot;
    if (!shot || !actions?.preview(view, shot.id, 'project', selected
      ? { width: selected.profile.width, height: selected.profile.height, fit: selected.profile.fit, cropPosition: selected.profile.cropPosition, startTimeMs, startPaused: true }
      : { width: project.width, height: project.height, fit: 'contain', startTimeMs, startPaused: true })) setIssue('请先关闭其他预览。');
  }
  const draftKey = JSON.stringify(profile);
  const [warningPage, setWarningPage] = useState(0);
  const [checked, setChecked] = useState<{ source: Project; sequenceId: string; draftKey: string;
    warnings: Array<{ id: string; timeMs: number; sourceTimeMs: number; overlap: boolean }> }>();
  const currentCheck = checked?.source === project && checked.sequenceId === sequence.id && checked.draftKey === draftKey ? checked : undefined;
  const warnings = currentCheck?.warnings ?? [];
  const warningPageCount = Math.ceil(warnings.length / WARNING_PAGE_SIZE);
  function checkLayout() {
    if (profile.subtitleFit !== 'viewport') return;
    const selected = draftProjection();
    const result = inspectPresentationCaptionLayout(selected.project);
    setWarningPage(0);
    setChecked({ source: project, sequenceId: sequence.id, draftKey, warnings: (result?.findings ?? [])
      .filter(row => row.truncated || row.overlap).map(row => ({ ...row, sourceTimeMs: row.timeMs - selected.prependedMs })) });
  }
  function downloadSrt() {
    const profileIsSaved = options.some(item => item.id === profile.id);
    const view = profileIsSaved ? projectEditorialPresentation(project, sequence.id, profile.id).project : project;
    const output = writeSrt(editorialSubtitles(view, sequence.id));
    const url = URL.createObjectURL(new Blob([output.text], { type: 'application/x-subrip;charset=utf-8' }));
    const download = document.createElement('a');
    download.href = url;
    download.download = `${sequence.name}${profileIsSaved ? '-' + profile.name : ''}.srt`;
    download.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    setIssue(output.omittedStyleCount ? `已生成 SRT，${output.omittedStyleCount} 条字幕的样式或锚点不会写进 SRT。` : '已生成 SRT。');
  }
  return <details>
    <summary>字幕与横竖版包装</summary>
    <fieldset>
      <legend>作品字幕（SRT）</legend>
      <label>读取 SRT 文件<input type="file" accept=".srt,text/plain,application/x-subrip" onChange={event => {
        const file = event.target.files?.[0];
        if (!file) return;
        if (file.size > 2_000_000) { setIssue('文件超过 2 MB。'); return; }
        void file.text().then(value => { setText(value); setInspection(undefined); }, () => setIssue('无法读取字幕。'));
      }} /></label>
      <label>SRT 内容<textarea rows={4} value={text} onChange={event => { setText(event.target.value); setInspection(undefined); }} /></label>
      <button type="button" disabled={!text.trim()} onClick={() => guard(() => setInspection(inspectSrt(text, durationMs, styleId || undefined)))}>检查字幕</button>
      {inspection && <>
        <p>可导入 {inspection.cues.length} 条</p>
        <ul>{inspection.issues.map(row => <li key={row.block}>{row.block}：{row.message}</li>)}</ul>
        <button type="button" disabled={!inspection.cues.length} onClick={() => saveCaptions(inspection.cues)}>保存可用字幕到此序列</button>
      </>}
      <button type="button" onClick={() => guard(downloadSrt)}>导出当前字幕 .srt</button>
      {captions.length > 0 && <>
        <label>批量偏移（毫秒）<input type="number" value={batchOffset} onChange={event => setBatchOffset(Number(event.target.value))} /></label>
        <label>字幕样式<select value={styleId} onChange={event => setStyleId(event.target.value)}>
          <option value="">保留样式</option>{project.subtitleStyles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>
        <button type="button" onClick={() => guard(() => saveCaptions(captions.map(cue => (!selected.length || selected.includes(cue.id))
          ? { ...cue, startMs: cue.startMs + batchOffset, endMs: cue.endMs + batchOffset, styleId: styleId || cue.styleId } : cue)))}>
          应用到选中字幕（未选则全部）
        </button>
        <ul>{captions.map(cue => <li key={cue.id}>
          <label><input type="checkbox" checked={selected.includes(cue.id)} onChange={event =>
            setSelected(event.target.checked ? [...selected, cue.id] : selected.filter(id => id !== cue.id))} />
            {cue.startMs}–{cue.endMs}ms</label>
          <input aria-label={`编辑字幕 ${cue.startMs}ms`} defaultValue={cue.text} key={cue.text} onBlur={event => {
            const value = event.target.value;
            if (value !== cue.text) guard(() => saveCaptions(captions.map(row => row.id === cue.id ? { ...row, text: value } : row)));
          }} />
        </li>)}</ul>
      </>}
    </fieldset>
    <fieldset><legend>包装规格（不改源镜头）</legend>
      <label>规格<select value={options.some(row => row.id === profile.id) ? profile.id : ''}
        onChange={event => setProfile(options.find(row => row.id === event.target.value) ?? defaultProfile())}>
        <option value="">新包装规格</option>{options.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>名称<input maxLength={160} value={profile.name} onChange={event => setProfile({ ...profile, name: event.target.value })} /></label>
      <button type="button" onClick={() => setProfile({ ...profile, width: 1080, height: 1920, fit: 'cover' })}>竖版</button>
      <button type="button" onClick={() => setProfile({ ...profile, width: 1920, height: 1080, fit: 'contain' })}>横版</button>
      <label>宽度<input type="number" min={2} step={2} value={profile.width} onChange={event => setProfile({ ...profile, width: Number(event.target.value) })} /></label>
      <label>高度<input type="number" min={2} step={2} value={profile.height} onChange={event => setProfile({ ...profile, height: Number(event.target.value) })} /></label>
      <label>画幅<select value={profile.fit} onChange={event => setProfile({ ...profile, fit: event.target.value as EditorialPresentation['fit'] })}>
        <option value="cover">裁切铺满</option><option value="contain">保留全画面</option>
      </select></label>
      {profile.fit === 'cover' && <label>裁切位置<input type="range" min={0} max={1} step={.01} value={profile.cropPosition ?? .5}
        onChange={event => setProfile({ ...profile, cropPosition: Number(event.target.value) })} /></label>}
      {(profile.centerX !== undefined || profile.centerY !== undefined) && <button type="button" onClick={() => setProfile({ ...profile, centerX: undefined, centerY: undefined })}>取消旧相机中心覆盖</button>}
      <label><input type="checkbox" checked={profile.subtitleFit === 'viewport'} onChange={event => setProfile({ ...profile, subtitleFit: event.target.checked ? 'viewport' : undefined })} />按交付画框排字幕</label>
      <label><input type="checkbox" checked={!profile.hideSubtitles} onChange={event => setProfile({ ...profile, hideSubtitles: !event.target.checked })} />本版显示字幕</label>
      <label>字幕堆叠起点 Y<input type="number" min={0} max={1} step={0.05} value={profile.subtitleAnchorY ?? ''} placeholder="沿用原位置"
        onChange={event => setProfile({ ...profile, subtitleAnchorY: event.target.value === '' ? undefined : Number(event.target.value) })} /></label>
      {([['introShotId', '片头'], ['outroShotId', '片尾']] as const).map(([key, label]) => <label key={key}>{label}
        <select value={profile[key] ?? ''} onChange={event => setProfile({ ...profile, [key]: event.target.value || undefined })}>
          <option value="">不添加</option>{project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
        </select></label>)}
      <label>水印<select value={profile.watermark?.assetId ?? ''} onChange={event => setProfile({ ...profile,
        watermark: event.target.value ? { assetId: event.target.value, scale: 0.12, opacity: 0.75 } : undefined })}>
        <option value="">无水印</option>
        {project.assets.filter(asset => asset.kind === 'image').map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
      </select></label>
      <label>统一饱和度<input type="number" min={0} max={4} step={0.1} value={profile.grade?.saturation ?? 1}
        onChange={event => setProfile({ ...profile, grade: { saturation: Number(event.target.value), brightness: 1, contrast: 1 } })} /></label>
      <button type="button" onClick={() => saveProfile(profile)}>保存包装</button>
      <label>复查位置（作品毫秒）<input type="number" min={0} max={Math.max(0, durationMs - 1)} value={reviewMs}
        onChange={event => setReviewMs(Math.max(0, Math.min(durationMs - 1, Number(event.target.value))))} /></label>
      <button type="button" disabled={!actions} onClick={() => guard(() => preview(false))}>回看原横版</button>
      <button type="button" disabled={!actions} onClick={() => guard(() => preview(true))}>回看本版</button>
      <p>在同一位置核对脸、手与接触点；未自动识别画外物件。</p>
      <button type="button" disabled={profile.subtitleFit !== 'viewport'} onClick={() => guard(checkLayout)}>检查本版字幕边界</button>
      {currentCheck && <p role="status">{warnings.length ? '字幕边界待复查 ' + warnings.length + ' 处' : '字幕边界未发现估算问题，仍需看输出。'}</p>}

      {(sequence.markers ?? []).slice(0, 24).map(marker => <button type="button" key={marker.id}
        onClick={() => setReviewMs(marker.timeMs)}>{marker.label} · {marker.timeMs}ms</button>)}
      {warnings.slice(warningPage * WARNING_PAGE_SIZE, (warningPage + 1) * WARNING_PAGE_SIZE).map(cue => <button type="button" key={cue.id + ':' + cue.timeMs} disabled={!actions}
        onClick={() => guard(() => { if (cue.sourceTimeMs >= 0 && cue.sourceTimeMs < durationMs) setReviewMs(cue.sourceTimeMs); preview(true, cue.timeMs, true); })}>字幕{cue.overlap ? "可能重叠" : "可能显示不全"} · {cue.timeMs}ms · 定位</button>)}
      {warningPageCount > 1 && <div aria-label="字幕警告分页">
        <button type="button" disabled={warningPage === 0} onClick={() => setWarningPage(page => Math.max(0, page - 1))}>上一页</button>
        <span>第 {warningPage + 1} / {warningPageCount} 页</span>
        <button type="button" disabled={warningPage >= warningPageCount - 1}
          onClick={() => setWarningPage(page => Math.min(warningPageCount - 1, page + 1))}>下一页</button>
      </div>}
    </fieldset>
    {issue && <p role="status">{issue}</p>}
  </details>;
}
