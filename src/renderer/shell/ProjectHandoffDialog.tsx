import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { DesktopProjectHandoffWorkbenchRequest, PortableProjectHandoffAction } from '../../shared/desktop-automation-api';
import { MAX_OBSERVATION_FRAME_CHUNK_BYTES } from '../../shared/desktop-frame-observation';
import { Button } from '../ui';
import { isTopmostModalElement, trapDialogTabKey } from '../ui/dialogFocus';

type SealCommand = Extract<DesktopProjectHandoffWorkbenchRequest, { kind: 'seal' }>['command'];
type ReceivePending = {
  command: Extract<PortableProjectHandoffAction, { kind: 'receive' }>;
  source: z.infer<typeof identity> & { revision: number };
  target?: { projectRoot: string; projectId: string; sha256: string };
};
export type ProjectHandoffRecovery = { sealCommand?: SealCommand; sealReceipt?: z.infer<typeof sealReceiptSchema>; receivePending?: ReceivePending };
type CopySource = { name: string; projectId: string; instanceId: number; revision: number; dirty: boolean };
const sha = z.hash('sha256');
const identity = z.object({ originProjectId: z.uuid(), sealedProjectId: z.uuid(), sha256: sha });
const manifestPage = z.object({
  assets: z.array(z.object({ assetId: z.uuid(), name: z.string().optional(), byteCount: z.int().nonnegative(), sha256: sha,
    state: z.enum(['verified', 'missing', 'missing-or-changed']).optional() })),
  assetTotal: z.int().nonnegative(), nextAssetOffset: z.int().nullable(),
});
const sourceProgressSchema = z.object({ operationId: z.uuid(), sourceRevision: z.int().nonnegative(),
  sourceStatus: z.enum(['stopped', 'cancelled']), units: z.array(z.object({
    id: z.string(), state: z.enum(['verified', 'partial', 'unknown', 'unstarted', 'failed', 'cancelled']),
    blockedByManagedAssets: z.array(z.uuid()).optional(),
  })) });
const productionEvidence = {
  productionState: z.enum(['source-progress-only', 'not-transferred']),
  operationState: z.literal('unknown'), resumeAvailable: z.literal(false),
  sourceProgress: sourceProgressSchema.optional(),
};
const inspectedSchema = identity.extend({ revision: z.int().nonnegative(), authorization: z.literal('not-established'),
  assetFiles: z.int().nonnegative(), shotCount: z.int().nonnegative(), missingManagedFiles: z.int().nonnegative(),
  format: z.literal('split-manifest').optional(), managedManifest: manifestPage.optional(), ...productionEvidence });
const receiverSchema = identity.extend({ projectRoot: z.string().min(1), projectId: z.uuid(),
  sourceRevision: z.int().nonnegative(), authorization: z.literal('not-established') });
const receivedSchema = z.object({ receipt: identity.extend({ recipientProjectId: z.uuid(), sourceRevision: z.int().nonnegative() }),
  managedDependencies: manifestPage.optional(), authorization: z.literal('not-established'), ...productionEvidence });
const rangeSchema = identity.extend({ kind: z.enum(['project-package', 'project-managed-asset']),
  byteOffset: z.int().nonnegative(), byteCount: z.int().nonnegative(), totalBytes: z.int().nonnegative(),
  nextOffset: z.int().nonnegative().nullable(), assetId: z.uuid().optional(), packageSha256: sha.optional() });
const sealReceiptSchema = z.object({ status: z.string(), error: z.string().optional(), packagePath: z.string().optional(),
  packageRef: z.object({ sha256: sha, totalBytes: z.int().nonnegative() }).optional(),
  copy: z.object({ projectId: z.uuid(), projectRoot: z.string() }).optional() });

function ProductionSourceEvidence({ progress }: { progress?: z.infer<typeof sourceProgressSchema> }) {
  return progress ? <details><summary>原生产进度（只读证据，不是续作授权）</summary>
    <p>原操作 <code>{progress.operationId}</code> · 修订 {progress.sourceRevision} · {progress.sourceStatus === 'stopped' ? '已停止' : '已取消'}</p>
    <ul>{progress.units.map(unit => <li key={unit.id}><code>{unit.id}</code> · {{
      verified: '原回执已核验', partial: '原部分完成', unknown: '原结果未知（只查原回执）',
      unstarted: '原未开始', failed: '原失败', cancelled: '原取消',
    }[unit.state]}{unit.blockedByManagedAssets?.length ? <p>本地明确受阻素材：{unit.blockedByManagedAssets.join('、')}</p> : null}</li>)}</ul>
    <p>接收权限未建立；不自动续作。</p></details> : <p>没有转移生产进度；原操作结果未知。</p>;
}

/** This dialog retains only local choices and receipt references. All file
 * inspection, copy, sealed bytes and missing-only restore remain Main-owned. */
export function ProjectHandoffDialog({ source, opener, onClose, recovery }: {
  source: CopySource | null; recovery: ProjectHandoffRecovery; opener?: HTMLElement | null; onClose(): void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [packagePath, setPackagePath] = useState(recovery.receivePending?.command.packagePath ?? recovery.sealReceipt?.packagePath ?? '');
  const [digest, setDigest] = useState(recovery.receivePending?.command.sha256 ?? recovery.sealReceipt?.packageRef?.sha256 ?? '');
  const [directory, setDirectory] = useState('');
  const [name, setName] = useState('');
  const [split, setSplit] = useState(false);
  const [sourceOperation, setSourceOperation] = useState('');
  const [authorizedSource, setAuthorizedSource] = useState<string>();
  const sourceKey = source ? JSON.stringify([source.projectId, source.instanceId, source.revision, source.dirty]) : '';
  const sealAuthorized = !!sourceKey && authorizedSource === sourceKey;
  const setSealAuthorized = (authorized: boolean) => setAuthorizedSource(authorized ? sourceKey : undefined);
  const [sealCommand, updateSealCommand] = useState(recovery.sealCommand);
  const [sealReceipt, updateSealReceipt] = useState(recovery.sealReceipt);
  function setSealCommand(command?: SealCommand) { recovery.sealCommand = command; updateSealCommand(command); }
  function setSealReceipt(receipt?: z.infer<typeof sealReceiptSchema>) { recovery.sealReceipt = receipt; updateSealReceipt(receipt); }
  const [inspect, setInspect] = useState<z.infer<typeof inspectedSchema>>();
  const [sourceOffset, setSourceOffset] = useState(0);
  const [range, setRange] = useState<z.infer<typeof rangeSchema>>();
  const [readAsset, setReadAsset] = useState('');
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(MAX_OBSERVATION_FRAME_CHUNK_BYTES);
  const [receiveAuthorized, setReceiveAuthorized] = useState(false);
  const [allowMissing, setAllowMissing] = useState(false);
  const [receivePending, updateReceivePending] = useState(recovery.receivePending);
  function setReceivePending(pending?: ReceivePending) { recovery.receivePending = pending; updateReceivePending(pending); }
  const receiveUnknown = !!receivePending;
  const [targetRoot, setTargetRoot] = useState(recovery.receivePending?.target?.projectRoot ?? '');
  const [targetId, setTargetId] = useState(recovery.receivePending?.target?.projectId ?? '');
  const [received, setReceived] = useState<z.infer<typeof receivedSchema>>();
  const [targetOffset, setTargetOffset] = useState(0);
  const [restoreAsset, setRestoreAsset] = useState('');
  const [restoreFile, setRestoreFile] = useState('');
  const [restoreAuthorized, setRestoreAuthorized] = useState(false);
  const [tab, setTab] = useState<'seal' | 'receive'>(recovery.sealCommand && !['completed', 'failed', 'cancelled'].includes(recovery.sealReceipt?.status ?? '') ? 'seal' : recovery.receivePending || !source ? 'receive' : 'seal');

  useEffect(() => {
    const previous = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [opener]);
  const sealUnsettled = !!sealCommand && (!sealReceipt || !['completed', 'failed', 'cancelled'].includes(sealReceipt.status));
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopmostModalElement(dialog.current)) return;
      event.preventDefault(); event.stopPropagation();
      if (!lock.current && !sealUnsettled) onClose();
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [onClose, sealUnsettled]);
  function close() {
    if (lock.current || sealUnsettled) {
      setNotice('请先核对原封存作业；不会重新发起复制。');
      return;
    }
    onClose();
  }

  async function perform(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setNotice('');
    try { await work(); } catch (error) { setNotice(error instanceof Error ? error.message : '本机交接回执不可用，请先核对原记录。'); }
    finally { lock.current = false; setBusy(false); }
  }
  async function invoke(request: DesktopProjectHandoffWorkbenchRequest) {
    const result = await window.pandaStage.desktopAutomation.projectHandoff(request);
    if (!result.ok) throw Error(result.message);
    return result.data;
  }
  const handoff = (action: PortableProjectHandoffAction, write = false) => invoke({ kind: 'handoff', action,
    ...(write && { authorize: 'local-copy' as const }) });
  const packageIdentity = { packagePath: packagePath.trim(), sha256: digest.trim() };
  const targetIdentity = { projectRoot: targetRoot.trim(), projectId: targetId.trim(), sha256: digest.trim() };
  const validDigest = sha.safeParse(packageIdentity.sha256).success;
  const validTarget = z.uuid().safeParse(targetIdentity.projectId).success && !!targetIdentity.projectRoot && validDigest;
  const validRead = Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_OBSERVATION_FRAME_CHUNK_BYTES;

  function clearPackageInspection() {
    setInspect(undefined); setRange(undefined); setReadAsset(''); setOffset(0); setReceiveAuthorized(false); setAllowMissing(false);
    setReceived(undefined); setRestoreAsset(''); setRestoreAuthorized(false);
  }
  function resetTargetInspection() { setReceived(undefined); setRestoreAsset(''); setRestoreFile(''); setRestoreAuthorized(false); }
  function resetDestination() { setReceiveAuthorized(false); setSealAuthorized(false); }

  async function chooseDirectory() { await perform(async () => {
    const result = await window.pandaStage.project.chooseDirectory();
    if (result.status === 'selected') { setDirectory(result.projectRoot); resetDestination(); }
  }); }

  async function seal() {
    await perform(async () => {
      if (!source || source.dirty || !sealAuthorized || sealUnsettled) return;
      const queried = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!queried.ok) throw Error(queried.message);
      const session = z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.int().nonnegative() }).parse(queried.data.session);
      if (session.projectId !== source.projectId || session.instanceId !== source.instanceId) throw Error('当前工程已变更，请重新选择。');
      const command: SealCommand = { name: 'project.save-as', session, expectedRevision: source.revision,
        jobId: crypto.randomUUID(), parentDirectory: directory.trim(), projectName: name.trim(), sealPackage: true,
        ...(split && { splitManifest: true }), ...(sourceOperation.trim() && { sourceOperationId: sourceOperation.trim() }) };
      setSealCommand(command); setSealReceipt(undefined); setSealAuthorized(false);
      // A lost IPC reply is not proof of a failed write. Keep the exact request for status-only lookup.
      const result = await window.pandaStage.desktopAutomation.projectHandoff({ kind: 'seal', command, authorize: 'local-copy' });
      if (!result.ok) {
        if (!result.outcomeUnknown) setSealCommand(undefined);
        throw Error(result.message);
      }
      showSeal(sealReceiptSchema.parse(result.data));
    });
  }

  function showSeal(receipt: z.infer<typeof sealReceiptSchema>) {
    setSealReceipt(receipt);
    if (receipt.status === 'completed' && receipt.packagePath && receipt.packageRef) {
      clearPackageInspection(); setPackagePath(receipt.packagePath); setDigest(receipt.packageRef.sha256);
      setNotice('已封存独立副本，保留原工程。可复制封存路径及原摘要进行接收。');
    } else if (receipt.status === 'failed') setNotice(receipt.error ?? '封存失败；原工程不变。');
    else setNotice('封存尚未结算，请查询原作业。');
  }

  async function checkSeal() { await perform(async () => {
    if (sealCommand) showSeal(sealReceiptSchema.parse(await invoke({ kind: 'seal-status', command: sealCommand })));
  }); }

  async function inspectPackage(page = 0) { await perform(async () => {
    setInspect(undefined); setReceiveAuthorized(false); setAllowMissing(false); setRange(undefined);
    setReadAsset(''); setOffset(0);
    const proof = inspectedSchema.parse(await handoff({ kind: 'inspect', ...packageIdentity, assetOffset: page }));
    if (proof.sha256 !== packageIdentity.sha256) throw Error('封存摘要不一致。');
    setInspect(proof); setSourceOffset(page);
  }); }
  async function readRange(at: number) { await perform(async () => {
    if (!inspect || !validRead || !Number.isSafeInteger(at) || at < 0) return;
    const proof = rangeSchema.parse(await handoff(readAsset ? { kind: 'read-asset', ...packageIdentity, assetId: readAsset,
      byteOffset: at, byteLimit: limit } : { kind: 'read', ...packageIdentity, byteOffset: at, byteLimit: limit }));
    if (proof.originProjectId !== inspect.originProjectId || proof.sealedProjectId !== inspect.sealedProjectId ||
        (readAsset ? proof.assetId !== readAsset || proof.packageSha256 !== inspect.sha256 : proof.sha256 !== inspect.sha256) ||
        proof.byteOffset !== at) throw Error('读取范围或封存身份不一致。');
    setRange(proof); setOffset(at);
  }); }

  async function inspectTarget(page = 0, exact = targetIdentity) {
    resetTargetInspection();
    const proof = receivedSchema.parse(await handoff({ kind: 'inspect-received', ...exact, assetOffset: page }));
    if (proof.receipt.recipientProjectId !== exact.projectId || proof.receipt.sha256 !== exact.sha256) throw Error('接收回执身份不一致。');
    setReceived(proof); setTargetOffset(page);
    const pending = recovery.receivePending;
    if (pending?.target && pending.target.projectRoot === exact.projectRoot &&
        pending.target.projectId === exact.projectId && pending.target.sha256 === exact.sha256 &&
        proof.receipt.originProjectId === pending.source.originProjectId &&
        proof.receipt.sealedProjectId === pending.source.sealedProjectId &&
        proof.receipt.sourceRevision === pending.source.revision) {
      setReceivePending(undefined);
      setNotice('已核验原接收回执，未重复接收；原工程不变。');
    }
  }
  async function receive() {
    await perform(async () => {
      if (!inspect || !receiveAuthorized || receiveUnknown || (inspect.format === 'split-manifest' && !allowMissing)) return;
      setReceiveAuthorized(false);
      const command = { kind: 'receive' as const, ...packageIdentity, parentDirectory: directory.trim(), projectName: name.trim(),
        ...(inspect.format === 'split-manifest' && allowMissing && { allowMissing: true as const }) };
      const pending = { command, source: { originProjectId: inspect.originProjectId, sealedProjectId: inspect.sealedProjectId,
        sha256: inspect.sha256, revision: inspect.revision } };
      setReceivePending(pending);
      const result = await window.pandaStage.desktopAutomation.projectHandoff({ kind: 'handoff', authorize: 'local-copy', action: command });
      if (!result.ok) {
        if (!result.outcomeUnknown) setReceivePending(undefined);
        throw Error(result.message);
      }
      const proof = receiverSchema.parse(result.data);
      if (proof.sha256 !== inspect.sha256 || proof.originProjectId !== inspect.originProjectId || proof.sealedProjectId !== inspect.sealedProjectId)
        throw Error('接收回执来源不一致，请核对原接收工程。');
      const target = { projectRoot: proof.projectRoot, projectId: proof.projectId, sha256: proof.sha256 };
      setReceivePending({ ...pending, target });
      setTargetRoot(proof.projectRoot); setTargetId(proof.projectId);
      await inspectTarget(0, target);
      setNotice('已接收独立工程，未替换原工程；权限、未决操作及费用不会随包继承。');
    });
  }
  async function restore() { await perform(async () => {
    const selected = received?.managedDependencies?.assets.find(row => row.assetId === restoreAsset && row.state === 'missing');
    if (!selected || !restoreAuthorized || !restoreFile.trim()) return;
    const assetFile = restoreFile.trim();
    resetTargetInspection(); // On transport loss, re-inspect original receiver; never silently repeat.
    await handoff({ kind: 'restore-dependency', ...targetIdentity, assetId: selected.assetId, assetFile }, true);
    await inspectTarget(targetOffset);
    setNotice('已核验并补齐选定缺件；未覆盖已有素材。');
  }); }

  const destination = <><label className="new-project-field">独立工程存放目录
    <span className="new-project-field-row"><input aria-label="独立工程存放目录" value={directory} onChange={e => { setDirectory(e.target.value); resetDestination(); }} />
      <Button variant="secondary" type="button" onClick={() => void chooseDirectory()}>选择文件夹</Button></span>
    </label><label className="new-project-field">新工程名称<input value={name} onChange={e => { setName(e.target.value); resetDestination(); }} /></label></>;
  return <div ref={dialog} className="new-project-dialog" aria-modal="true" role="dialog" aria-labelledby="project-handoff-heading"
    data-testid="project-handoff-dialog" onKeyDown={event => trapDialogTabKey(dialog.current, event.nativeEvent)}>
    <div className="new-project-dialog-body">
      <h3 id="project-handoff-heading">本机工程封存与接收</h3>
      <p>仅处理明确获准的本机工程和文件。封存不传递账号、付费许可、活动任务或锁，也不自动执行原操作。</p>
      <div className="new-project-field-row"><Button variant={tab === 'seal' ? 'primary' : 'secondary'} disabled={busy || sealUnsettled} onClick={() => setTab('seal')}>封存工程</Button>
        <Button variant={tab === 'receive' ? 'primary' : 'secondary'} disabled={busy || sealUnsettled} onClick={() => setTab('receive')}>接收 / 补件</Button></div>
      {tab === 'seal' ? <>
        <p>{source ? <>{source.name} · 修订 {source.revision} · {source.dirty ? '未保存，请先保存' : '已保存'}</> : '请先打开并保存源工程。'}</p>
        <fieldset disabled={busy || sealUnsettled || !source || source.dirty}>
          {destination}
          <label><input type="checkbox" checked={split} onChange={e => { setSplit(e.target.checked); setSealAuthorized(false); }} />分离素材清单（接收后另补素材）</label>
          <label className="new-project-field">已停止、明确授权的生产操作 ID（选填）
            <input value={sourceOperation} onChange={e => { setSourceOperation(e.target.value); setSealAuthorized(false); }} /></label>
          <label><input type="checkbox" checked={sealAuthorized} onChange={e => setSealAuthorized(e.target.checked)} />我确认有权在所选目录封存本工程及其素材。</label>
          <Button type="button" disabled={!sealAuthorized || !directory.trim() || !name.trim() || (!!sourceOperation.trim() && !z.uuid().safeParse(sourceOperation.trim()).success)}
            onClick={() => void seal()}>封存独立副本</Button>
        </fieldset>
        {sealCommand && <><p>原作业：<code>{sealCommand.jobId}</code></p>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => void checkSeal()}>查询原封存作业</Button></>}
        {sealReceipt?.status === 'completed' && sealReceipt.packageRef && <details open><summary>封存回执</summary>
          <p>{sealReceipt.copy?.projectRoot}</p><code>{sealReceipt.packagePath}</code><p>原摘要：<code>{sealReceipt.packageRef.sha256}</code> · {sealReceipt.packageRef.totalBytes} 字节</p></details>}
      </> : <fieldset disabled={busy}>
        <label className="new-project-field">封存文件路径<input value={packagePath} onChange={e => { setPackagePath(e.target.value); clearPackageInspection(); }} /></label>
        <label className="new-project-field">原封存 SHA256 摘要<input value={digest} onChange={e => { setDigest(e.target.value); clearPackageInspection(); }} /></label>
        <Button type="button" variant="secondary" disabled={!packagePath.trim() || !validDigest} onClick={() => void inspectPackage()}>核验封存及清单</Button>
        {inspect && <>
          <p>原工程 <code>{inspect.originProjectId}</code> · 封存副本 <code>{inspect.sealedProjectId}</code> · 修订 {inspect.revision}</p>
          <p>{inspect.shotCount} 个镜头 · {inspect.assetFiles} 个素材文件 · 缺件 {inspect.missingManagedFiles} · 授权未建立（需接收方另核）</p>
          <ProductionSourceEvidence progress={inspect.sourceProgress} />
          {inspect.managedManifest && <details><summary>分离素材清单（本页 {inspect.managedManifest.assets.length} / {inspect.managedManifest.assetTotal}）</summary>
            <ul>{inspect.managedManifest.assets.map(row => <li key={row.assetId}>{row.name && <strong>{row.name} · </strong>}<code>{row.assetId}</code> · {row.byteCount} 字节 · <code>{row.sha256}</code></li>)}</ul>
            {sourceOffset > 0 && <Button type="button" variant="secondary" onClick={() => void inspectPackage(Math.max(0, sourceOffset - 64))}>上一页</Button>}
            {inspect.managedManifest.nextAssetOffset !== null && <Button type="button" variant="secondary" onClick={() => void inspectPackage(inspect.managedManifest!.nextAssetOffset!)}>下一页</Button>}
          </details>}
          <details><summary>核验限定字节范围</summary>
            <label className="new-project-field">读取对象<select value={readAsset} onChange={e => { setReadAsset(e.target.value); setRange(undefined); setOffset(0); }}>
              <option value="">封存清单文件</option>{inspect.managedManifest?.assets.map(row => <option key={row.assetId} value={row.assetId}>{row.name ?? row.assetId}</option>)}</select></label>
            <label className="new-project-field">起始偏移<input type="number" min={0} value={offset} onChange={e => { setOffset(Number(e.target.value)); setRange(undefined); }} /></label>
            <label className="new-project-field">最大字节数<input type="number" min={1} max={MAX_OBSERVATION_FRAME_CHUNK_BYTES} value={limit} onChange={e => { setLimit(Number(e.target.value)); setRange(undefined); }} /></label>
            <Button type="button" variant="secondary" disabled={!validRead} onClick={() => void readRange(offset)}>读取并核验</Button>
            {range && <p>原摘要：<code>{range.sha256}</code> · 实际读取 [{range.byteOffset}, {range.byteOffset + range.byteCount}) / {range.totalBytes} 字节
              {range.nextOffset !== null && <Button type="button" variant="secondary" onClick={() => void readRange(range.nextOffset!)}>读取下一段</Button>}</p>}
          </details>
          {destination}
          {inspect.format === 'split-manifest' && <label><input type="checkbox" checked={allowMissing} onChange={e => { setAllowMissing(e.target.checked); setReceiveAuthorized(false); }} />明确允许缺件接收，缺失素材相关范围待补证</label>}
          <label><input type="checkbox" checked={receiveAuthorized} onChange={e => setReceiveAuthorized(e.target.checked)} />我确认获准接收到所选独立目录。</label>
          <Button type="button" disabled={receiveUnknown || !receiveAuthorized || !directory.trim() || !name.trim() || (inspect.format === 'split-manifest' && !allowMissing)}
            onClick={() => void receive()}>接收独立工程</Button>
        </>}
        {receiveUnknown && <p role="alert">接收结果尚未核实。原目标：{receivePending.command.parentDirectory} / {receivePending.command.projectName} · 原摘要 {receivePending.command.sha256}。{receivePending.target ? "请核验原目标工程及 ID，不要重复接收。" : "没有可信目标 ID，结果仍未知；不要重复接收。"}</p>}
        <details open={!!targetRoot}><summary>已接收工程的回执与缺件</summary>
          <label className="new-project-field">接收工程目录<input value={targetRoot} onChange={e => { setTargetRoot(e.target.value); resetTargetInspection(); }} /></label>
          <label className="new-project-field">接收工程 ID<input value={targetId} onChange={e => { setTargetId(e.target.value); resetTargetInspection(); }} /></label>
          <Button type="button" variant="secondary" disabled={!validTarget} onClick={() => void perform(() => inspectTarget())}>核验原接收回执</Button>
          {received && <>
            <p>接收 ID <code>{received.receipt.recipientProjectId}</code> · 原修订 {received.receipt.sourceRevision} · 权限未建立</p>
            <ProductionSourceEvidence progress={received.sourceProgress} />
            {received.managedDependencies && <>
              <ul>{received.managedDependencies.assets.map(row => <li key={row.assetId}>{row.name && <strong>{row.name} · </strong>}<code>{row.assetId}</code> · {row.byteCount} 字节 ·
                {row.state === 'verified' ? '已核验' : row.state === 'missing' ? '缺失（仅此依赖待补证）' : '缺失或有变化（不可覆盖）'}
                {row.state === 'missing' && <Button type="button" variant="secondary" onClick={() => { setRestoreAsset(row.assetId); setRestoreFile(''); setRestoreAuthorized(false); }}>选定补件</Button>}</li>)}</ul>
              {targetOffset > 0 && <Button type="button" variant="secondary" onClick={() => void perform(() => inspectTarget(Math.max(0, targetOffset - 64)))}>上一页</Button>}
              {received.managedDependencies.nextAssetOffset !== null && <Button type="button" variant="secondary" onClick={() => void perform(() => inspectTarget(received.managedDependencies!.nextAssetOffset!))}>下一页</Button>}
            </>}
            {restoreAsset && <><p>选定缺件 <code>{restoreAsset}</code>；请先关闭所有编辑会话。</p>
              <label className="new-project-field">获准补件文件路径<input value={restoreFile} onChange={e => { setRestoreFile(e.target.value); setRestoreAuthorized(false); }} /></label>
              <label><input type="checkbox" checked={restoreAuthorized} onChange={e => setRestoreAuthorized(e.target.checked)} />确认仅补此缺件，不覆盖任何已有文件。</label>
              <Button type="button" disabled={!restoreAuthorized || !restoreFile.trim()} onClick={() => void restore()}>核验并补齐</Button></>}
          </>}
        </details>
      </fieldset>}
      {notice && <p role="status">{notice}</p>}
      {sealUnsettled && <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>记录上方原作业号后关闭（结果未知，不重复封存）</Button>}
      <Button type="button" variant="secondary" disabled={busy || sealUnsettled} onClick={close}>关闭</Button>
    </div>
  </div>;
}
