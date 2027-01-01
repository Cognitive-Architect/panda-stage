import { useEffect, useRef, useState } from 'react';
import type { Project } from '../../../domain';
import { previewSpeechConversion } from '../../../domain/scene/episodePerformance';
import { fullStageCamera } from '../../../domain/resolve-speaker-focus-camera';
import { Button } from '../../ui';
import { GenesisTrialPlayback } from './GenesisTrialPlayback';
import { useShotTrialVersion } from './useShotTrialVersion';

type Preview = Awaited<ReturnType<typeof previewSpeechConversion>>;

export function SpeechConversionControl({ project, root, onApply }: {
  project: Project; root: string; onApply(candidate: Project): void;
}) {
  const version = useShotTrialVersion(project);
  const [selected, setSelected] = useState<string[]>([]);
  const [push, setPush] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<string | undefined>(undefined);
  useEffect(() => () => {
    const id = request.current;
    request.current = undefined;
    if (id) void window.pandaStage.assets.cancelMouthPoseAnalysis(id).catch(() => undefined);
  }, [project, root]);

  async function compare() {
    setPending(true);
    setError('');
    try {
      version.assertCurrent();
      const result = await previewSpeechConversion(project, selected, push, async input => {
        version.assertCurrent();
        const requestId = crypto.randomUUID();
        request.current = requestId;
        const response = await window.pandaStage.assets.analyzeMouthPoses({
          ...input, requestId, projectRoot: root, mode: 'energy', sourceStartMs: 0,
        });
        if (request.current !== requestId) throw Error('已取消。');
        request.current = undefined;
        version.assertCurrent();
        return response;
      });
      version.assertCurrent();
      setCurrent(result.changed[0] ?? '');
      setPreview(result);
    } catch { setError('未能完成对照，请检查配音并重新选择。'); }
    finally { setPending(false); }
  }

  if (version.stale) return <p role="alert">工程已变化，请重新打开镜头方案。</p>;
  if (!preview) return <section className="shot-audition">
    <span>只选普通对白，保留原版。勾选的镜头会影响所有引用位置。</span>
    <ul className="shot-template-list">{project.shots.map((shot, i) => <li key={shot.id}>
      <label><input type="checkbox" disabled={pending} checked={selected.includes(shot.id)}
        onChange={event => setSelected(event.target.checked ? [...selected, shot.id] : selected.filter(id => id !== shot.id))} />
        {i + 1} · {shot.name}</label>
    </li>)}</ul>
    <label><input type="checkbox" disabled={pending} checked={push} onChange={event => setPush(event.target.checked)} />
      同时加短推近（仅未编排机位）</label>
    <Button disabled={pending || !selected.length} onClick={() => void compare()}>{pending ? '分析配音中' : '预览转换'}</Button>
    {error && <p role="alert">{error}</p>}
  </section>;

  const lane = (source: Project) => ({ project: source, shot: source.shots.find(s => s.id === current)!,
    performances: [], trial: { camera: fullStageCamera(project.width, project.height) } });
  return <section className="shot-audition">
    <span>原版与阶梯对白 · 可转换 {preview.changed.length} 镜，保留原样 {preview.skipped.length} 镜</span>
    {preview.skipped.length > 0 && <details><summary>查看保留原因</summary>
      {preview.skipped.map(s => <p key={s.id}>{project.shots.find(p => p.id === s.id)?.name} · {s.reason}</p>)}
    </details>}
    {current && <>
      <select aria-label="对照镜头" value={current} onChange={e => setCurrent(e.target.value)}>
        {project.shots.map((s, i) => preview.changed.includes(s.id) &&
          <option key={s.id} value={s.id}>{i + 1} · {s.name}</option>)}
      </select>
      <GenesisTrialPlayback key={current} a={lane(project)} b={lane(preview.project)} root={root} useShotCamera />
      <Button onClick={() => {
        try { version.assertCurrent(); onApply(preview.project); }
        catch { setError('工程已变化，请重新对照。'); }
      }}>采纳这 {preview.changed.length} 镜</Button>
    </>}
    <Button variant="secondary" onClick={() => setPreview(undefined)}>重新选择</Button>
    {error && <p role="alert">{error}</p>}
  </section>;
}
