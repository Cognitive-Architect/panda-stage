import { useContext, useMemo, useState } from 'react';
import type { Project } from '../../../domain';
import { shotAudition, shotAuditionNotes, type AuditionChoice } from '../../../domain/scene/shotAudition';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';
import { GenesisTrialPlayback } from './GenesisTrialPlayback';
import { ShotMixControl } from './ShotMixControl';

interface Props {
  project: Project;
  root: string;
  shotId: string;
  choice: AuditionChoice;
  onJoin?(frame: number): void;
  onClose(): void;
}

export function ShotAudition({ project, root, shotId, choice, onClose, onJoin }: Props) {
  const preview = useContext(GenesisScriptContext);
  const [error, setError] = useState('');
  const [mix, setMix] = useState(false);
  const comparison = useMemo(() => {
    try {
      const pair = shotAudition(project, shotId, choice);
      return pair && { pair, notes: shotAuditionNotes(pair.a.shot, pair.b.shot, project.fps) };
    } catch { return undefined; }
  }, [project, shotId, choice]);
  if (!comparison) return <p role="alert">方案已变化，请重选对照。</p>;
  const { pair, notes } = comparison;
  if (mix) return <section className="shot-audition">
    <Button variant="secondary" onClick={() => setMix(false)}>取消混搭</Button>
    <ShotMixControl pair={pair} choice={choice} root={root} close={onClose} />
  </section>;
  return <section className="shot-audition">
    <GenesisTrialPlayback a={pair.a} b={pair.b} root={root} onJoin={onJoin} />
    <div className="genesis-trial-controls">
      <strong>{notes.changed.join(' · ') || '所查项目未见改动'}</strong>
      <Button onClick={() => setMix(true)}>局部重选</Button>
      {preview && [pair.a, pair.b].map((lane, i) => <Button key={i} variant="secondary" onClick={() => {
        if (preview.preview(lane.project, lane.shot.id, 'shot', {
          width: project.width, height: project.height, fit: 'contain', readOnlySource: project,
        })) onClose();
        else setError('请关闭其他预览后重试。');
      }}>原速声画 {i ? 'B' : 'A'}</Button>)}
    </div>
    {error && <p role="alert">{error}</p>}
    <details>
      <summary>素材、节点与待修帧</summary>
      <div className="genesis-plan-trial-grid">{notes.rows.map((row, i) => <div key={i}>
        <strong>{i ? 'B' : 'A'} · {row.names.length} 层 · {row.cues.length} 个节点</strong>
        <div>{row.names.join('、')}</div>
        {row.audio.length > 0 && <div>声音 · {row.audio.join('、')}</div>}
        {row.issues.map(cue => <div key={cue.frame}>第 {cue.frame + 1} 帧 · {cue.issues.join('、')}</div>)}
      </div>)}</div>
    </details>
  </section>;
}
