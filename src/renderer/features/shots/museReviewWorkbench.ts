import { z } from 'zod';
import { type DesktopMusePropRevisionCommand, DesktopMusePropRevisionCommandSchema,
  DesktopMuseCausalWorkbenchQuerySchema, DesktopMuseCausalBindingCommandSchema, type DesktopMuseCausalBindingCommand, DesktopMuseCausalCutCommandSchema, type DesktopMuseCausalCutCommand, type DesktopRehearsalWorkbenchCommand, DesktopAutomationResultSchema } from '../../../shared/desktop-automation-api';
import { type MuseCausalReview, type MusePropRevisionRequest, MusePropRevisionReceiptSchema, MuseCausalBindingReceiptSchema, type MuseCausalBindingRequest, MuseCausalCutReceiptSchema } from '../../../domain/models/museAdaptation';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import { previewMuseCausalReview } from '../../../domain/scene/museAdaptation';
import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';

const scopeSchema = z.object({
  session: z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }),
  revision: z.number().int().nonnegative(), project: z.object({ root: z.string().min(1) }),
});
const causalEvidenceSchema = z.object({
  sourceId: z.uuid(), sourceVersion: z.string(), operation: z.string(), applied: z.literal(false),
  rows: z.array(z.object({ status: z.enum(['located', 'unknown']),
    pictureAsset: z.object({ assetId: z.uuid(), sha256: z.hash('sha256'), mediaEvidence: z.literal('actual-file-digest') }).optional() })),
});

export class UncertainMuseWrite extends Error {
  constructor() { super('原著操作的结果尚未确认。请核对工程中的原操作记录，不要重复提交。'); }
}

/** A save acknowledgement may replace only the metadata wrapper. Keep the
 * original semantic snapshot guard; the caller separately pins the open instance. */
export function sameMuseSnapshot(snapshot: EditorProjectSnapshot, current: EditorProjectSnapshot | null) {
  return !!current && current.projectRoot === snapshot.projectRoot && current.project === snapshot.project &&
    current.revision === snapshot.revision;
}

type MuseCommand = DesktopMusePropRevisionCommand | DesktopMuseCausalBindingCommand | DesktopMuseCausalCutCommand;
type PendingMuseWrite = { command: MuseCommand; sourceId: string; operationId: string; key: string; unknown: boolean;
  workId: string; sourceVersion: string };
// Only in-flight/uncertain UI requests live here, not Project receipts. The
// project store remains the native authority. Scope is one actual open instance,
// independent of which workbench is mounted or which source version is displayed.
const pendingWrites = new Map<string, PendingMuseWrite>();
const pendingListeners = new Set<() => void>();
let pendingInstance = editorProjectStore.getProjectInstanceId();
editorProjectStore.subscribe(() => {
  const instance = editorProjectStore.getProjectInstanceId();
  if (instance !== pendingInstance) {
    pendingInstance = instance;
    pendingWrites.clear();
    pendingListeners.forEach(listener => listener());
  }
});
const pendingKey = (snapshot: EditorProjectSnapshot, sourceId: string, instance: number | null) =>
  JSON.stringify([instance, snapshot.projectRoot, snapshot.project.id, sourceId]);
export const getPendingMuseWrite = (snapshot: EditorProjectSnapshot, sourceId: string) =>
  pendingWrites.get(pendingKey(snapshot, sourceId, editorProjectStore.getProjectInstanceId()));
export function subscribePendingMuseWrites(listener: () => void) {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}
function beginMuseWrite(snapshot: EditorProjectSnapshot, command: MuseCommand): PendingMuseWrite {
  const action = command.action;
  const sourceId = action.kind === 'withdraw' ? action.sourceId : action.request.sourceId;
  const operationId = action.kind === 'withdraw' ? action.operationId : action.request.operationId;
  const key = pendingKey(snapshot, sourceId, command.session.instanceId);
  if (pendingWrites.has(key)) throw new UncertainMuseWrite();
  const source = snapshot.project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source?.adaptation) throw Error('无法核实原著来源。');
  if (action.kind === 'withdraw') {
    const receipts = command.name === 'script.prop-revision' ? source.propRevisions
      : command.name === 'script.causal-binding' ? source.causalBindings : source.causalCuts;
    if (!receipts?.some(receipt => receipt.request.operationId === operationId)) throw Error('无法核实原操作记录。');
  }
  const pending = { command, sourceId, operationId, key, unknown: false, workId: source.adaptation.workId,
    sourceVersion: source.adaptation.version };
  pendingWrites.set(key, pending);
  pendingListeners.forEach(listener => listener());
  return pending;
}
function settleMuseWrite(pending: PendingMuseWrite, unknown: boolean) {
  if (pendingWrites.get(pending.key) !== pending) return;
  if (unknown) pendingWrites.set(pending.key, { ...pending, unknown: true });
  else pendingWrites.delete(pending.key);
  pendingListeners.forEach(listener => listener());
}

/** Query the exact original operation against the current authenticated native
 * editor state. A missing apply receipt is not evidence of non-admission.
 * For withdrawal, the original receipt's confirmed absence at a newer revision
 * proves the selected effect is no longer active (not who made that change). */
export async function reconcileMuseWrite(snapshot: EditorProjectSnapshot, sourceId: string, isCurrent: () => boolean) {
  const pending = getPendingMuseWrite(snapshot, sourceId);
  if (!pending?.unknown) return false;
  const { session } = await scope(snapshot, isCurrent);
  if (stableReceiptJson(session) !== stableReceiptJson(pending.command.session) ||
      getPendingMuseWrite(snapshot, sourceId) !== pending) return false;
  const source = snapshot.project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source?.adaptation || source.adaptation.workId !== pending.workId) return false;
  const { command } = pending;
  let confirmed = false;
  if (command.action.kind === 'withdraw') {
    const receipts = command.name === 'script.prop-revision' ? source.propRevisions
      : command.name === 'script.causal-binding' ? source.causalBindings : source.causalCuts;
    confirmed = source.adaptation.version === pending.sourceVersion && snapshot.revision > command.expectedRevision &&
      !receipts?.some(row => row.request.operationId === pending.operationId);
  } else if (command.name === 'script.prop-revision' && command.action.kind === 'apply') {
    const receipt = source.propRevisions?.find(row => row.request.operationId === pending.operationId);
    confirmed = !!receipt && receipt.projectId === snapshot.project.id && receipt.beforeDigest === command.action.expectedDigest &&
      stableReceiptJson(receipt.request) === stableReceiptJson(command.action.request);
  } else if (command.name === 'script.causal-binding' && command.action.kind === 'confirm') {
    const receipt = source.causalBindings?.find(row => row.request.operationId === pending.operationId);
    confirmed = !!receipt && receipt.proof === command.action.expectedProof &&
      stableReceiptJson(receipt.request) === stableReceiptJson(command.action.request);
  } else if (command.name === 'script.causal-cut' && command.action.kind === 'apply') {
    const receipt = source.causalCuts?.find(row => row.request.operationId === pending.operationId);
    confirmed = !!receipt && receipt.projectId === snapshot.project.id && receipt.beforeDigest === command.action.expectedDigest &&
      stableReceiptJson(receipt.request) === stableReceiptJson(command.action.request);
  }
  if (confirmed) settleMuseWrite(pending, false);
  return confirmed;
}

function actual(snapshot: EditorProjectSnapshot, isCurrent: () => boolean) {
  if (!isCurrent() || !sameMuseSnapshot(snapshot, editorProjectStore.getSnapshot())) throw Error('工程已变化，请重新选择。');
}

async function scope(snapshot: EditorProjectSnapshot, isCurrent: () => boolean) {
  actual(snapshot, isCurrent);
  const instance = editorProjectStore.getProjectInstanceId();
  const bridge = window.pandaStage?.desktopAutomation;
  if (!bridge || instance === null) throw Error('无法核实正式工程窗口。');
  const result = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
  actual(snapshot, isCurrent);
  if (!result.ok) throw Error(result.message);
  const parsed = scopeSchema.safeParse(result.data);
  if (!parsed.success || parsed.data.session.projectId !== snapshot.project.id ||
      parsed.data.session.instanceId !== instance || editorProjectStore.getProjectInstanceId() !== instance ||
      parsed.data.project.root !== snapshot.projectRoot || parsed.data.revision !== snapshot.revision)
    throw Error('正式工程窗口已变化，请重新选择。');
  return { bridge, session: parsed.data.session };
}

async function invoke(snapshot: EditorProjectSnapshot, commandFor: (session: z.infer<typeof scopeSchema>['session']) =>
  DesktopRehearsalWorkbenchCommand, isCurrent: () => boolean, verifyWrite?: (data: Record<string, unknown>) => void) {
  const { bridge, session } = await scope(snapshot, isCurrent);
  actual(snapshot, isCurrent);
  const command = commandFor(session);
  const pending = verifyWrite && (command.name === 'script.prop-revision' || command.name === 'script.causal-binding' || command.name === 'script.causal-cut')
    ? beginMuseWrite(snapshot, command) : undefined;
  let result: Awaited<ReturnType<typeof bridge.rehearsal>>;
  try {
    result = DesktopAutomationResultSchema.parse(await bridge.rehearsal(command));
  } catch (error) {
    if (pending) { settleMuseWrite(pending, true); throw new UncertainMuseWrite(); }
    throw error;
  }
  if (!pending) actual(snapshot, isCurrent);
  if (!result.ok) {
    if (pending) {
      settleMuseWrite(pending, !!result.outcomeUnknown);
      if (result.outcomeUnknown) throw new UncertainMuseWrite();
    }
    throw Error(result.message);
  }
  if (pending) {
    try { verifyWrite!(result.data); }
    catch (error) { settleMuseWrite(pending, true); throw error; }
    settleMuseWrite(pending, false);
  }
  return result.data;
}

/** The same authenticated query as Agent, including Main's actual-file digest
 * checks. Rebuild the report from the exact native snapshot and returned byte
 * evidence instead of trusting unchecked reply objects as a UI model. */
export async function queryCausalEvidence(snapshot: EditorProjectSnapshot, source: GenesisScriptSource, request: MuseCausalReview, isCurrent: () => boolean) {
  const data = await invoke(snapshot, session => DesktopMuseCausalWorkbenchQuerySchema.parse({
    name: 'query', target: { kind: 'script-source', sourceId: source.id, causalReview: request },
    snapshot: { ...session, revision: snapshot.revision },
  }), isCurrent);
  const parsed = causalEvidenceSchema.safeParse(data.causalReview);
  if (!parsed.success || data.revision !== snapshot.revision || parsed.data.sourceId !== source.id ||
      parsed.data.sourceVersion !== request.sourceVersion || parsed.data.operation !== request.operation ||
      parsed.data.rows.length !== previewMuseCausalReview(snapshot.project, source, request).rows.length) throw Error('无法核实原著因果查询回执。');
  const hashes = new Map(parsed.data.rows.flatMap(row => row.status === 'located' && row.pictureAsset
    ? [[row.pictureAsset.assetId, row.pictureAsset.sha256] as const] : []));
  return previewMuseCausalReview(snapshot.project, source, request, false, hashes);
}

export async function planPropRevisionFromWorkbench(snapshot: EditorProjectSnapshot, request: MusePropRevisionRequest, isCurrent: () => boolean) {
  const data = await invokeProp(snapshot, { kind: 'plan', request }, isCurrent);
  const parsed = MusePropRevisionReceiptSchema.safeParse(data.receipt);
  if (!parsed.success || data.status !== 'preview-only' || data.changed !== false || data.revision !== snapshot.revision ||
      parsed.data.projectId !== snapshot.project.id || stableReceiptJson(parsed.data.request) !== stableReceiptJson(request))
    throw Error('道具差异预览回执不一致。');
  return parsed.data;
}

export async function invokeProp(snapshot: EditorProjectSnapshot, action: DesktopMusePropRevisionCommand['action'], isCurrent: () => boolean) {
  return invoke(snapshot, session => DesktopMusePropRevisionCommandSchema.parse({
    name: 'script.prop-revision', session, expectedRevision: snapshot.revision, action,
  }), isCurrent, action.kind === 'plan' ? undefined : data => {
    if (action.kind === 'apply') {
      const parsed = MusePropRevisionReceiptSchema.safeParse(data.receipt);
      if (data.status !== 'applied' || data.mediaFilesChecked !== true || !parsed.success ||
          parsed.data.projectId !== snapshot.project.id || parsed.data.beforeDigest !== action.expectedDigest ||
          stableReceiptJson(parsed.data.request) !== stableReceiptJson(action.request)) throw new UncertainMuseWrite();
    } else if (action.kind === 'withdraw' && data.status !== 'withdrawn') throw new UncertainMuseWrite();
  });
}

export async function planBindingFromWorkbench(snapshot: EditorProjectSnapshot, request: MuseCausalBindingRequest, isCurrent: () => boolean) {
  const data = await invokeBinding(snapshot, { kind: 'plan', request }, isCurrent);
  const parsed = MuseCausalBindingReceiptSchema.safeParse(data.receipt);
  if (!parsed.success || data.status !== 'preview-only' || data.changed !== false || data.revision !== snapshot.revision ||
      stableReceiptJson(parsed.data.request) !== stableReceiptJson(request)) throw Error('原著绑定预览回执不一致。');
  return parsed.data;
}

export async function invokeBinding(snapshot: EditorProjectSnapshot, action: DesktopMuseCausalBindingCommand['action'], isCurrent: () => boolean) {
  return invoke(snapshot, session => DesktopMuseCausalBindingCommandSchema.parse({
    name: 'script.causal-binding', session, expectedRevision: snapshot.revision, action,
  }), isCurrent, action.kind === 'plan' ? undefined : data => {
    if (action.kind === 'confirm') {
      const parsed = MuseCausalBindingReceiptSchema.safeParse(data.receipt);
      if (data.status !== 'confirmed' || !parsed.success || parsed.data.proof !== action.expectedProof ||
          stableReceiptJson(parsed.data.request) !== stableReceiptJson(action.request)) throw new UncertainMuseWrite();
    } else if (action.kind === 'withdraw' && data.status !== 'withdrawn') throw new UncertainMuseWrite();
  });
}


export async function invokeCausalCut(snapshot:EditorProjectSnapshot,action:DesktopMuseCausalCutCommand['action'],isCurrent:()=>boolean) {
  return invoke(snapshot,session=>DesktopMuseCausalCutCommandSchema.parse({
    name:'script.causal-cut',session,expectedRevision:snapshot.revision,action,
  }),isCurrent,action.kind==='plan'?undefined:data=>{
    if(typeof data.pictureAssetsChecked!=='number'||!Number.isSafeInteger(data.pictureAssetsChecked)||
        data.pictureAssetsChecked<0||data.mediaFilesChecked!==(data.pictureAssetsChecked>0)) throw new UncertainMuseWrite();
    if(action.kind==='apply'){
      const parsed=MuseCausalCutReceiptSchema.safeParse(data.receipt);
      if(data.status!=='applied'||!parsed.success||
          parsed.data.projectId!==snapshot.project.id||parsed.data.beforeDigest!==action.expectedDigest||
          stableReceiptJson(parsed.data.request)!==stableReceiptJson(action.request)) throw new UncertainMuseWrite();
    } else if(action.kind==='withdraw'&&data.status!=='withdrawn') throw new UncertainMuseWrite();
  });
}
