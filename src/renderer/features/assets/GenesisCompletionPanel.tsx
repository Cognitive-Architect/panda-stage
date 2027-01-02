import { affectedAssetPathIds } from '../../../shared/asset-path-identity';
import type { AssetFolderRelinkResponse } from '../../../shared/genesis-completion-api';
import { CreativeActionBindingDetails } from '../timeline/CreativeActionBindingDetails';
import { summarizeCreativeActionBinding } from '../../../domain/services/CreativeIntentService';
import { useActionWorkbench } from '../actions/actionWorkbench';
import { shotStore } from '../../stores/shotStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import './genesis-completion.css';
import { inspectGenesisCompletionSources, inspectGenesisFiles, planAvailableGenesisCompletion } from './inspectGenesisFiles';
import { useContext, useRef, useState, useSyncExternalStore } from 'react';
import { applyGenesisCompletion, completionLegacyFaces, completionSourceAssetIds, listGenesisCompletion, type CompletionChoice, type CompletionHealth, type CompletionRow } from '../../../domain/services/GenesisCompletionService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';

const names = { placeholder: '主动占位', pending: '待绑定', missing: '文件问题', 'pending-recheck': '待复查', completed: '正式素材', parked: '原定义保留 · 当前未使用' };
type Batch = ReturnType<typeof planAvailableGenesisCompletion>;

export function GenesisCompletionPanel() {
  const actions = useContext(GenesisScriptContext);
  const workbench = useActionWorkbench();
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<CompletionRow['state'] | 'all'>('all');
  const [checked, setChecked] = useState<{ base: EditorProjectSnapshot; health: CompletionHealth }>();
  const [faceChoices, setFaceChoices] = useState<Record<string, Record<string, string>>>({});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [acceptActionChanges, setAcceptActionChanges] = useState(false);
  const [preview, setPreview] = useState<{ base: EditorProjectSnapshot; instance: number; batch: Batch; issues: string[] }>();
  const [relink, setRelink] = useState<{ base: EditorProjectSnapshot; plan: Extract<AssetFolderRelinkResponse, { ok: true }>; choices: Record<string, string> }>();
  const [status, setStatus] = useState('');
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  if (!actions || !snapshot) return null;
  const current = snapshot;
  const health = checked?.base === snapshot ? checked.health : undefined;
  const currentRelink = relink?.base === snapshot ? relink : undefined;
  const pendingRecheckIds = Object.entries(health ?? {}).flatMap(([id, state]) => state === 'pending-recheck' ? [id] : []);
  const rows = expanded ? listGenesisCompletion(snapshot.project, health, filter === 'completed') : [];
  const visible = rows.filter(row => filter === 'all' ? row.state !== 'parked' : row.state === filter);
  const resolved = preview?.base === snapshot ? preview : undefined;
  const actionBindings = resolved?.batch.included.flatMap(item => item.actionBinding ? [item.actionBinding] : []) ?? [];
  const requiresActionAcceptance = actionBindings.some(binding => summarizeCreativeActionBinding(binding).requiresAcceptance);

  const exclusive = async (operation: (instance: number) => Promise<void>) => {
    const instance = editorProjectStore.getProjectInstanceId();
    if (busyRef.current || instance === null) return;
    busyRef.current = true; setBusy(true); setStatus('');
    try { await operation(instance); }
    catch (error) { setStatus(error instanceof Error ? error.message : '操作失败，工程未修改。'); }
    finally { busyRef.current = false; setBusy(false); }
  };
  function choose(row: CompletionRow, value: string) {
    setPreview(undefined);
    setChoices(currentChoices => ({ ...currentChoices, [row.key]: value }));
    setFaceChoices(previous => ({ ...previous, [row.key]: {} }));
  }
  function exactMatch() {
    setPreview(undefined);
    let ambiguous = 0;
    const next = { ...choices };
    for (const row of visible) {
      if (next[row.key]) continue;
      const normalize = (text: string) => text.trim().normalize('NFKC').toLowerCase();
      const exact = row.options.filter(option => normalize(option.label) === normalize(row.name));
      if (exact.length === 1) next[row.key] = JSON.stringify(exact[0]!.choice);
      else if (exact.length > 1) ambiguous += 1;
    }
    setChoices(next);
    setStatus(ambiguous ? `${ambiguous} 项有多个同名来源，请手动选择。` : '已匹配唯一同名项；未匹配的保持原样。');
  }
  async function prepare(instance: number) {
    const selected = rows.flatMap(row => {
      const found = row.options.find(option => JSON.stringify(option.choice) === choices[row.key]);
      if (!found) return [];
      const choice: CompletionChoice = found.choice.kind === 'character' && found.choice.assetId
        ? { ...found.choice, legacyFaceChoices: faceChoices[row.key] ?? {} } : found.choice;
      return [{ row, choice }];
    });
    if (!selected.length) throw new Error('请选择需要完善的项目和来源。');
    const { available, unavailable } = await inspectGenesisCompletionSources(current, instance, selected.map(item => item.choice));
    const batch = planAvailableGenesisCompletion(current.project, available);
    setAcceptActionChanges(false);
    setPreview({ base: current, instance, batch, issues: [
      ...unavailable.map(index => `${selected[index]?.row.name}：来源文件不可用`),
      ...batch.skipped.map(item => `${selected[item.index]?.row.name}：${item.message}`),
      ...batch.retained.map(item => `${selected[item.index]?.row.name}：${item.message}`),
    ] });
  }
  async function recheckAffected(instance: number, ids: readonly string[], previous: CompletionHealth) {
    const result = await inspectGenesisFiles(current, instance, ids);
    if (editorProjectStore.getSnapshot() !== current || editorProjectStore.getProjectInstanceId() !== instance) return;
    const next = { ...previous, ...result.health };
    for (const id of result.ready) delete next[id];
    setChecked({ base: current, health: next });
  }
  async function apply(instance: number) {
    if (!resolved || !resolved.batch.included.length || editorProjectStore.getSnapshot() !== resolved.base || instance !== resolved.instance) return;
    const ids = [...new Set(resolved.batch.included.flatMap(item => completionSourceAssetIds(current.project, item.choice)))];
    const { ready } = await inspectGenesisFiles(current, instance, ids);
    if (ids.some(id => !ready.has(id))) throw new Error('候选文件已变化，请重新检查。');
    if (editorProjectStore.getSnapshot() !== resolved.base || editorProjectStore.getProjectInstanceId() !== instance) {
      throw new Error('工程已变化，请重新检查。');
    }
    editorProjectStore.updateProject(applyGenesisCompletion(current.project, resolved.batch, acceptActionChanges), '批量完善创作素材');
    setChoices({}); setPreview(undefined); setStatus('');
  }

  const restoreMatches = async (instance: number, source: NonNullable<typeof relink>, previous: CompletionHealth) => {
    const choices = Object.entries(source.choices).flatMap(([assetId, candidateId]) => candidateId ? [{ assetId, candidateId }] : []);
    const result = await actions.applyFolderRelink!({ projectRoot: current.projectRoot, projectId: current.project.id,
      revision: current.revision, openInstanceId: instance, token: source.plan.token, choices });
    if (!result.ok) throw Error(result.message);
    const restored = result.rows.filter(row => row.status === 'restored').length;
    const unresolved = result.rows.filter(row => row.status === 'unavailable').map(row => source.plan.rows.find(item => item.assetId === row.assetId)?.name ?? '未确认的素材');
    if (editorProjectStore.getSnapshot() !== current || editorProjectStore.getProjectInstanceId() !== instance) return;
    setRelink(undefined); setPreview(undefined);
    // Preserve the latest health observation, including an explicit
    // file check performed after the directory plan was opened. Never
    // reapply that older plan's missing rows.
    const merged: CompletionHealth = { ...previous };
    const affected = affectedAssetPathIds(current.project.assets, result.rows.map(row => row.assetId));
    // Restore succeeded according to Main. Do not continue describing
    // those exact physical paths as missing when health recheck fails.
    const restoredIds = affectedAssetPathIds(current.project.assets, result.rows
      .filter(row => row.status === 'restored' || row.status === 'already-available').map(row => row.assetId));
    for (const id of restoredIds) merged[id] = 'pending-recheck';
    setChecked({ base: current, health: merged });
    let rechecked = true;
    try { await recheckAffected(instance, affected, merged); }
    catch { rechecked = false; }
    if (editorProjectStore.getSnapshot() !== current || editorProjectStore.getProjectInstanceId() !== instance) return;
    const notice = source.plan.rows.some(item => item.actorSource) ? `接回 ${restored} 项原件，未改变作品画面。` :
      `恢复 ${restored} 项原文件，未改变素材引用。`;
    setStatus(`${notice}${unresolved.length ? `未恢复：${unresolved.join('、')}，可重新检查。` : ''}${rechecked ? '' : '本次文件复查未完成，可重新检查。'}`);
  };
  const chooseDirectory = (automatic: boolean) => exclusive(async instance => {
    setRelink(undefined);
    const plan = await actions.planFolderRelink!({ projectRoot: current.projectRoot, projectId: current.project.id,
      revision: current.revision, openInstanceId: instance });
    if (!plan.ok) throw Error(plan.message);
    if (editorProjectStore.getSnapshot() !== current || editorProjectStore.getProjectInstanceId() !== instance) return;
    // A directory plan is evidence of missing files only when it was
    // collected. Record it now; a later explicit check may supersede it.
    const observed: CompletionHealth = { ...health };
    for (const row of plan.rows) if (!row.actorSource) observed[row.assetId] = 'missing';
    setChecked({ base: current, health: observed });
    const pending = { base: current, plan, choices: Object.fromEntries(plan.rows.flatMap(row =>
      row.status === 'matched' ? [[row.assetId, row.candidates[0]!.id]] : [])) };
    if (automatic && !plan.scanLimited && plan.rows.length > 0 && plan.rows.length <= 4096 &&
        plan.rows.every(row => row.status === 'matched' && !row.sameNameConflicts)) {
      await restoreMatches(instance, pending, observed);
    } else setRelink(pending);
  });

  return <section aria-label="完善素材">
    <Button variant="secondary" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setPreview(undefined); setRelink(undefined); }}>完善素材</Button>
    {expanded && <>
      <label>状态 <select value={filter} disabled={busy} onChange={event => setFilter(event.target.value as typeof filter)}>
        <option value="all">需要完善</option>
        {Object.entries(names).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <Button variant="secondary" disabled={busy} onClick={() => void exclusive(async instance => {
        const result = await inspectGenesisFiles(current, instance, current.project.assets.map(asset => asset.id));
        setChecked({ base: current, health: result.health });
        setStatus(Object.keys(result.health).length ? '' : '未发现不可用文件。');
      })}>检查文件</Button>
      {pendingRecheckIds.length > 0 && <Button variant="secondary" disabled={busy} onClick={() => void exclusive(async instance => {
        await recheckAffected(instance, pendingRecheckIds, { ...health });
        setStatus('已复查本次恢复素材。');
      })}>重试复查已恢复素材</Button>}
      {actions.planFolderRelink && actions.applyFolderRelink && <>
        <Button variant="secondary" disabled={busy} onClick={() => void chooseDirectory(false)}>从目录重连缺失素材</Button>
        <Button variant="secondary" disabled={busy} onClick={() => void chooseDirectory(true)}>选目录自动接回同版原件</Button>
        {currentRelink && <section aria-label="重连预览">
          {currentRelink.plan.scanLimited && <p role="status">目录检查未覆盖所有文件（范围上限或文件不可读），未匹配项可以分目录再检查。</p>}
          {!currentRelink.plan.rows.length && <p>没有需要从目录恢复的已保存素材。</p>}
          {!!currentRelink.plan.rows.length && <ul className="genesis-completion-items">{currentRelink.plan.rows.map(row => <li key={row.assetId}>
            {row.actorSource && <span>演员原件 · </span>}
            <strong>{row.name}</strong> <small>{row.status === 'matched' ? (row.candidates.length > 1 ? '多个内容一致的原文件副本，已默认匹配' : '原文件已匹配') : row.status === 'ambiguous' ? '多个原文件副本' : row.status === 'conflict' ? '同名文件内容不符' : row.status === 'unverified' ? '原始指纹或共用路径待核实' : '未找到原文件'}</small>
            {row.sameNameConflicts > 0 && <p>有 {row.sameNameConflicts} 个同名不同内容的文件，未采用。</p>}
            {row.actorSource && row.sameNameConflicts > 0 && <p>请在百宝阁预览同名元件，再确认更新本作品映射。</p>}
            {row.candidates.length > 0 && <select aria-label={`${row.name}的原文件`} disabled={busy} value={currentRelink.choices[row.assetId] ?? ''}
              onChange={event => setRelink(previous => previous && { ...previous, choices: { ...previous.choices, [row.assetId]: event.target.value } })}>
              <option value="">保留缺失</option>
              {row.candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
            </select>}
          </li>)}</ul>}
          <Button variant="secondary" disabled={busy} onClick={() => setRelink(undefined)}>取消重连</Button>
          <Button disabled={busy || !Object.values(currentRelink.choices).some(Boolean)} onClick={() => void exclusive(instance => restoreMatches(instance, currentRelink, { ...health }))}>确认重连所选素材</Button>
        </section>}
      </>}
      {!visible.length && <p>此状态没有项目。</p>}
      {visible.length > 0 && <ul className="genesis-completion-items">
        {visible.map(row => {
          const picked = row.options.find(option => JSON.stringify(option.choice) === choices[row.key]);
          const faces = picked ? completionLegacyFaces(current.project, picked.choice) : [];
          const characterId = row.key.startsWith('role:') ? row.key.slice(5)
            : row.key.startsWith('face:') ? row.key.split(':')[1] : undefined;
          const targetShot = characterId ? current.project.shots.find(shot => shot.layers.some(layer =>
            layer.source.kind === 'character' && layer.source.characterId === characterId && !layer.locked)) : undefined;
          const targetLayer = targetShot?.layers.find(layer => layer.source.kind === 'character' &&
            layer.source.characterId === characterId && !layer.locked);
          return <li key={row.key}><strong>{row.name}</strong> <small>{row.context} · {row.actionBinding ? '动作完成记录' : names[row.state]}</small>
          {row.actionBinding && <CreativeActionBindingDetails binding={row.actionBinding} historical />}
          {row.options.length > 0 && <select aria-label={`${row.name}的来源`} disabled={busy} value={choices[row.key] ?? ''}
            onChange={event => choose(row, event.target.value)}>
            <option value="">保留原样</option>
            {row.options.map(option => <option key={JSON.stringify(option.choice)} value={JSON.stringify(option.choice)}>{option.label}</option>)}
          </select>}
          {faces.map(face => <label key={face.sourceAssetId}>{face.labels.join(' / ')}
            <select disabled={busy} value={faceChoices[row.key]?.[face.sourceAssetId] ?? ''}
              onChange={event => {
                const selection = event.target.value;
                setPreview(undefined);
                setFaceChoices(previous => {
                  const values = { ...previous[row.key] };
                  if (selection) values[face.sourceAssetId] = selection;
                  else delete values[face.sourceAssetId];
                  return { ...previous, [row.key]: values };
                });
              }}>
              <option value="">选择如何处理旧外观</option>
              <option value="default">临时用新默认外观</option>
              {current.project.assets.flatMap(asset => asset.kind === 'image' && asset.sha256 && !health?.[asset.id]
                ? [<option key={asset.id} value={asset.id}>{asset.name}</option>] : [])}
            </select>
          </label>)}
          {characterId && targetShot && targetLayer && workbench?.openCharacterAppearance &&
            <Button variant="secondary" disabled={busy} onClick={() => {
              shotStore.select(targetShot.id);
              workbench.openCharacterAppearance?.({ shotId: targetShot.id, layerId: targetLayer.id, characterId });
            }}>打开角色外观</Button>}
          {row.dialogue && <Button variant="secondary" disabled={busy} onClick={() => {
            shotStore.select(row.dialogue!.shotId);
            dialogueSelectionStore.select(row.dialogue!.dialogueId);
          }}>定位对白</Button>}
          {row.state === 'missing' && row.key.startsWith('file:') && actions.restoreAsset &&
            <Button variant="secondary" disabled={busy} onClick={() => void exclusive(async instance => {
              const result = await actions.restoreAsset!({ project: current.project, projectRoot: current.projectRoot,
                baseRevision: current.revision, openInstanceId: instance, assetId: row.key.slice(5), operationId: crypto.randomUUID() });
              if (!result.ok) throw new Error(result.message);
              setChecked(undefined); setPreview(undefined); setStatus('已恢复原素材，引用未改动。');
            })}>选择原文件</Button>}
        </li>; })}
      </ul>}
      <Button variant="secondary" disabled={busy || !visible.length} onClick={exactMatch}>匹配同名来源</Button>
      <Button variant="secondary" disabled={busy || !rows.some(row => Boolean(choices[row.key]))}
        onClick={() => void exclusive(prepare)}>检查并预演所选</Button>
      {resolved && <>
        <p>可确认 {resolved.batch.included.length} 项，保留 {resolved.issues.length} 项。</p>
        {!!resolved.issues.length && <ul>{resolved.issues.map((message, index) => <li key={index}>{message}</li>)}</ul>}
        {actionBindings.map(binding => <div key={binding.id}><strong>{binding.name}</strong>
          <CreativeActionBindingDetails binding={binding} />
        </div>)}
        {requiresActionAcceptance && <label>
          <input type="checkbox" disabled={busy} checked={acceptActionChanges} onChange={event => setAcceptActionChanges(event.target.checked)} />
          接受所列关键帧转换及未覆盖区间
        </label>}
        {resolved.batch.included.length > 0 && <>
          <Button variant="secondary" disabled={busy} onClick={() => {
            const choice = resolved.batch.included.find(item => 'shotId' in item.choice)?.choice;
            const shot = choice && 'shotId' in choice ? choice.shotId : current.project.shots[0]?.id;
            if (shot && !actions.preview(resolved.batch.project, shot)) setStatus('请先关闭正在打开的预演。');
          }}>播放候选</Button>
          <Button disabled={busy || requiresActionAcceptance && !acceptActionChanges} onClick={() => void exclusive(apply)}>确认合法项</Button>
        </>}
        <Button variant="secondary" disabled={busy} onClick={() => setPreview(undefined)}>取消</Button>
      </>}
      {status && <p role="status">{status}</p>}
    </>}
  </section>;
}
