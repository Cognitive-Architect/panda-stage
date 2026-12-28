import { useState, useSyncExternalStore } from 'react';
import { impactPreviewProject, planImpactRework, resolveImpactOccurrence } from '../../domain/services/ImpactReworkService';
import type { ImpactReworkEdit, ImpactReworkLocator, ImpactReworkProtection } from '../../domain/models/impactRework';
import type { Project } from '../../domain/models/project';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../domain/selectors/layerCharacterAppearance';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { Button } from '../ui';
import { NumericField } from '../ui/NumericField';

export type ImpactReworkEntry = { locator: ImpactReworkLocator; jobId: string; outputTimeMs: number;
  sounds: Array<{ clipId: string; assetId: string; assetSha256: string; name: string }> };

/** Select only after the live project instance and exact frozen occurrence
 * have passed the same domain locator used for planning the actual repair. */
export function selectDeliveryImpactOccurrence(locator: ImpactReworkLocator, expectedInstanceId: number | null): number | undefined {
  const current = editorProjectStore.getEditingSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!current || instanceId === null || instanceId !== expectedInstanceId) return;
  try { resolveImpactOccurrence(current.project, locator); }
  catch { return; }
  shotStore.select(locator.shotId);
  return instanceId;
}
type Plan = ReturnType<typeof planImpactRework>;
type Choice = { id: string; label: string };

function Pick({ label, list, value, change }: { label: string; list: Choice[]; value: string; change: (id: string) => void }) {
  return <label>{label}<select value={value} onChange={event => change(event.currentTarget.value)}>
    <option value="">请选择</option>{list.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
  </select></label>;
}

type Props = { entry: ImpactReworkEntry; visible: boolean; onPreview?: (project: Project, shotId: string) => boolean };
export function ImpactReworkControls(props: Props) {
  const { jobId, outputTimeMs, locator } = props.entry;
  return <ImpactReworkSession key={JSON.stringify([jobId, outputTimeMs, locator])} {...props} />;
}

function ImpactReworkSession({ entry, visible, onPreview }: Props) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getEditingSnapshot);
  const [locator, setLocator] = useState(entry.locator);
  const [mode, setMode] = useState<ImpactReworkEdit['kind']>(entry.sounds.length ? 'sound' : 'slap');
  const [choices, setChoices] = useState({ clip: '', audio: '', hand: '', cue: '', table: '', cup: '' });
  const [silence, setSilence] = useState<number>();
  const [opening, setOpening] = useState(true);
  const [plans, setPlans] = useState<{ revision: number; rows: Plan[] }>();
  const [error, setError] = useState('');
  if (!snapshot || snapshot.project.id !== locator.projectId || shotStore.getCurrentShotId() !== locator.shotId) return null;
  let source: ReturnType<typeof resolveImpactOccurrence>;
  try { source = resolveImpactOccurrence(snapshot.project, locator); }
  catch (cause) { return <p role="alert">{cause instanceof Error ? cause.message : '审片定位已经过期。'}</p>; }
  const { shot } = source.span;
  const hands = shot.layers.flatMap(layer => {
    if (layer.locked || layer.source.kind !== 'character') return [];
    const id = layer.source.characterId;
    const actor = snapshot.project.characters.find(row => row.id === id);
    if (actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, layer)) return [];
    const rig = resolveEffectiveRig(actor, layer);
    return (rig.bones ?? []).flatMap(bone => bone.semanticSlot?.startsWith('hand.') || /手腕|手掌|手$|hand|wrist/iu.test(bone.name ?? '')
      ? [{ id: layer.id + ':' + bone.id, label: layer.name + ' · ' + (bone.name ?? bone.semanticSlot ?? '手'), layerId: layer.id, boneId: bone.id }] : []);
  });
  const cues = (shot.effectCues ?? []).flatMap(cue => {
    if (cue.driver.kind !== 'marker') return [];
    const marker = shot.timelineMarkers?.find(row => row.id === cue.driver.id);
    if (!marker || Math.abs(marker.timeMs - locator.sourceTimeMs) > Math.ceil(42 * source.span.rate) ||
      !cue.anchorLayerId) return [];
    return [{ id: cue.id, label: cue.name + ' · ' + marker.timeMs + ' ms', cue, marker }];
  });
  const cue = cues.find(row => row.id === choices.cue);
  const table = shot.layers.find(row => row.id === cue?.cue.anchorLayerId);
  const hasCup = (id: string) => cue?.cue.layerIds.includes(id) || cue?.cue.parentKeys?.some(key => key.layerId === id) ||
    shot.timelineEvents.some(event => event.layerId === id && cue?.cue.eventIds.includes(event.id));
  const cups = shot.layers.filter(row => row.id !== table?.id && hasCup(row.id));
  const reset = () => { setPlans(undefined); setError(''); };
  const update = (field: keyof typeof choices, id: string) => {
    setChoices(old => ({ ...old, [field]: id, ...(field === 'cue' ? { table: '', cup: '' } : {}) }));
    reset();
  };
  const live = () => visible && editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === locator.shotId;
  const inspect = () => {
    if (!live()) return;
    const protect: ImpactReworkProtection[] = [
      ...(opening ? [{ label: '开门段（前两秒）', kind: 'both' as const, startMs: 0, endMs: 2000 }] : []),
      ...(silence !== undefined ? [{ label: '两秒静默', kind: 'sound' as const, startMs: silence, endMs: silence + 2000 }] : []),
    ];
    let edits: ImpactReworkEdit[];
    if (mode === 'sound') {
      const archived = entry.sounds.find(row => row.clipId === choices.clip);
      if (!archived || !choices.audio) { setError('请选择归属本出镜的撞击声及替换素材。'); return; }
      edits = [{ kind: 'sound', clipId: archived.clipId, expectedAssetId: archived.assetId, expectedAssetSha256: archived.assetSha256, assetId: choices.audio }];
    } else {
      const hand = hands.find(row => row.id === choices.hand);
      if (!hand || !cue || !table || !choices.table) { setError('请指明拍桌的手、桌面线和已标记的接触。'); return; }
      edits = (['soft', 'medium', 'strong'] as const).map(strength => ({ kind: 'slap', actorLayerId: hand.layerId, handBoneId: hand.boneId,
        tableLayerId: table.id, supportMarkId: choices.table, markerId: cue.marker.id, cueId: cue.id, strength,
        delayFrames: strength === 'strong' ? 1 : 0, ...(choices.cup && { cupLayerId: choices.cup }) }));
    }
    const rows: Plan[] = [], failures: string[] = [];
    edits.forEach((edit, index) => {
      try { rows.push(planImpactRework(snapshot.project, locator, edit, protect)); }
      catch (cause) { failures.push((mode === 'slap' ? ['轻拍', '中拍', '重拍'][index] + '：' : '') +
        (cause instanceof Error ? cause.message : '无法准备局部方案。')); }
    });
    setPlans({ revision: snapshot.revision, rows });
    setError(failures.join(' '));
  };
  const rows = plans?.revision === snapshot.revision ? plans.rows : [];
  return <section aria-label="审片局部返工">
    <h3>审片局部返工</h3>
    <p>交付 {(entry.outputTimeMs / 1000).toFixed(2)} 秒 · 出镜 {source.span.index + 1} · 源 {locator.sourceTimeMs} ms</p>
    <p>指纹只确认本镜演法记录，不代表共用资源未变；原成片请从交付文件回看，候选用当前工程资源。</p>
    <fieldset disabled={!visible} className="animation-curve-fields">
      <label>返工方式<select value={mode} onChange={event => { setMode(event.currentTarget.value as ImpactReworkEdit['kind']); reset(); }}>
        <option value="sound">仅换独立撞击声</option><option value="slap">排三种拍桌力度</option>
      </select></label>
      {mode === 'sound' ? <>
        <Pick label="交付中的独立撞击声" list={entry.sounds.map(row => ({ id: row.clipId, label: row.name }))} value={choices.clip} change={id => update('clip', id)} />
        <Pick label="换成音源" list={snapshot.project.assets.filter(row => row.kind === 'audio')
          .map(row => ({ id: row.id, label: row.name }))} value={choices.audio} change={id => update('audio', id)} />
      </> : <>
        <Pick label="真实手骨" list={hands} value={choices.hand} change={id => update('hand', id)} />
        <Pick label="拍桌接触关联" list={cues} value={choices.cue} change={id => update('cue', id)} />
        <Pick label="桌面接触线" list={(table?.contactMarks ?? []).filter(row => row.kind === 'ground' && row.end)
          .map(row => ({ id: row.id, label: row.name }))} value={choices.table} change={id => update('table', id)} />
        {cups.length > 0 && <label>允许跟随的杯子<select value={choices.cup} onChange={event => update('cup', event.currentTarget.value)}>
          <option value="">不许改杯子</option>{cups.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>}
      </>}
      <details><summary>保护开门和静默</summary>
        <label><input type="checkbox" checked={opening} onChange={event => { setOpening(event.currentTarget.checked); reset(); }} />保护序列前两秒</label>
        <NumericField label="两秒静默的序列起点 (ms)" scrubLabel="拖动调节静默起点" scope={locator.sequenceId}
          value={String(silence ?? '')} step={1} min={0} max={86_398_000}
          onCommit={value => { setSilence(Math.round(value)); reset(); }} onEmptyCommit={() => { setSilence(undefined); reset(); }} />
      </details>
      <Button variant="secondary" onClick={inspect}>查影响并准备返工</Button>
    </fieldset>
    {rows.length > 0 && onPreview && <Button variant="secondary" disabled={!visible} onClick={() => {
      if (live()) onPreview(impactPreviewProject(snapshot.project, locator.sequenceId, rows[0]!.previewRange), locator.shotId);
    }}>试听当前工程版与前后镜</Button>}
    {rows.map(row => <div key={row.takeId} className="rehearsal-workbench-row">
      <strong>{row.label}</strong>
      <span>{row.direct.join('；')}</span>
      <span>{row.following.length ? row.following.join('；') : '没有需要跟随移动的杯桌或声音'}</span>
      <span>保护：{row.preserved.join('；')}。试听范围包含邻近出镜；不自动改邻镜。</span>
      {onPreview && <Button variant="secondary" disabled={!visible} onClick={() => {
        if (live()) onPreview(impactPreviewProject(row.project, locator.sequenceId, row.previewRange), locator.shotId);
      }}>试听此方案与前后镜</Button>}
      <Button disabled={!visible} onClick={() => {
        if (!live()) return;
        try {
          if (mode === 'sound') editorProjectStore.assertAssetNotDeleting(choices.audio);
          editorProjectStore.updateProject(row.project, '采纳指定出镜的拍桌返工');
          setLocator(row.locator);
          reset();
        } catch (cause) { setError(cause instanceof Error ? cause.message : '这次返工没有保存。'); }
      }}>只采纳到本次出镜</Button>
    </div>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
