import { useState } from 'react';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { MuseSourceRevisionSchema, type MuseAdaptationReportQuery } from '../../../domain/models/museAdaptation';
import { readMuseAdaptation } from '../../../domain/scene/museAdaptation';
import { shotStore } from '../../stores/shotStore';

type Revision = NonNullable<MuseAdaptationReportQuery['compare']>;
const label = { 'missing-target': '原目标缺失', 'keep-intentional': '保留刻意改编', 'keep-final': '保留定稿',
  'keep-manual': '保留独立手修', 'review-existing': '可预览已关联内容' } as const;

/** This is a selected, explicitly transcribed source revision, not an inferred
 * comparison of books. Only the native Genesis plan may apply bound text. */
export function MuseSourceRevisionControl({ snapshot, source, disabled, value, onChange }: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
  value?: Revision; onChange: (value: Revision | undefined) => void;
}) {
  const [version, setVersion] = useState('');
  const [selected, setSelected] = useState('');
  const [removed, setRemoved] = useState(false);
  const [text, setText] = useState('');
  const [chapter, setChapter] = useState(''), [start, setStart] = useState(''), [end, setEnd] = useState('');
  const [volume, setVolume] = useState(''), [scene, setScene] = useState('');
  const [error, setError] = useState('');
  const adaptation = source.adaptation!;
  const original = adaptation.excerpts.find(row => row.key === selected);
  let report: ReturnType<typeof readMuseAdaptation> = null;
  let reportError = '';
  if (value) {
    try { report = readMuseAdaptation(snapshot.project, { kind: 'script-source', sourceId: source.id, compare: value }); }
    catch (failure) { reportError = failure instanceof Error ? failure.message : '无法比较原著修订。'; }
  }
  const invalidate = () => { onChange(undefined); setError(''); };
  const select = (key: string) => {
    invalidate(); setSelected(key); setRemoved(false); setText('');
    const row = adaptation.excerpts.find(item => item.key === key);
    setChapter(row?.at.chapter ?? ''); setStart(row ? String(row.at.start) : ''); setEnd(row ? String(row.at.end) : '');
    setVolume(row?.at.volume ?? ''); setScene(row?.at.scene ?? '');
  };
  const compare = () => {
    try {
      if (!original || !version.trim()) throw Error('请选择原段落并填写明确的新版本。');
      const next = MuseSourceRevisionSchema.parse({ workId: adaptation.workId, version,
        replacements: removed ? [] : [{ key: original.key, text, at: { chapter, start: Number(start), end: Number(end),
          ...(volume.trim() && { volume }), ...(scene.trim() && { scene }) } }], removedKeys: removed ? [original.key] : [] });
      const impact = readMuseAdaptation(snapshot.project, { kind: 'script-source', sourceId: source.id, compare: next })?.impact;
      if (!impact) throw Error('没有可核对的来源。');
      onChange(next); setError('');
    } catch (failure) { onChange(undefined); setError(failure instanceof Error ? failure.message : '来源版本无效。'); }
  };
  return <fieldset disabled={disabled}>
    <legend>原著新版本：先看影响，再选已绑定对白</legend>
    <label>新版本<input maxLength={120} value={version} onChange={event => { invalidate(); setVersion(event.target.value); }} /></label>
    <label>原段落<select value={selected} onChange={event => select(event.target.value)}><option value="">选择原段落</option>
      {adaptation.excerpts.map(row => <option key={row.key} value={row.key}>{row.at.chapter} · {row.text.slice(0, 40)}</option>)}</select></label>
    {original && <><p>最初记录的原文：</p><blockquote>{original.text}</blockquote><label><input type="checkbox" checked={removed}
      onChange={event => { invalidate(); setRemoved(event.target.checked); }} />新版本明确移除此段</label>
      {!removed && <><label>新版本原文<textarea maxLength={5000} value={text} onChange={event => { invalidate(); setText(event.target.value); }} /></label>
        <details><summary>新版本原文位置</summary>
          <label>卷<input value={volume} maxLength={120} onChange={event => { invalidate(); setVolume(event.target.value); }} /></label>
          <label>章<input value={chapter} maxLength={120} onChange={event => { invalidate(); setChapter(event.target.value); }} /></label>
          <label>场<input value={scene} maxLength={120} onChange={event => { invalidate(); setScene(event.target.value); }} /></label>
          <label>起点<input type="number" min={1} value={start} onChange={event => { invalidate(); setStart(event.target.value); }} /></label>
          <label>终点<input type="number" min={1} value={end} onChange={event => { invalidate(); setEnd(event.target.value); }} /></label>
        </details><p>核对新版位置：{[volume,chapter,scene].filter(Boolean).join(' / ')} · {start}–{end}。</p></>}
      <button type="button" disabled={!version.trim() || !removed && !text.trim()} onClick={compare}>比较原著版本影响</button></>}
    {(error || reportError) && <p role="alert">{error || reportError}</p>}
    {report?.impact && <><p>来源 {report.impact.fromVersion ?? '混合版本'} → {report.impact.proposedVersion}；保留原版与独立手修。</p>
      <ul>{report.claims.filter(row => report!.impact!.impactedClaims.includes(row.key)).map(row => <li key={row.key}>关联说法：{row.text}</li>)}
        {report.clues.filter(row => report!.impact!.impactedClues.includes(row.key)).map(row => <li key={row.key}>关联伏笔：{row.text} · 原著揭晓 {row.sourceReveal} · 改编计划 {row.adaptationRevealMs}ms
          {row.knowledge.map((item,index) => <span key={index}> · {item.actor} {item.atMs}ms {item.opportunity}</span>)}</li>)}
        {report.impact.rows.map((row, index) => { const shot = snapshot.project.shots.find(item => item.id === row.shotId);
          const line = shot?.dialogues.find(item => item.id === row.dialogueId);
          return <li key={index}>{shot?.name ?? '原镜头缺失'}：{row.dialogueId ? `对白 ${line?.text ?? '缺失'}` : '镜头级影响（道具与前文须人工核对）'} · {label[row.disposition]}
            {shot && <button type="button" onClick={() => shotStore.select(shot.id)}>定位镜头</button>}</li>;
        })}</ul>
      {report.impact.advisoryShots.map(row => <div key={row.shotId}>{row.name ?? '镜头缺失'} · 原登记图层当前道具，仅供核对（原资产或原著道具身份未知）
        {row.props.length ? <ul>{row.props.map(prop => <li key={prop.layerId}>{prop.name}{prop.locked && ' · 锁定'}</li>)}</ul> : ' · 暂无可列的登记图层当前道具'}
        {row.propCoverage === 'truncated' && <p>共 {row.propCount} 个，当前列前 32 个。</p>}</div>)}
      <p>只对原先已绑定且未受保护的对白开放原生差异预览。道具没有正式原著绑定时未知，不自动更换；可保留旧拍法。原交付文件不重写。</p>
      {!report.impact.rows.some(row => row.dialogueId && row.disposition === 'review-existing') && <p>没有可自动作用的已绑定对白，仍可保留此影响清单。</p>}
    </>}
  </fieldset>;
}
