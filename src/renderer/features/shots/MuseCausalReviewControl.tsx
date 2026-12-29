import { planMuseCausalShorten } from '../../../domain/scene/museCausalCut';
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MuseCausalReviewSchema, MusePropRevisionReviewSchema, type MuseCausalReview, type MusePropRevisionReview, type MusePropRevisionRequest, type MuseCausalBindingReceipt } from '../../../domain/models/museAdaptation';
import { isNarratorDialogue } from '../../../domain/models/dialogue';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { previewMuseCausalReview, previewMusePropRevision } from '../../../domain/scene/museAdaptation';
import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import { editorialClock, editorialView, type EditorialSpan } from '../../../domain/selectors/editorialClock';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button } from '../../ui';
import { MuseSourceRevisionControl } from './MuseSourceRevisionControl';
import { MuseCausalTrace } from './MuseCausalTrace';
import { MuseMiddleChoices } from './MuseMiddleChoices';
import { MuseRoleChoices } from './MuseRoleChoices';
import { MusePropGroupControl } from './MusePropGroupControl';
import { GenesisScriptContext } from './GenesisScriptContext';
import { musePropLatest, musePropVersions, previewMusePropVersion } from '../../../domain/scene/musePropVersions';
import { planMusePropRevision } from '../../../domain/scene/musePropRevision';
import { invokeProp, invokeBinding, invokeCausalCut, planBindingFromWorkbench, planPropRevisionFromWorkbench, queryCausalEvidence, UncertainMuseWrite, sameMuseSnapshot, getPendingMuseWrite, subscribePendingMuseWrites, reconcileMuseWrite } from './museReviewWorkbench';

const CHANNEL = { picture: '画面', dialogue: '对白', narration: '旁白', subtitle: '字幕', sound: '声音' };
const ROLE = { motivation: '动机', prop: '道具', knowledge: '角色获知', payoff: '伏笔回收' };
type Channel = keyof typeof CHANNEL;
type Role = keyof typeof ROLE;
type Binding = MuseCausalReview['bindings'][number];
type PropSelection = { key: string; row: ReturnType<typeof previewMuseCausalReview>['rows'][number] };
const propIdentity = (row: Binding) => stableReceiptJson([row.clueKey, row.cueIndex, row.occurrenceId, row.shotId,
  row.takeId, row.targetId, row.role, row.reason, row.mustKeep]);
type Draft = { cue: string; occurrenceId: string; targetId: string; role: '' | Role; mustKeep: boolean; reason: string };
const blank = (): Draft => ({ cue: '', occurrenceId: '', targetId: '', role: '', mustKeep: true, reason: '' });

/** Reset only when the actual open instance or original source version
 * changes. Save metadata wrappers must not remount this workbench. */
export function MuseCausalReviewControl(props: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
}) {
  const { snapshot, source } = props;
  if (!source.adaptation?.clues.length || !snapshot.project.editorialSequences?.length) return null;
  const owner = JSON.stringify([editorProjectStore.getProjectInstanceId(), snapshot.projectRoot, snapshot.project.id,
    source.id, source.adaptation.workId, source.adaptation.version]);
  return <Review key={owner} {...props} />;
}

function draftContext(snapshot: EditorProjectSnapshot, source: GenesisScriptSource, sequenceId: string, draft: Draft) {
  const [clueIndex, cueIndex] = draft.cue.split(':').map(Number);
  const clue = source.adaptation?.clues[clueIndex!];
  const cue = clue?.cues[cueIndex!];
  const sequence = snapshot.project.editorialSequences?.find(row => row.id === sequenceId);
  const span = sequence && editorialClock(editorialView(snapshot.project, sequence.id)).spans
    .find(row => row.occurrence?.id === draft.occurrenceId);
  const registration = span && source.shots.find(row => row.shotId === span.shot.id);
  const occurrence = span && { occurrence: span.occurrence, takeId: span.occurrence?.takeId ??
    snapshot.project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? null };
  const target = !span || !cue ? undefined : cue.channel === 'picture'
    ? span.shot.layers.find(row => registration?.layerIds.includes(row.id) && row.id === draft.targetId)
    : cue.channel === 'dialogue' || cue.channel === 'narration' ? span.shot.dialogues.find(row =>
      isNarratorDialogue(row) === (cue.channel === 'narration') && row.id === draft.targetId &&
      source.adaptationBindings?.some(binding => binding.shotId === span.shot.id && binding.dialogueId === row.id))
    : cue.channel === 'subtitle' ? sequence?.subtitleCues?.find(row => row.id === draft.targetId)
    : span.shot.audioClips.find(row => row.id === draft.targetId);
  const assetId = target && 'source' in target && target.source.kind === 'asset' ? target.source.assetId
    : target && 'assetId' in target ? target.assetId : undefined;
  return { cue: cue && { clueKey: clue!.key, cue }, occurrence,
    target: target && { target, asset: snapshot.project.assets.find(row => row.id === assetId) } };
}

function recheckDraft(before: EditorProjectSnapshot, beforeSource: GenesisScriptSource,
  after: EditorProjectSnapshot, afterSource: GenesisScriptSource, sequenceId: string, row: Draft): Draft {
  const old = draftContext(before, beforeSource, sequenceId, row);
  const next = draftContext(after, afterSource, sequenceId, row);
  if (row.cue && (!next.cue || stableReceiptJson(old.cue) !== stableReceiptJson(next.cue)))
    return { ...row, cue: '', occurrenceId: '', targetId: '' };
  if (row.occurrenceId && (!next.occurrence || stableReceiptJson(old.occurrence) !== stableReceiptJson(next.occurrence)))
    return { ...row, occurrenceId: '', targetId: '' };
  if (row.targetId && (!next.target || stableReceiptJson(old.target) !== stableReceiptJson(next.target)))
    return { ...row, targetId: '' };
  return row;
}

/** Compare the chosen binding and actual native prop, not an entire
 * project/shot or the previous derived report. */
function propContext(snapshot: EditorProjectSnapshot, source: GenesisScriptSource, sequenceId: string, row: Binding) {
  const adaptation = source.adaptation;
  const clueIndex = adaptation?.clues.findIndex(clue => clue.key === row.clueKey) ?? -1;
  const clue = adaptation?.clues[clueIndex];
  if (!clue || !adaptation) return;
  const context = draftContext(snapshot, source, sequenceId, { ...blank(), cue: clueIndex + ':' + row.cueIndex,
    occurrenceId: row.occurrenceId, targetId: row.targetId });
  const layer = snapshot.project.shots.find(shot => shot.id === row.shotId)?.layers.find(item => item.id === row.targetId);
  const assetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
  const asset = snapshot.project.assets.find(item => item.id === assetId);
  if (!context.cue || !context.occurrence || context.occurrence.occurrence?.shotId !== row.shotId ||
      context.occurrence.takeId !== row.takeId || !context.target || asset?.kind !== 'image' || asset.usage !== 'prop') return;
  const claims = adaptation.claims.filter(item => clue.claimKeys.includes(item.key));
  const sourceKeys = new Set(claims.flatMap(item => item.sourceKeys));
  return { context, layer, asset, claimKeys: clue.claimKeys, claims,
    excerpts: adaptation.excerpts.filter(item => sourceKeys.has(item.key)),
    links: source.adaptationBindings?.filter(item => item.shotId === row.shotId && adaptation.links[item.index]?.clueKeys?.includes(row.clueKey))
      .map(item => ({ binding: item, link: adaptation.links[item.index] })),
    original: source.originalPictureAssets?.filter(item => item.shotId === row.shotId && item.layerId === row.targetId),
    binding: source.causalBindings?.filter(item => item.request.sequenceId === sequenceId &&
      propIdentity(item.request.binding) === propIdentity(row)),
    history: source.propRevisions?.filter(item => item.request.review.occurrenceId === row.occurrenceId &&
      item.request.review.targetId === row.targetId) };
}

function Review({ snapshot, source, disabled }: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
}) {
  const project = snapshot.project;
  const adaptation = source.adaptation!;
  const viewer = useContext(GenesisScriptContext);
  const [sequenceId, setSequenceId] = useState('');
  const [affected, setAffected] = useState<string[]>([]);
  const [operation, setOperation] = useState<MuseCausalReview['operation']>('delete-scene');
  const [drafts, setDrafts] = useState<Draft[]>([blank()]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const instance = editorProjectStore.getProjectInstanceId();
  const isCurrent = () => mounted.current && editorProjectStore.getProjectInstanceId() === instance &&
    sameMuseSnapshot(snapshot, editorProjectStore.getSnapshot());
  const pending = useSyncExternalStore(subscribePendingMuseWrites, () => getPendingMuseWrite(snapshot, source.id));
  const unknown = !!pending;
  const [notice, setNotice] = useState('');
  const [bindingPlan, setBindingPlan] = useState<MuseCausalBindingReceipt>();
  const [bindingWithdrawal, setBindingWithdrawal] = useState<string>();
  const [propPlan, setPropPlan] = useState<Awaited<ReturnType<typeof planPropRevisionFromWorkbench>>>();
  const [withdrawal, setWithdrawal] = useState<string>();
  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current || disabled) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice('');
    try { await operation(); }
    catch (failure) {
      if (mounted.current) {
        // The session owner, not this component, retains uncertain writes.
        if (!(failure instanceof UncertainMuseWrite)) setError(failure instanceof Error ? failure.message : '无法核实正式工程操作。');
      }
    } finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  };
  const [out, setOut] = useState('');
  const [migrationOccurrence,setMigrationOccurrence]=useState('');
  const [migrationTarget,setMigrationTarget]=useState('');
  const [migrationAt,setMigrationAt]=useState('');
  const [revision, setRevision] = useState<MusePropRevisionReview['compare']>();
  const [propSelection, setPropSelection] = useState<PropSelection>();
  const [replacement, setReplacement] = useState('');
  const [propPreview, setPropPreview] = useState<ReturnType<typeof previewMusePropRevision>>();
  const [cut, setCut] = useState<ReturnType<typeof planMuseCausalShorten>['receipt']>();
  const [preview, setPreview] = useState<{ request: MuseCausalReview; report: ReturnType<typeof previewMuseCausalReview> }>();
  const sequence = project.editorialSequences?.find(item => item.id === sequenceId);
  const spans = sequence ? editorialClock(editorialView(project, sequence.id)).spans : [];
  const cues = adaptation.clues.flatMap((clue, clueIndex) => clue.cues.map((cue, cueIndex) =>
    ({ key: clueIndex + ':' + cueIndex, clueIndex, clue, cueIndex, cue })));
  const spanFor = (id: string) => spans.find(span => span.occurrence?.id === id);
  const chosen = affected.length === 1 ? spanFor(affected[0]!) : undefined;
  const middle = chosen && chosen.index > 0 && chosen.index < spans.length - 1 ? chosen : undefined;
  const takeFor = (span: EditorialSpan) => span.occurrence?.takeId ??
    project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? null;
  const spanName = (span: EditorialSpan) => {
    const id = takeFor(span);
    const name = project.shotTakes?.find(row => row.shotId === span.shot.id)?.takes.find(row => row.id === id)?.name;
    return `第${span.index + 1}次出镜 · ${span.shot.name} · ${span.startMs}–${span.endMs}ms · ${name ?? '原演法'}`;
  };
  const occurrenceName = (id: string) => {
    const span = spanFor(id);
    return span ? spanName(span) : '原出镜';
  };
  const targets = (span: EditorialSpan | undefined, channel: Channel | undefined) => {
    if (!span || !channel) return [];
    const shot = source.shots.find(row => row.shotId === span.shot.id);
    const label = (name: string, index: number) => `${index + 1} · ${name}`;
    if (channel === 'picture') return span.shot.layers.filter(row => shot?.layerIds.includes(row.id))
      .map((row, index) => ({ id: row.id, label: label(row.name, index) }));
    if (channel === 'dialogue' || channel === 'narration') return span.shot.dialogues.filter(row =>
      isNarratorDialogue(row) === (channel === 'narration') &&
      source.adaptationBindings?.some(binding => binding.shotId === span.shot.id && binding.dialogueId === row.id))
      .map((row, index) => ({ id: row.id, label: label(`${row.text} · ${row.startMs}–${row.endMs}ms`, index) }));
    if (channel === 'subtitle') return (sequence?.subtitleCues ?? []).map((row, index) =>
      ({ id: row.id, label: label(`${row.text} · ${row.startMs}–${row.endMs}ms`, index) }));
    return span.shot.audioClips.map((row, index) => ({ id: row.id, label: label(`${row.name} · ${row.startMs}–${row.endMs}ms`, index) }));
  };
  const invalidatePlans = () => {
    setPreview(undefined); setCut(undefined); setPropPreview(undefined); setPropPlan(undefined); setBindingPlan(undefined); setBindingWithdrawal(undefined); setWithdrawal(undefined); setError('');
  };
  const clearPropDraft = () => { setPropSelection(undefined); setReplacement(''); setRevision(undefined); };
  const invalidate = () => { invalidatePlans(); clearPropDraft(); };
  const [context, setContext] = useState({ snapshot, source });
  if (!sameMuseSnapshot(context.snapshot, snapshot) || context.source !== source) {
    // Recheck only chosen native targets; unrelated edits preserve selections
    // and reasons. All confirmed plans still require the current revision.
    setContext({ snapshot, source });
    setDrafts(drafts.map(row => recheckDraft(context.snapshot, context.source, snapshot, source, sequenceId, row)));
    if (!sequence) { setSequenceId(''); setAffected([]); }
    else {
      const previousSequence = context.snapshot.project.editorialSequences?.find(row => row.id === sequenceId);
      setAffected(affected.filter(id => {
        const prior = previousSequence?.occurrences.find(row => row.id === id);
        const next = sequence.occurrences.find(row => row.id === id);
        return !!next && stableReceiptJson(prior) === stableReceiptJson(next);
      }));
    }
    if (migrationOccurrence) {
      const prior = context.snapshot.project.editorialSequences?.find(row => row.id === sequenceId);
      const oldSpan = prior && editorialClock(editorialView(context.snapshot.project, prior.id)).spans.find(row => row.occurrence?.id === migrationOccurrence);
      const nextSpan = spanFor(migrationOccurrence);
      if (!nextSpan || stableReceiptJson(oldSpan?.occurrence) !== stableReceiptJson(nextSpan.occurrence)) {
        setMigrationOccurrence(''); setMigrationTarget('');
      } else if (migrationTarget) {
        const oldTarget = oldSpan?.shot.layers.find(row => row.id === migrationTarget);
        const nextTarget = nextSpan.shot.layers.find(row => row.id === migrationTarget);
        if (!nextTarget || stableReceiptJson(oldTarget) !== stableReceiptJson(nextTarget)) setMigrationTarget('');
      }
    }
    if (propSelection) {
      const row = propSelection.row;
      const previousProp = propContext(context.snapshot, context.source, sequenceId, row);
      const nextProp = propContext(snapshot, source, sequenceId, row);
      if (!nextProp || !previousProp || stableReceiptJson(previousProp) !== stableReceiptJson(nextProp)) clearPropDraft();
      else {
        const previousAsset = context.snapshot.project.assets.find(item => item.id === replacement);
        const nextAsset = project.assets.find(item => item.id === replacement);
        if (replacement && (!nextAsset || stableReceiptJson(previousAsset) !== stableReceiptJson(nextAsset))) setReplacement('');
        // A changed referenced source excerpt invalidates the compared
        // version. The still-local transcription can be compared again.
        const referenced = revision && [...revision.removedKeys, ...revision.replacements.map(item => item.key)];
        if (referenced?.some(key => stableReceiptJson(context.source.adaptation?.excerpts.find(item => item.key === key)) !==
          stableReceiptJson(adaptation.excerpts.find(item => item.key === key)))) setRevision(undefined);
      }
    }
    invalidatePlans();
  }
  const updateDraft = (index: number, patch: Partial<Draft>) => {
    invalidate();
    setDrafts(drafts.map((row, i) => i === index ? { ...row, ...patch } : row));
  };
  const fail = (failure: unknown, fallback: string) => setError(failure instanceof Error ? failure.message : fallback);
  const actual = () => {
    if (!isCurrent()) throw Error('工程已变化，请重新选择。');
  };
  const adoptCut = (receipt: ReturnType<typeof planMuseCausalShorten>['receipt']) => void run(async () => {
    actual();
    if (getPendingMuseWrite(snapshot, source.id)) throw new UncertainMuseWrite();
    await invokeCausalCut(snapshot, { kind: 'apply', request: receipt.request, expectedDigest: receipt.beforeDigest }, isCurrent);
    invalidate();
  });
  const assemble = () => {
    actual();
    const bindings: Binding[] = drafts.flatMap(row => {
      // An untouched row is not a declared binding; partial rows must not
      // silently disappear from the explicit author's evidence request.
      if (!row.cue && !row.occurrenceId && !row.targetId && !row.role && !row.reason) return [];
      const selection = cues.find(item => item.key === row.cue);
      const span = spanFor(row.occurrenceId);
      if (!selection || !span || !row.role || !row.reason.trim() ||
          !targets(span, selection.cue.channel).some(target => target.id === row.targetId)) {
        throw Error('请补齐每条线索的出镜、对象、因果用途和理由，或移除此条选择。');
      }
      return [{ clueKey: selection.clue.key, cueIndex: selection.cueIndex, occurrenceId: row.occurrenceId,
        shotId: span.shot.id, takeId: takeFor(span), targetId: row.targetId, role: row.role, mustKeep: row.mustKeep, reason: row.reason }];
    });
    const parsed = MuseCausalReviewSchema.safeParse({ sourceVersion: adaptation.version, sequenceId,
      affectedOccurrenceIds: affected, operation, bindings });
    if (!parsed.success) throw Error('请选择受影响出镜并检查重复或无效的线索。');
    return parsed.data;
  };
  const propOptions = (preview ? preview.report.rows.map((row, index) => ({ row, key: String(index) }))
    : propSelection ? [propSelection] : []).flatMap(({ row, key }) => {
    // A later adopted edition no longer matches the original image bytes in
    // the ordinary causal report. Keep an explicitly selected target available
    // for the prop-specific retained-version reconstruction; its strict domain
    // preview decides whether the full original basis still proves the binding.
    if (row.role !== 'prop' || !affected.includes(row.occurrenceId)) return [];
    const shot = spanFor(row.occurrenceId)?.shot;
    const layer = shot?.layers.find(item => item.id === row.targetId);
    if (layer?.source.kind !== 'asset') return [];
    return [{ key, row, layer, assetId: layer.source.assetId }];
  });
  const selectedProp = propSelection && propOptions.find(item => propIdentity(item.row) === propIdentity(propSelection.row));
  const propAsset = selectedProp && project.assets.find(row => row.id === selectedProp.assetId);
  const priorVersion = selectedProp && (source.propRevisions ?? []).filter(receipt => !receipt.request.reviewOnly).filter(receipt =>
    receipt.members ? receipt.members.some(member => member.occurrenceId === selectedProp.row.occurrenceId &&
      member.targetId === selectedProp.row.targetId) :
      receipt.request.review.occurrenceId === selectedProp.row.occurrenceId && receipt.request.review.targetId === selectedProp.row.targetId)
    .at(-1)?.request.review.compare.version;
  const versions = sequenceId && source.propRevisions?.some(row => row.members)
    ? musePropVersions(project, source, sequenceId, revision) : [];
  const playVersion = (receipt: NonNullable<GenesisScriptSource['propRevisions']>[number], before: boolean, restore = false) => {
    try {
      const view = restore ? planMusePropRevision(project, receipt.request).project : previewMusePropVersion(project, source, receipt, before);
      const timeline = editorialView(view, receipt.request.review.causalReview.sequenceId);
      const first = editorialClock(timeline).spans.find(span => receipt.members?.some(item => item.occurrenceId === span.occurrence?.id));
      if (!first || !isCurrent() || !viewer?.preview(timeline, first.shot.id, 'project', { width: project.width,
        height: project.height, fit: 'contain', startTimeMs: first.startMs, readOnlySource: project })) throw Error('请关闭其他试播后再试。');
      setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '当前版本无法预演。'); }
  };
  const migrationBinding=affected.length===1&&source.causalBindings?.filter(row=>row.request.sequenceId===sequenceId&&
    row.request.binding.occurrenceId===affected[0]&&row.pictureAsset);
  const soleMigration=Array.isArray(migrationBinding)&&migrationBinding.length===1&&migrationBinding[0]?.request.binding.role==='prop'?migrationBinding[0]:undefined;
  const migrationSpan=spanFor(migrationOccurrence);
  const migrationTargets=migrationSpan?.shot.layers.filter(row=>row.source.kind==='asset'&&row.source.assetId===soleMigration?.pictureAsset?.assetId&&
    source.shots.find(entry=>entry.shotId===migrationSpan.shot.id)?.layerIds.includes(row.id))??[];
  return <details><summary>明确原著因果与出镜影响</summary>
    <fieldset disabled={disabled || busy}>
      <legend>选择需要复查的因果依据</legend>
      <p>当前原著版本：{adaptation.version}。请选择实际作品出镜和依据，不自动猜测因果。</p>
      <label>作品序列<select value={sequenceId} onChange={event => {
        invalidate(); setSequenceId(event.target.value); setAffected([]); setDrafts([blank()]);
      }}><option value="">选择作品序列</option>{project.editorialSequences?.map((row, index) =>
        <option key={row.id} value={row.id}>{index + 1} · {row.name}</option>)}</select></label>
      <label>改编意图<select value={operation} onChange={event => {
        invalidate(); setOperation(event.target.value === 'merge-role' ? 'merge-role' : 'delete-scene');
      }}><option value="delete-scene">删场或缩短</option><option value="merge-role">合并角色</option></select></label>
      {sequence && <><fieldset><legend>受影响的出镜</legend>{spans.map(span => <label key={span.occurrence!.id}>
        <input type="checkbox" checked={affected.includes(span.occurrence!.id)} onChange={event => {
          invalidate(); const id = span.occurrence!.id;
          setAffected(event.target.checked ? [...affected, id] : affected.filter(item => item !== id));
        }} />{spanName(span)}</label>)}</fieldset>
        {drafts.map((row, index) => {
          const selected = cues.find(item => item.key === row.cue);
          const span = spanFor(row.occurrenceId);
          return <fieldset key={index}><legend>线索依据 {index + 1}</legend>
            <label>原著线索<select value={row.cue} onChange={event => updateDraft(index, { cue: event.target.value, occurrenceId: '', targetId: '' })}>
              <option value="">选择原著提示</option>{cues.map(item => <option key={item.key} value={item.key}>
                {item.clueIndex + 1} · {item.clue.text} · {CHANNEL[item.cue.channel]} · {item.cue.atMs}ms · {item.cue.reference}（提示 {item.cueIndex + 1}）</option>)}
            </select></label>
            {selected && <><label>线索所在出镜<select value={row.occurrenceId} onChange={event =>
              updateDraft(index, { occurrenceId: event.target.value, targetId: '' })}>
              <option value="">选择实际出镜</option>{spans.map(item => <option key={item.occurrence!.id} value={item.occurrence!.id}>{spanName(item)}</option>)}
            </select></label>
            {span && <label>原生对象<select value={row.targetId} onChange={event => updateDraft(index, { targetId: event.target.value })}>
              <option value="">选择{CHANNEL[selected.cue.channel]}对象</option>{targets(span, selected.cue.channel).map(item =>
                <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>}</>}
            <label>因果用途<select value={row.role} onChange={event => updateDraft(index, { role: event.target.value as Role | '' })}>
              <option value="">明确因果用途</option>{(Object.keys(ROLE) as Role[]).map(role => <option key={role} value={role}>{ROLE[role]}</option>)}</select></label>
            <label><input type="checkbox" checked={row.mustKeep} onChange={event => updateDraft(index, { mustKeep: event.target.checked })} />必须保留此依据</label>
            <label>选择理由<input value={row.reason} maxLength={500} onChange={event => updateDraft(index, { reason: event.target.value })} /></label>
            <Button variant="secondary" onClick={() => { invalidate(); setDrafts(drafts.filter((_, i) => i !== index)); }}>移除此条选择</Button>
          </fieldset>;
        })}
        <Button variant="secondary" disabled={drafts.length >= 64} onClick={() => { invalidate(); setDrafts([...drafts, blank()]); }}>添加线索依据</Button>
        <Button variant="secondary" disabled={!affected.length} onClick={() => void run(async () => {
          const request = assemble();
          invalidatePlans();
          const report = await queryCausalEvidence(snapshot, source, request, isCurrent);
          actual();
          if (propSelection) {
            const index = report.rows.findIndex(row => propIdentity(row) === propIdentity(propSelection.row));
            if (index < 0) clearPropDraft();
            else setPropSelection({ key: String(index), row: report.rows[index]! });
          }
          setPreview({ request, report });
        })}>比较迁移、缩短、保留</Button>
      </>}
      {source.causalCuts?.map((receipt, index) => {
        const sequence = project.editorialSequences?.find(item => item.id === receipt.request.review.sequenceId);
        const occurrence = receipt.removedOccurrence ?? sequence?.occurrences.find(row => row.id === receipt.request.review.affectedOccurrenceIds[0]);
        const shot = project.shots.find(row => row.id === occurrence?.shotId);
        return <div key={receipt.request.operationId}>
          {receipt.request.merge && <details><summary>并角 · {receipt.request.merge.explanation}</summary>
            {receipt.request.merge.scenes.map(scene => <p key={scene.occurrenceId}>{occurrenceName(scene.occurrenceId)} ·
              {scene.motivation} · {scene.relationship} · {scene.dialogueIds.length} 句
              {scene.knowledge.map((item,i) => <span key={i}> · {item.atMs}ms · {item.opportunity}</span>)}</p>)}
          </details>}
          {receipt.middle && <details><summary>中场处理 · {shot?.name}</summary>
            <p>{receipt.request.middle?.reason} · {receipt.request.middle?.emotion}</p>
            {receipt.request.middle?.decisions.map(decision => <p key={decision.bindingOperationId}>
              {receipt.middle?.priorBindings.find(row => row.request.operationId === decision.bindingOperationId)?.request.binding.reason}
              {' · '}{decision.kind === 'omit' ? '删除提示' :
                '迁至 ' + project.shots.find(row => row.id === decision.target.shotId)?.name + ' ' + decision.atMs + 'ms'}</p>)}
          </details>}
          <Button variant="secondary" disabled={unknown} onClick={() => void run(async () => {
          if (getPendingMuseWrite(snapshot, source.id)) throw new UncertainMuseWrite();
          actual();
          await invokeCausalCut(snapshot,{kind:'withdraw',sourceId:source.id,operationId:receipt.request.operationId,confirm:true},isCurrent);
          invalidate();
        })}>撤回{receipt.request.merge ? '并角' : receipt.request.removeOccurrence ? '删场' : '缩短'} · {sequence?.name ?? '原序列'} · {shot?.name ?? '原镜头'} · 记录 {index + 1}{!receipt.merge && '（原源尾 ' + receipt.priorOutMs + 'ms）'}</Button></div>;
      })}
      {!!source.causalBindings?.length && <fieldset><legend>已确认的原著因果绑定</legend>
        {source.causalBindings.map((receipt, index) => {
          const binding = receipt.request.binding;
          const recordedSequence = project.editorialSequences?.find(item => item.id === receipt.request.sequenceId);
          const span = recordedSequence && editorialClock(editorialView(project, recordedSequence.id)).spans.find(item => item.occurrence?.id === binding.occurrenceId);
          const target = span && (span.shot.layers.find(item => item.id === binding.targetId)?.name ??
            span.shot.dialogues.find(item => item.id === binding.targetId)?.text ??
            span.shot.audioClips.find(item => item.id === binding.targetId)?.name ??
            recordedSequence?.subtitleCues?.find(item => item.id === binding.targetId)?.text);
          return <div key={receipt.request.operationId}>
            <p>记录 {index + 1} · {recordedSequence?.name ?? '原作品'} · {span ? spanName(span) : '原出镜待核验'} ·
              {adaptation.clues.find(item => item.key === binding.clueKey)?.text ?? '原著提示待核验'} ·
              {CHANNEL[receipt.channel]} · {target ?? '原对象待核验'} · {ROLE[binding.role]} · {binding.mustKeep ? '必须保留' : '待导演判断'} · {binding.reason}</p>
            {bindingWithdrawal === receipt.request.operationId ? <>
              <p>只撤回此条作者绑定记录，不改动原生对象或原著内容。</p>
              <Button disabled={unknown} onClick={() => void run(async () => {
                setBindingWithdrawal(undefined);
                await invokeBinding(snapshot, { kind: 'withdraw', sourceId: source.id, operationId: receipt.request.operationId, confirm: true }, isCurrent);
                if (mounted.current) { invalidate(); setNotice('原著因果绑定已撤回。'); }
              })}>确认撤回原著绑定</Button>
              <Button variant="secondary" onClick={() => setBindingWithdrawal(undefined)}>取消撤回原著绑定</Button>
            </> : <Button variant="secondary" disabled={unknown} onClick={() => { setBindingPlan(undefined); setBindingWithdrawal(receipt.request.operationId); }}>
              撤回原著绑定 · 记录 {index + 1}</Button>}
          </div>;
        })}
      </fieldset>}
      {!!versions.length && <details><summary>逐镜核对道具</summary>{versions.map(row => <p key={row.operationId}>
        {row.name} · {row.assetId && project.assets.find(asset => asset.id === row.assetId)?.name} · {row.version} · {row.status}
        <br />{row.reason} · {row.sourceKeys.map(key => adaptation.excerpts.find(item => item.key === key)?.at.chapter ?? key).join('、')}
      </p>)}</details>}
      {!!source.propRevisions?.length && <fieldset><legend>已采纳的道具修订</legend>
        {source.propRevisions.map((receipt, index) => {
          const review = receipt.request.review;
          const shot = project.shots.find(row => row.id === receipt.shotId);
          const layer = shot?.layers.find(row => row.id === review.targetId);
          const name = project.assets.find(item => item.id === review.replacementAssetId)?.name;
          const priorName = project.assets.find(item => item.id === review.sourceAssetId)?.name;
          const latest = musePropLatest(source, receipt);
          const mode = receipt.request.reviewOnly;
          return <div key={receipt.request.operationId}>
            <p>记录 {index + 1} · {shot?.name ?? '原镜头'} · {layer?.name ?? '原道具'} · {mode === 'retain' ? '保留 ' + priorName :
              (mode === 'candidate' ? '定稿候选 ' : '') + (name ?? '替换素材')} · 版本 {mode === 'retain' ? review.baseVersion ?? adaptation.version : review.compare.version}</p>
            {receipt.members && <details><summary>{receipt.members.length} 镜 · {review.baseVersion ?? adaptation.version} 到 {review.compare.version}</summary>
              {mode !== 'retain' && <>
                <Button variant="secondary" disabled={!viewer} onClick={() => playVersion(receipt, true)}>连看 {review.baseVersion ?? adaptation.version}</Button>
                <Button variant="secondary" disabled={!viewer} onClick={() => playVersion(receipt, false)}>连看 {review.compare.version}</Button>
              </>}
              {receipt.members.map((member, i) => {
                const item = receipt.request.group![i]!;
                return <p key={item.bindingOperationId}>{project.shots.find(row => row.id === member.shotId)?.name} ·
                  {item.reason} · {member.priorBinding.atMs}ms{item.grip && ' · ' + item.grip.material}
                  {item.grip?.motion && ' · ' + ({ unfold: '展开', fold: '折叠', roll: '按新半径滚动' })[item.grip.motion.action]}</p>;
              })}
            </details>}
            {withdrawal === receipt.request.operationId ? <>
              {mode ? <p>只撤回{mode === 'retain' ? '保留理由' : '候选记录'}，镜头保持原样。</p> :
                <p>待核验：{receipt.members ? '整组 ' + receipt.members.length + ' 镜连同握点和动作，将道具' : '仅将此道具'}由 {name ?? '替换素材'} 还原为 {priorName ?? '原素材'}（原依据版本 {review.baseVersion ?? adaptation.version}）。正式工程尚未写入。</p>}
              <Button disabled={unknown} onClick={() => void run(async () => {
                setWithdrawal(undefined); setPropPlan(undefined);
                await invokeProp(snapshot, { kind: 'withdraw', sourceId: source.id, operationId: receipt.request.operationId, confirm: true }, isCurrent);
                if (mounted.current) setNotice('道具修订已核验撤回。');
              })}>核验并确认撤回道具修订</Button>
              <Button variant="secondary" onClick={() => setWithdrawal(undefined)}>取消撤回道具修订</Button>
            </> : <Button variant="secondary" disabled={unknown || !latest} onClick={() => setWithdrawal(receipt.request.operationId)}>预览撤回道具修订 · 记录 {index + 1}</Button>}
            {!latest && <p>需先撤回后续版本记录。</p>}
          </div>;
        })}
      </fieldset>}
      {!!source.withdrawnPropRevisions?.length && <details><summary>已撤回的道具修订</summary>
        {source.withdrawnPropRevisions.map(row => <div key={row.request.operationId}>
          <p>{row.members?.map(item => project.shots.find(shot => shot.id === item.shotId)?.name).join('、')} · {row.request.group?.[0]?.reason}</p>
          {!row.request.reviewOnly && <Button disabled={!viewer} variant="secondary" onClick={() => playVersion(row, false, true)}>预演恢复</Button>}
          <Button disabled={unknown} onClick={() => void run(async () => {
            actual();
            await invokeProp(snapshot, { kind: 'apply', request: row.request, expectedDigest: row.beforeDigest, confirm: true }, isCurrent);
            invalidate();
          })}>恢复{row.request.reviewOnly === 'retain' ? '保留理由' : row.request.reviewOnly ? '候选' : '整组道具'} · {row.request.review.compare.version}</Button>
        </div>)}
      </details>}
      {preview && <>
        <MuseCausalTrace project={project} sequenceId={sequenceId} adaptation={adaptation}
          trace={preview.report.trace} current={isCurrent} fail={setError} />
        <p>未定位 {preview.report.unresolved.length} 条线索提示；迁移、缩短需另行指定目标与确认，保留原版。</p>
        {preview.report.protectedOccurrences.map(row => <div key={row.occurrenceId}>
          {occurrenceName(row.occurrenceId)} · {row.finalized ? '保留定稿' : '未记录定稿'} · {row.baselineState === 'keep-manual' ? '保留手修' :
            row.baselineState === 'unchanged' ? '原基线一致' : '基线缺证'} · {row.otherSourceBinding ? '另有来源关联，须复查' : ''}
          <ul>{row.actions.map(action => <li key={action.bindingIndex}>{action.sourceKeys.map(key =>
            adaptation.excerpts.find(item => item.key === key)?.text ?? '原著依据不可查').join(' / ')} · {action.protection === 'keep-intentional' ?
            '保留已有改编决定' : '复查已有依据'}{action.protectedOutcome ? ' · 必须保留原结果' : ''}</li>)}</ul>
        </div>)}
        <ul>{preview.report.rows.map((row, index) => <li key={index}>{adaptation.clues.find(clue => clue.key === row.clueKey)?.text} ·
          {CHANNEL[row.channel]} · {ROLE[row.role]} · {row.mustKeep ? '必须保留' : '待导演判断'} · {occurrenceName(row.occurrenceId)} ·
          {targets(spanFor(row.occurrenceId), row.channel).find(item => item.id === row.targetId)?.label ?? '原对象缺失'}
          {'reasonUnknown' in row ? ' · ' + row.reasonUnknown : ' · ' + row.locator!.projectTimeMs + 'ms'}
          {'pictureAsset' in row && row.pictureAsset?.mediaEvidence === 'actual-file-digest' && ' · 实际素材内容已核验'}
          {row.confirmationId ? ' · 已确认原著绑定' : row.status === 'located' && <Button variant="secondary" disabled={unknown} onClick={() => void run(async () => {
            setBindingPlan(undefined); setBindingWithdrawal(undefined); setCut(undefined);
            const binding: Binding = { clueKey: row.clueKey, cueIndex: row.cueIndex, occurrenceId: row.occurrenceId,
              shotId: row.shotId, takeId: row.takeId, targetId: row.targetId, role: row.role, reason: row.reason, mustKeep: row.mustKeep };
            setBindingPlan(await planBindingFromWorkbench(snapshot, { sourceId: source.id, sourceVersion: adaptation.version,
              sequenceId: preview.request.sequenceId, operationId: crypto.randomUUID(), binding }, isCurrent));
          })}>预览确认此条原著绑定</Button>}
          {'locator' in row && row.locator?.canOpenShot && <Button variant="secondary" onClick={() => {
            if (!isCurrent()) return;
            const location = row.locator!;
            const shot = project.shots.find(item => item.id === location.shotId);
            if (shot) { scenePreviewStore.clear(); shotStore.select(shot.id); timelineUiStore.seek(location.shotTimeMs, shot.durationMs); }
          }}>回到镜头原时刻</Button>}
        </li>)}</ul>
        {bindingPlan && <><p>待确认：{adaptation.clues.find(item => item.key === bindingPlan.request.binding.clueKey)?.text} ·
          {occurrenceName(bindingPlan.request.binding.occurrenceId)} · {CHANNEL[bindingPlan.channel]} ·
          {targets(spanFor(bindingPlan.request.binding.occurrenceId), bindingPlan.channel).find(item => item.id === bindingPlan.request.binding.targetId)?.label ?? '原对象待核验'} · {ROLE[bindingPlan.request.binding.role]} ·
          {bindingPlan.request.binding.mustKeep ? '必须保留' : '待导演判断'} · {bindingPlan.request.binding.reason}。尚未写入工程。</p>
          <Button disabled={unknown} onClick={() => void run(async () => {
            const receipt = bindingPlan; setBindingPlan(undefined);
            await invokeBinding(snapshot, { kind: 'confirm', request: receipt.request, expectedProof: receipt.proof, confirm: true }, isCurrent);
            if (mounted.current) { invalidate(); setNotice('原著因果绑定已正式确认。'); }
          })}>核验并确认原著绑定</Button>
          <Button variant="secondary" onClick={() => setBindingPlan(undefined)}>取消原著绑定预览</Button>
        </>}
        {operation === 'merge-role' && <MuseRoleChoices project={project} source={source} current={isCurrent}
          request={preview.request} unknown={unknown} adopt={adoptCut} />}
        {operation === 'delete-scene' && middle && <MuseMiddleChoices project={project} source={source} current={isCurrent}
          request={preview.request} span={middle} unknown={unknown} adopt={adoptCut} />}
        {operation === 'delete-scene' && !middle && <>
          <label>普通末次出镜缩短至源时刻（毫秒）<input type="number" min={0} value={out} onChange={event => {
            setOut(event.target.value); setCut(undefined); setError('');
          }} /></label>
          <Button variant="secondary" disabled={!/^\d+$/u.test(out) || !!preview.report.unresolved.length} onClick={() => {
            try {
              actual();
              setCut(planMuseCausalShorten(project, { sourceId: source.id, review: preview.request,
                operationId: crypto.randomUUID(), sourceOutMs: Number(out) }).receipt); setError('');
            } catch (failure) { setCut(undefined); fail(failure, '保留原版。'); }
          }}>预览安全缩短</Button>
          <Button variant="secondary" disabled={!!preview.report.unresolved.length} onClick={() => {
            try {
              actual();
              setCut(planMuseCausalShorten(project, { sourceId: source.id, review: preview.request,
                operationId: crypto.randomUUID(), removeOccurrence: true }).receipt); setError('');
            } catch (failure) { setCut(undefined); fail(failure, '保留原版。'); }
          }}>预览删除重复末场</Button>
          {soleMigration && <details><summary>明确迁移独有末场的原著画面依据</summary>
            <label>保留的目标出镜<select value={migrationOccurrence} onChange={event=>{setMigrationOccurrence(event.target.value);setMigrationTarget('');setCut(undefined);}}>
              <option value="">请选择</option>{spans.filter(span=>span.occurrence&&span.occurrence.id!==affected[0]&&
                span.startMs<soleMigration.atMs).map(span=><option key={span.occurrence!.id} value={span.occurrence!.id}>{spanName(span)}</option>)}
            </select></label>
            <label>同一原著素材的目标对象<select value={migrationTarget} onChange={event=>{setMigrationTarget(event.target.value);setCut(undefined);}}>
              <option value="">请选择</option>{migrationTargets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
            </select></label>
            <label>新提示作品时刻（毫秒）<input type="number" min={0} value={migrationAt} onChange={event=>{setMigrationAt(event.target.value);setCut(undefined);}}/></label>
            <Button variant="secondary" disabled={!migrationSpan||!migrationTargets.some(row=>row.id===migrationTarget)||!/^\d+$/u.test(migrationAt)} onClick={()=>{
              try {actual();if(!migrationSpan)throw Error('未选目标。');
                setCut(planMuseCausalShorten(project,{sourceId:source.id,review:preview.request,operationId:crypto.randomUUID(),removeOccurrence:true,
                  migration:{bindingOperationId:soleMigration.request.operationId,
                    target:{...soleMigration.request.binding,occurrenceId:migrationOccurrence,shotId:migrationSpan.shot.id,
                      takeId:takeFor(migrationSpan),targetId:migrationTarget},atMs:Number(migrationAt)}}).receipt);
                setError('');
              } catch(failure){setCut(undefined);fail(failure,'保留原版。');}
            }}>预览迁移并删除末场</Button>
          </details>}
          {cut && <><p>{cut.request.migration ? '移除独有末场出镜并迁移明确的原著画面依据，原镜头及原著记录保留' :
            cut.request.removeOccurrence ? '仅移除重复末场出镜，原镜头及前一副本保留' :
            '末次出镜源尾 ' + cut.priorOutMs + 'ms → ' + cut.request.sourceOutMs + 'ms'}，{cut.request.migration?'仅明确迁移的定位变化':'已核定位不变'}；待导演审片。</p>
            <Button disabled={unknown} onClick={() => void run(async () => {
              if(getPendingMuseWrite(snapshot, source.id)) throw new UncertainMuseWrite();
              setCut(undefined);
              const report = await queryCausalEvidence(snapshot, source, cut.request.review, isCurrent);
              actual();
              if (report.unresolved.length) throw Error('原著依据已变化，请重新比较。');
              if(getPendingMuseWrite(snapshot, source.id)) throw new UncertainMuseWrite();
              await invokeCausalCut(snapshot,{kind:'apply',request:cut.request,expectedDigest:cut.beforeDigest},isCurrent);
              invalidate();
            })}>采纳{cut.request.migration?'迁移并删除末场':cut.request.removeOccurrence ? '删除重复末场' : '安全缩短'}</Button>
            <Button variant="secondary" onClick={() => setCut(undefined)}>取消本次剪辑预览</Button>
          </>}
        </>}
        <Button variant="secondary" onClick={invalidate}>取消因果比较</Button>
      </>}
      {(preview || propSelection) && <details><summary>原著修订与道具候选</summary>
          {!preview && <p>道具修订选择已保留，请先重新比较因果依据。</p>}
          {!propOptions.length ? <p>请在因果依据中明确选择受影响出镜的道具，并先比较因果。</p> : <>
            <label>原道具出镜<select value={selectedProp?.key ?? ''} onChange={event => {
              const option = propOptions.find(item => item.key === event.target.value);
              setPropSelection(option && { key: option.key, row: option.row });
              setReplacement(''); setRevision(undefined); setPropPreview(undefined); setPropPlan(undefined); setError('');
            }}><option value="">选择已关联道具</option>{propOptions.map(item => <option key={item.key} value={item.key}>
              {occurrenceName(item.row.occurrenceId)} · {item.layer.name}{item.row.status !== 'located' && ' · 原依据待核验'}</option>)}</select></label>
            {selectedProp && <><p>当前道具素材：{propAsset?.name ?? '素材缺失'} · 依据版本 {priorVersion ?? adaptation.version}</p>
              <label>替换道具素材<select value={replacement} onChange={event => { setReplacement(event.target.value); setPropPreview(undefined); setPropPlan(undefined); setError(''); }}>
                <option value="">选择替换素材</option>{project.assets.filter((row): row is Extract<typeof row, { kind: 'image' }> => row.kind === 'image' && row.usage === 'prop' && row.id !== selectedProp.assetId)
                  .map((row, i) => <option key={row.id} value={row.id}>{i + 1} · {row.name} · {row.width}×{row.height}</option>)}
              </select></label>
              <MuseSourceRevisionControl multiple key={propIdentity(selectedProp.row)} snapshot={snapshot} source={source} disabled={disabled} value={revision}
                onChange={value => { setRevision(value); setPropPreview(undefined); setPropPlan(undefined); setError(''); }} />
              {selectedProp.row.confirmationId ? preview && revision && replacement && <MusePropGroupControl
                key={stableReceiptJson([selectedProp.row.confirmationId, revision, replacement])}
                project={project} source={source} review={preview.request} baseVersion={priorVersion} current={isCurrent}
                compare={revision} anchorId={selectedProp.row.confirmationId} replacementAssetId={replacement} unknown={unknown}
                adopt={receipt => void run(async () => {
                  actual();
                  if (getPendingMuseWrite(snapshot, source.id)) throw new UncertainMuseWrite();
                  await invokeProp(snapshot, { kind: 'apply', request: receipt.request, expectedDigest: receipt.beforeDigest, confirm: true }, isCurrent);
                  invalidate();
                })} /> : <Button variant="secondary" disabled={!preview || !replacement || !revision} onClick={() => void run(async () => {
                actual(); if (!preview) throw Error('请重新比较因果依据。');
                setPropPreview(undefined); setPropPlan(undefined);
                const parsed = MusePropRevisionReviewSchema.safeParse({ causalReview: preview.request, compare: revision,
                  ...(priorVersion && { baseVersion: priorVersion }), occurrenceId: selectedProp.row.occurrenceId, targetId: selectedProp.row.targetId,
                  sourceAssetId: selectedProp.assetId, replacementAssetId: replacement });
                if (!parsed.success) throw Error('请选择原著版本与确切道具素材。');
                const proposal = previewMusePropRevision(project, source, parsed.data);
                setPropPreview(proposal);
                if (proposal.status === 'native-candidate-unverified' && !unknown) {
                  const request: MusePropRevisionRequest = { sourceId: source.id, operationId: crypto.randomUUID(), review: parsed.data };
                  setPropPlan(await planPropRevisionFromWorkbench(snapshot, request, isCurrent));
                }
              })}>比较道具修订</Button>}
            </>}
            {propPreview && <><p>{propPreview.status === 'native-candidate-unverified' ? '原生可比候选，素材未核验' : '保留原版'} ·
              {propPreview.impactedClues.map(key => adaptation.clues.find(row => row.key === key)?.text ?? '原著依据不可查').join(' / ')} ·
              同名未绑定 {propPreview.unboundSameName.length} · {propPreview.reasons.join(' / ')} · {propPreview.note}</p>
              <p>比较不会写入工程。只有明确采纳后，正式业务才会核验实际素材并执行更换。</p></>}
            {propPlan && <><p>已生成正式差异预览；采纳或撤回均核验实际素材，只影响所选道具实例。</p>
              <Button disabled={unknown} onClick={() => void run(async () => {
                const receipt = propPlan;
                setPropPlan(undefined);
                await invokeProp(snapshot, { kind: 'apply', request: receipt.request, expectedDigest: receipt.beforeDigest, confirm: true }, isCurrent);
                if (mounted.current) { invalidate(); setNotice('道具修订已核验采纳。'); }
              })}>核验并采纳道具修订</Button>
              <Button variant="secondary" onClick={() => { setPropPlan(undefined); setPropPreview(undefined); }}>取消道具修订预览</Button>
            </>}
          </>}
        </details>}
      {busy && <p role="status">正在核对正式工程…</p>}
      {notice && <p role="status">{notice}</p>}
      {pending && <><p role="alert">道具操作结果未确认或原著绑定、剪法结果未确认，请核对原操作，不要重复提交。</p>
        <Button variant="secondary" disabled={!pending.unknown} onClick={() => void run(async () => {
          const confirmed = await reconcileMuseWrite(snapshot, source.id, isCurrent);
          if (confirmed) { invalidate(); setNotice('已核对原操作在当前工程中的记录。'); }
          else setNotice('尚无可确认的原操作记录，请稍后再核对。');
        })}>核对原操作结果</Button></>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
