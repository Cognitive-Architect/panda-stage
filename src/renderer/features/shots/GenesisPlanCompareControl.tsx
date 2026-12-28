import { useMemo, useRef, useState } from 'react';
import type { Project, Shot } from '../../../domain';
import { evaluateExportShotAtTime } from '../../../export-renderer/evaluateExportShotAtTime';
import type { ScriptPerformancePlan } from '../../../domain/scene/scriptPerformancePlanner';
import { CanvasStage } from '../../stage/CanvasStage';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import type { GenesisScriptCompareResponse } from '../../../shared/genesis-script-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui/Button';
import type { GenesisScriptActions } from './GenesisScriptContext';

type Receipt = Extract<GenesisScriptCompareResponse, { ok: true }>;
type Selection = { snapshot: EditorProjectSnapshot; scope: string; token: string; plan: ScriptPerformancePlan };

function GenesisTrialFrame({ project, shot, root, trial, label }: {
  project: Project; shot: Shot; root: string; trial: NonNullable<Receipt['a']['trial']>; label: string;
}) {
  const evaluated = useMemo(() => evaluateExportShotAtTime(project, shot, trial.timeMs), [project, shot, trial.timeMs]);
  const imagePlan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [project, shot, evaluated]);
  const assets = useProductPreviewImages(root, project, imagePlan);
  const [failed, setFailed] = useState(false);
  return <section aria-label={label}>
    <strong>{label}</strong>
    {failed || assets.status === 'error' || assets.status === 'degraded' ? <p role="alert">素材或画面未能完整显示，不能确认试摆效果。</p>
      : assets.status !== 'ready' ? <p role="status">读取本次候选画面素材中</p>
        : <CanvasStage project={project} evaluatedShot={evaluated} camera={trial.camera} assetUrls={assets.urls}
          caption={null} onError={() => setFailed(true)} onImageResourceFailure={() => setFailed(true)} />}
  </section>;
}

function trialShot(plan: ScriptPerformancePlan | undefined, blockIndex: number, trial?: Receipt['a']['trial']) {
  const project = plan?.candidateProject;
  if (!project || !trial || !plan?.createdShotIds.includes(trial.shotId) ||
      plan.blocks.find(row => row.scene.blockIndex === blockIndex)?.scene.createdShotId !== trial.shotId) return;
  const shot = project.shots.find(row => row.id === trial.shotId);
  return shot && { project, shot };
}
const optionName = { borrow: '借用 / 换角', adapt: '改造', supply: '补件', stage: '摆姿 / 构图 / 借镜头' };

export function GenesisPlanCompareControl({ snapshot, instanceId, scope, token, blocks, plan, compare, disabled }: {
  snapshot: EditorProjectSnapshot; instanceId: number; scope: string; token?: string;
  blocks: readonly number[]; plan?: ScriptPerformancePlan | null; compare: NonNullable<GenesisScriptActions['compare']>; disabled: boolean;
}) {
  const [retained, setRetained] = useState<Selection>();
  const [blockIndex, setBlockIndex] = useState(1);
  const [result, setResult] = useState<{ key: string; receipt: GenesisScriptCompareResponse }>();
  const [pending, setPending] = useState<string>();
  const [trialKey, setTrialKey] = useState<string>();
  const a = retained?.snapshot === snapshot && retained.scope === scope ? retained.token : undefined;
  const key = JSON.stringify([scope, a, token, blockIndex, snapshot.revision]);
  const live = useRef({ key, snapshot }); live.current = { key, snapshot };
  const ticket = useRef(0);
  const receipt = result?.key === key ? result.receipt : undefined;
  function clear() { ++ticket.current; setResult(undefined); setPending(undefined); setTrialKey(undefined); }
  async function run() {
    if (!a || !token || a === token || !blocks.includes(blockIndex) || editorProjectStore.getSnapshot() !== snapshot) return;
    const generation = ++ticket.current;
    setPending(key); setResult(undefined); setTrialKey(undefined);
    try {
      const response = await compare({ projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: instanceId, tokenA: a, tokenB: token, blockIndex });
      if (ticket.current !== generation || live.current.key !== key || live.current.snapshot !== snapshot ||
          editorProjectStore.getSnapshot() !== snapshot) return;
      if (response.ok && (response.tokenA !== a || response.tokenB !== token || response.blockIndex !== blockIndex)) {
        setResult({ key, receipt: { ok: false, message: '比较回执不属于当前两方案与镜头。' } }); return;
      }
      setResult({ key, receipt: response });
    } catch {
      if (ticket.current === generation && live.current.key === key && live.current.snapshot === snapshot)
        setResult({ key, receipt: { ok: false, message: '当前候选无法核对，请重新留存方案。' } });
    } finally { if (ticket.current === generation) setPending(undefined); }
  }
  const left = receipt?.ok ? trialShot(retained?.plan, blockIndex, receipt.a.trial) : undefined;
  const right = receipt?.ok ? trialShot(plan ?? undefined, blockIndex, receipt.b.trial) : undefined;
  const commonCamera = !!(receipt?.ok && receipt.a.trial && receipt.b.trial &&
    JSON.stringify(receipt.a.trial.camera) === JSON.stringify(receipt.b.trial.camera) &&
    left && right && left.project.width === right.project.width && left.project.height === right.project.height);
  const side = (label: string, value: Receipt['a']) => <section aria-label={label}>
    <strong>{label} · {value.shotName}</strong>
    <p>{value.included ? '已纳入' : '已跳过'} · {value.applicable ? '本镜规划可生成' : '本镜规划未完成'} · {value.planHasIssues ? '整套仍有待核对问题' : '规划未报问题'} · {value.durationMs}ms · {value.directorStyle ?? '未登记导演风格'} · 相机键 {value.cameraKeys.length}</p>
    <p>{value.templateId ? '含模板继承槽位' : '无模板继承'}</p>
    <ul>{value.slots.map(row => <li key={row.kind + ':' + row.index}
      title={row.selected ? JSON.stringify(row.selected) : undefined}>
      {row.kind} {row.index + 1} · {row.name ?? '无名'} · {row.status} · 拟选 {row.selectedName ?? '未选'}
      {row.basis && (row.basis === 'manual' ? ' · 导演明确选择' : ' · 规划或模板继承')}
      {row.actualName !== undefined && <> · 实际 {row.actualName ?? '未布置'}{row.actualAppearanceName && ' / 外观 ' + row.actualAppearanceName}</>}
      {row.workState === 'not-applicable' ? ' · 镜头已主动跳过' : row.workState === 'locked' ? ' · 锁定原件' : row.workState === 'missing' ? ' · 确实缺件' : row.unresolved && ' · 待核对'}
      {row.message && <small>{row.message}</small>}
      {row.provisional && '（临时规划资源）'}
      {row.layout && ` · 规划位置 ${row.layout.x}, ${row.layout.y} · 比例 ${row.layout.scaleX}, ${row.layout.scaleY} · ${row.layout.flipX ? '翻转' : '未翻转'}`}
      {row.sourceSize ? ` · 登记原图 ${row.sourceSize.width}×${row.sourceSize.height}` : ' · 登记尺寸未知'}
      {row.alternatives && <details><summary>缺件方案：借用、改造或补件</summary>
        <p>{row.alternatives.message ?? '尚未完成此槽位'} · 可选择工程登记候选 {row.alternatives.candidateCount} 件（不等于适配）。</p>
        {row.alternatives.candidates.map((candidate, index) => <small key={index}>{candidate.name} · </small>)}
        {row.alternatives.options.map(option => <p key={option.kind}><strong>{optionName[option.kind]}</strong> · {option.basis}<br />
          待办：{option.work}<br />风险：{option.risk}</p>)}
      </details>}
    </li>)}</ul>
    {value.workEvidence && <details><summary>已观察的待处理项 {value.workEvidence.steps.length}{value.workEvidence.omitted ? '（另有 ' + value.workEvidence.omitted + ' 项）' : ''}</summary>
      <p>只列本次保留方案的已知事项，不是总工作量或工时；不能核实的留未知。</p>
      {value.workEvidence.steps.map((item, i) => <p key={i}>{item.subject} · {item.evidence}</p>)}
    </details>}
    {value.trial?.overlaps.map((row, i) => <p key={'overlap'+i}>{row.foreground} 与 {row.behind} 开场轮廓范围相交，检查遮挡。</p>)}
    {value.trial?.geometryIncomplete && <p>部分开场几何不能核对；请看实际试摆。</p>}
    {value.parseIssues.map((row, i) => <p key={'parse'+i}>{row.code} · {row.message}</p>)}
    {value.sceneIssues.map((row, i) => <p key={i}>{row.severity} · {row.message}</p>)}
    {value.dialogueIssues.map(row => <p key={'d' + row.ordinal}>台词 {row.ordinal} · {row.issueCode ?? row.status}</p>)}
    {value.performanceIssues.map((row, i) => <p key={'p'+i}>动作 {row.action ?? '未识别'} · {row.issueCode ?? row.status}</p>)}
  </section>;
  return <details onToggle={event => { if (event.target === event.currentTarget && !event.currentTarget.open) setTrialKey(undefined); }}>
    <summary>同剧本两方案核对</summary>
    <Button variant="secondary" disabled={disabled || !token || !plan} onClick={() => {
      if (!token || !plan || editorProjectStore.getSnapshot() !== snapshot) return;
      clear(); setRetained({ snapshot, scope, token, plan });
    }}>留作方案 A</Button>
    {a && <span>方案 A 已登记；修改选材或布置并等新候选生成，再比较。候选过期须重新留存。</span>}
    {a && <Button variant="secondary" onClick={() => { clear(); setRetained(undefined); }}>放弃方案 A</Button>}
    <label>核对镜头<select aria-label="两方案核对镜头" value={blockIndex} onChange={event => { clear(); setBlockIndex(Number(event.currentTarget.value)); }}>
      {blocks.map(block => <option key={block} value={block}>{block}</option>)}
    </select></label>
    <Button variant="secondary" disabled={disabled || !a || !token || a === token || !blocks.includes(blockIndex) || pending === key}
      onClick={() => void run()}>核对 A 与当前方案 B</Button>
    {receipt && !receipt.ok && <p role="alert">{receipt.message}</p>}
    {receipt?.ok && <div aria-label="两方案规划回执">
      <p>只读规划对照：尺寸按登记原图，相机键仅比较时间、缩放和中心坐标；布局按候选参数。开场轮廓相交仅是几何遮挡提醒；实际画面风险、表演适配及补件工时需试看核对，不会采用任何方案。</p>
      <p>{JSON.stringify(receipt.a.cameraKeys) === JSON.stringify(receipt.b.cameraKeys) && receipt.a.cameraKeys.length
        ? '登记相机键的时间、缩放和中心坐标相同；其他机位参数未核对，不能确认同机位' : '未证明同机位'}</p>
      {commonCamera && <>
        <Button variant="secondary" disabled={disabled} onClick={() => setTrialKey(trialKey === key ? undefined : key)}>
          {trialKey === key ? '关闭并排试摆' : '固定全景机位并排试摆'}
        </Button>
        {!disabled && trialKey === key && left && right && receipt.a.trial && receipt.b.trial &&
          <div className="genesis-plan-trial-grid" aria-label="固定机位开场试摆">
            <GenesisTrialFrame key={key + ':a'} root={snapshot.projectRoot} {...left} trial={receipt.a.trial} label="试摆 A" />
            <GenesisTrialFrame key={key + ':b'} root={snapshot.projectRoot} {...right} trial={receipt.b.trial} label="试摆 B" />
          </div>}
      </>}
      {side('方案 A', receipt.a)}{side('方案 B', receipt.b)}
    </div>}
  </details>;
}
