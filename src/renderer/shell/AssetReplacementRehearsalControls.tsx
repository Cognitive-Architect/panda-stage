import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { AssetReplacementInputFields } from '../../shared/desktop-automation-asset-replacement-api';
import { exportFrameIndexAtOrAfter } from '../../domain/timeline/frame-grid';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { Button } from '../ui';
import { RehearsalObservationControls } from './RehearsalObservationControls';

type Command = z.infer<typeof DesktopRehearsalSchema>;
type Scope = z.infer<typeof AssetReplacementInputFields.scope>;
type Target = Extract<Scope, { kind: 'selected' }>['targets'][number];
type Plan = { canApply: boolean; observationUnavailable?: string; affectedShotIds: string[]; originalReferenceCount: number;
  remainingReferenceCount: number; sharedDefinitionImpacts: { characterId: string; shotAppearances: number; templateAppearances: number }[]; targets: { target: Target; state: 'ready' | 'blocked'; sharedDefinition: boolean; note?: string }[] };
type Candidate = { id: string; version: number; label: string; changed: number; sharedImpact?: unknown };
type Group = Plan & { setId: string; shotIds: string[]; revision: number; candidates: Candidate[] };

function targetLabel(project: Project, target: Target) {
  if ('shotId' in target) {
    const shot = project.shots.find(row => row.id === target.shotId);
    const layer = 'layerId' in target ? shot?.layers.find(row => row.id === target.layerId) : undefined;
    return [shot?.name ?? '原镜头', layer?.name ?? ('dialogueId' in target ? '对白' : '音轨'),
      'partId' in target ? '实例部件' : undefined].filter(Boolean).join(' / ');
  }
  const owner = project.characters.find(row => row.id === target.characterId);
  const kindLabels: Record<Exclude<Target, { shotId: string }>['kind'], string> = {
    'character-part': '定义部件', 'character-body': '身体', 'character-head': '头部', 'character-expression': '表情',
    'character-mouth': '张嘴', 'mouth-pose': '口型', 'skin-whole': '整图皮肤', 'skin-part': '皮肤部件',
    'skin-expression': '皮肤表情', 'skin-mouth': '皮肤张嘴', 'skin-pose': '皮肤口型',
  };
  const label = 'partId' in target && owner?.mode === 'adaptive-parts' ? owner.parts.find(row => row.partId === target.partId)?.displayName
    : 'expressionId' in target ? owner?.expressions?.find(row => row.id === target.expressionId)?.name
    : 'skinId' in target && owner?.mode !== 'composite' ? owner?.skins?.find(row => row.id === target.skinId)?.name
    : undefined;
  return [owner?.name ?? '共享角色', kindLabels[target.kind], label, '影响其他引用'].filter(Boolean).join(' / ');
}

/** Same native rehearsal/observation owner as the rest of the workbench.
 * Changing the requested selection discards the previous uncommitted set. */
export function AssetReplacementRehearsalControls({ project, revision, session, disabled, onStatus }: {
  project: Project; revision: number; session: Command['session']; disabled: boolean; onStatus?: (message: string) => void;
}) {
  const [source, setSource] = useState('');
  const [replacement, setReplacement] = useState('');
  const [plan, setPlan] = useState<Plan>();
  const [keys, setKeys] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [control, setControl] = useState('');
  const [group, setGroup] = useState<Group>();
  const [shotId, setShotId] = useState('');
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [partial, setPartial] = useState(false);
  const pendingConfirmation = useRef(false);
  const [message, setMessage] = useState('');
  const epoch = useRef(0);
  const ownedSet = useRef<string | undefined>(undefined);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const isCurrent = () => editorProjectStore.getProjectInstanceId() === session.instanceId &&
    editorProjectStore.getSnapshot()?.project === project && editorProjectStore.getSnapshot()?.revision === revision;
  const images = project.assets.filter(row => row.kind === 'image' && row.sha256);
  const release = (id: string) => window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId: id } }).catch(() => undefined);
  function cancel() {
    epoch.current++;
    const previous = ownedSet.current; ownedSet.current = undefined;
    if (previous) void release(previous);
    setGroup(undefined); setPartial(false); setMessage('');
  }
  useEffect(() => () => {
    epoch.current++;
    const previous = ownedSet.current;
    if (previous && !pendingConfirmation.current) void window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: sessionRef.current,
      action: { kind: 'release', setId: previous } }).catch(() => undefined);
  }, []);
  const clear = () => { cancel(); setPlan(undefined); setKeys([]); setAll(false); setControl(''); };
  async function run(action: Command['action']) {
    const confirmation = action.kind === 'confirm';
    if (confirmation) pendingConfirmation.current = true;
    const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action }).catch(error => {
      if (confirmation) setUnknown(true);
      throw error;
    });
    if (confirmation && (result.ok || !result.outcomeUnknown)) pendingConfirmation.current = false;
    if (!result.ok) { if (confirmation && result.outcomeUnknown) setUnknown(true); throw Error(result.message); }
    return result.data;
  }
  async function inspect() {
    clear(); const request = epoch.current;
    setBusy(true);
    try {
      const data = await run({ kind: 'asset-replacement-plan', expectedRevision: revision, sourceAssetId: source,
        replacementAssetId: replacement, scope: { kind: 'project' } });
      if (epoch.current === request && isCurrent()) setPlan(data as Plan);
    } catch (error) { if (epoch.current === request) setMessage(String(error instanceof Error ? error.message : error)); }
    finally { if (epoch.current === request) setBusy(false); }
  }
  async function start() {
    cancel(); const request = epoch.current;
    const targets = plan?.targets.filter(row => row.state === 'ready' && keys.includes(JSON.stringify(row.target))).map(row => row.target) ?? [];
    const scope: Scope = all ? { kind: 'project' } : { kind: 'selected', targets };
    setBusy(true);
    try {
      const data = await run({ kind: 'asset-replacement-start', expectedRevision: revision, sourceAssetId: source, replacementAssetId: replacement,
        scope, ...(control && { controlShotIds: [control] }) });
      const created = data as Group;
      if (epoch.current !== request || !isCurrent()) { if (created.setId) void release(created.setId); return; }
      ownedSet.current = created.setId; setGroup(created); setShotId(created.shotIds[0] ?? '');
    } catch (error) { if (epoch.current === request) setMessage(String(error instanceof Error ? error.message : error)); }
    finally { if (epoch.current === request) setBusy(false); }
  }
  async function confirm() {
    if (!group || unknown || !isCurrent()) return;
    const candidate = group.candidates.find(row => row.changed > 0);
    if (!candidate) return;
    setBusy(true); setMessage('');
    try {
      const result = await run({ kind: 'confirm', setId: group.setId, candidateId: candidate.id, expectedRevision: revision,
        directorNote: '已审阅明确素材引用的换源范围', ...(candidate.sharedImpact ? { authorizeSharedImpact: true } : {}),
        ...(partial && { acceptPartialMedia: true }) });
      if (result.status === 'confirmed') {
        const status = result.directorReviewStatus === 'unavailable' ? '已采纳，返工记录未确认；请勿重复采纳。' : '已采纳选定范围。';
        setMessage(status); onStatus?.(status);
        ownedSet.current = undefined; void release(group.setId); setGroup(undefined); setPlan(undefined);
      } else {
        setPartial(result.status === 'retention-incomplete');
        setMessage(result.status === 'retention-incomplete' ? '部分历史对照素材不能留存；尚未写入。仍可明确接受缺项，确切换源画稿字节必须有效。' : String(result.message ?? '尚未采纳，请核对原回执。'));
      }
    } catch (error) { setMessage(String(error instanceof Error ? error.message : error)); }
    finally { setBusy(false); }
  }
  const valid = !disabled && !busy && !unknown && isCurrent();
  const selectedShot = project.shots.find(row => row.id === shotId);
  return <details><summary>素材引用换源</summary>
    <div className="rehearsal-workbench-row">
      <label>原素材 <select value={source} disabled={!valid} onChange={event => { clear(); setSource(event.target.value); setReplacement(''); }}>
        <option value="">选择原图</option>{images.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}</select></label>
      <label>新素材 <select value={replacement} disabled={!valid} onChange={event => { clear(); setReplacement(event.target.value); }}>
        <option value="">选择新图</option>{images.filter(asset => asset.id !== source).map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}</select></label>
      <Button variant="secondary" disabled={!valid || !source || !replacement} onClick={() => void inspect()}>核对实际引用</Button>
    </div>
    {plan && <section aria-label="换源授权范围">
      <p>原图有 {plan.originalReferenceCount} 个引用。只采纳明确选择的引用。</p>
      {plan.sharedDefinitionImpacts.map(impact => <p key={impact.characterId}>{project.characters.find(row => row.id === impact.characterId)?.name ?? '共享角色'} · 共享定义 · {impact.shotAppearances} 个镜头实例、{impact.templateAppearances} 个模板引用</p>)}
      {plan.targets.map(row => { const key = JSON.stringify(row.target); return <label key={key} className="rehearsal-workbench-pick">
        <input type="checkbox" checked={all || keys.includes(key)} disabled={!valid || all || row.state !== 'ready'} onChange={event => {
          cancel(); setKeys(previous => event.target.checked ? [...previous, key] : previous.filter(value => value !== key)); }} />
        <span>{targetLabel(project, row.target)}{row.state === 'blocked' ? ' · 不可替换' : ''}</span>{row.note && <small>{row.note}</small>}
      </label>; })}
      <label><input type="checkbox" checked={all} disabled={!valid || !plan.canApply || !!plan.observationUnavailable}
        onChange={event => { cancel(); setAll(event.target.checked); }} />全工程合法引用</label>
      <label>独立对照 <select value={control} disabled={!valid} onChange={event => { cancel(); setControl(event.target.value); }}>
        <option value="">无</option>{project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}</select></label>
      <Button disabled={!valid || (!all && !keys.length)} onClick={() => void start()}>生成同版原图／新图对照</Button>
    </section>}
    {group && group.revision === revision && <section aria-label="换源候选">
      <p>本次影响 {group.affectedShotIds.length} 个镜头，原图仍有 {group.remainingReferenceCount} 个引用。</p>
      <label>观察镜头 <select value={shotId} disabled={!valid} onChange={event => setShotId(event.target.value)}>
        {group.shotIds.map(id => <option key={id} value={id}>{project.shots.find(row => row.id === id)?.name ?? '镜头'}{group.affectedShotIds.includes(id) ? ' · 受影响' : ' · 独立对照'}</option>)}</select></label>
      {selectedShot && <RehearsalObservationControls key={`${group.setId}:${shotId}`} setId={group.setId} shotId={shotId} revision={revision} session={session}
        candidates={group.candidates} currentFrame={0} frameCount={exportFrameIndexAtOrAfter(selectedShot.durationMs, project.fps)}
        output={{ width: 960, height: 540 }} stageSize={{ width: project.width, height: project.height }} targetFollowingDisabled={!valid}
        submit={async action => {
          const admitted = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action });
          return admitted.ok ? { ok: true, data: { revision: action.expectedRevision, status: 'running', playbackAvailable: false, candidates: [] } } : admitted;
        }} />}
      <Button variant="secondary" disabled={!valid} onClick={cancel}>放弃候选</Button>
      <Button disabled={!valid} onClick={() => void confirm()}>{partial ? '接受留存缺项并采纳' : '确认采纳选定引用'}</Button>
    </section>}
    {unknown && <p role="alert">采纳结果未确认，请核对原工程和导演采纳记录，不重复提交。</p>}
    {message && <p role="status">{message}</p>}
  </details>;
}
