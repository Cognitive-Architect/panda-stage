import { useContext } from 'react';
import type { MuseRecordedAdaptation } from '../../../domain/models/museAdaptation';
import type { Project } from '../../../domain/models/project';
import type { traceMuseCausalChange } from '../../../domain/scene/museCausalTrace';
import { editorialView } from '../../../domain/selectors/editorialClock';
import { revealPlayPosition } from '../../../domain/services/EditorialRevealService';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';
import { DISCLOSURES, STORY_FUNCTIONS, STORY_STATES } from './museStoryLabels';

const CHANNEL = { picture: '画面', dialogue: '对白', narration: '旁白', subtitle: '字幕', sound: '音效', reaction: '人物反应', event: '记号' };

export function MuseCausalTrace({ project, sequenceId, adaptation, trace, current, fail }: {
  project: Project; sequenceId: string; adaptation: MuseRecordedAdaptation;
  trace: ReturnType<typeof traceMuseCausalChange>; current: () => boolean; fail: (message: string) => void;
}) {
  const viewer = useContext(GenesisScriptContext);
  function play(atMs: number, paused: boolean) {
    if (!current()) return fail('工程已变化，请重新比较。');
    const view = editorialView(project, sequenceId);
    const position = revealPlayPosition(view, atMs);
    if (!position || !viewer?.preview(view, position.shotId, 'project', {
      width: project.width, height: project.height, fit: 'contain', startTimeMs: atMs, startPaused: paused,
    })) fail('请关闭现有试播后重试。');
  }
  const seek = (atMs: number) => <Button variant="secondary" disabled={!viewer} onClick={() => play(atMs, true)}>{atMs}ms</Button>;
  const clueFor = (key: string) => adaptation.clues.find(row => row.key === key);
  const basis = (keys: string[]) => {
    const claims = adaptation.claims.filter(item => keys.includes(item.key));
    return <details><summary>原著依据</summary>{claims.map(row => <p key={row.key}>
      {row.kind === 'inference' && '推测 · '}{row.text}</p>)}
      {adaptation.excerpts.filter(row => claims.some(item => item.sourceKeys.includes(row.key)))
        .map(row => <blockquote key={row.key}>{row.at.chapter} · {row.text}</blockquote>)}</details>;
  };
  const first = trace.earliest;
  if (!trace.clues.length && !trace.suspected.length) return null;
  return <section aria-label="删改影响">
    {first && <><Button variant="secondary" disabled={!viewer} onClick={() => play(first.atMs, true)}>
      最早可疑帧 F{first.frame} · {CHANNEL[first.channel]} · {first.note}</Button>
      <Button variant="secondary" disabled={!viewer} onClick={() => play(Math.max(0, first.atMs - 500), false)}>从前半秒连看</Button></>}
    {trace.clues.map(({ key, dependsOn }) => {
      const clue = clueFor(key);
      return clue && <details key={key}><summary>{clue.text} · 原著揭晓 {clue.sourceReveal}</summary>
        {!!dependsOn.length && <p>前因 · {dependsOn.map(id => clueFor(id)?.text).join('、')}</p>}
        {basis(clue.claimKeys)}
        <ol>{trace.events.filter(row => row.clueKey === key).map((item, i) => <li key={i}>
          {item.location && seek(item.location.atMs)} {CHANNEL[item.channel]} · {item.note}
          {item.storyFunction && ' · ' + STORY_FUNCTIONS[item.storyFunction]}
          {' · '}{item.finding === 'intentional-early' ? '有意提前' :
            item.finding !== 'unknown' && item.disclosure ? DISCLOSURES[item.disclosure] : '未核实'}
          {item.basis === 'draft' && ' · 待确认'}{item.reason && ' · ' + item.reason}
        </li>)}</ol>
        <ul>{trace.knowledge.filter(row => row.clueKey === key).map((row, i) => <li key={i}>
          {row.actor} · {row.state && row.state !== 'narrator' && STORY_STATES[row.state]}
          {row.inference && ' · 推测，待导演判断'}{row.basis === 'source-plan' && ' · 原改编计划'}
          {row.basis === 'role' && ' · 并角方案'}
          {' · '}{row.atMs === undefined ? '时点待查' : row.basis !== 'source-plan' ? seek(row.atMs) : row.atMs + 'ms'}
          {row.note && ' · ' + row.note}</li>)}</ul>
      </details>;
    })}
    {!!trace.filmed.length && <details><summary>关联出镜 · {trace.filmed.length}</summary>
      {trace.filmed.map(row => <p key={row.occurrenceId}>{seek(row.atMs)} {project.shots.find(shot => shot.id === row.shotId)?.name}
        {' '}{row.reasons.join('、')}</p>)}</details>}
    {!!trace.suspected.length && <details><summary>疑似关联 · {trace.suspected.length}</summary>
      {trace.suspected.map(row => <div key={row.clueKey}>{clueFor(row.clueKey)?.text}{basis(row.claimKeys)}</div>)}</details>}
    {trace.feedback.map((row, index) => <details key={index}><summary>{row.name} · 看片记录</summary>
      <p>导演判断 · {row.directorNote ?? '待判断'}</p><p>实际观众反馈 · {row.audienceFeedback ?? '尚无'}</p></details>)}
  </section>;
}
