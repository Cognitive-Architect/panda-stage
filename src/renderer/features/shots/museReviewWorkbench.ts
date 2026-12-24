import { z } from 'zod';
import { type DesktopMusePropRevisionCommand, DesktopMusePropRevisionCommandSchema,
  DesktopMuseCausalWorkbenchQuerySchema, DesktopMuseCausalBindingCommandSchema, type DesktopMuseCausalBindingCommand, DesktopMuseCausalCutCommandSchema, type DesktopMuseCausalCutCommand, type DesktopRehearsalWorkbenchCommand } from '../../../shared/desktop-automation-api';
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

function actual(snapshot: EditorProjectSnapshot, isCurrent: () => boolean) {
  if (!isCurrent() || editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化，请重新选择。');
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
  DesktopRehearsalWorkbenchCommand, isCurrent: () => boolean, mutation = false) {
  const { bridge, session } = await scope(snapshot, isCurrent);
  actual(snapshot, isCurrent);
  const command = commandFor(session);
  let result: Awaited<ReturnType<typeof bridge.rehearsal>>;
  try { result = await bridge.rehearsal(command); }
  catch (error) {
    if (mutation) throw new UncertainMuseWrite();
    throw error;
  }
  if (!mutation) actual(snapshot, isCurrent);
  if (!result.ok) {
    if (mutation && result.outcomeUnknown) throw new UncertainMuseWrite();
    throw Error(result.message);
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
  const data = await invoke(snapshot, session => DesktopMusePropRevisionCommandSchema.parse({
    name: 'script.prop-revision', session, expectedRevision: snapshot.revision, action,
  }), isCurrent, action.kind !== 'plan');
  if (action.kind === 'apply') {
    const parsed = MusePropRevisionReceiptSchema.safeParse(data.receipt);
    if (data.status !== 'applied' || data.mediaFilesChecked !== true || !parsed.success ||
        parsed.data.projectId !== snapshot.project.id || parsed.data.beforeDigest !== action.expectedDigest ||
        stableReceiptJson(parsed.data.request) !== stableReceiptJson(action.request)) throw new UncertainMuseWrite();
  } else if (action.kind === 'withdraw' && data.status !== 'withdrawn') throw new UncertainMuseWrite();
  return data;
}

export async function planBindingFromWorkbench(snapshot: EditorProjectSnapshot, request: MuseCausalBindingRequest, isCurrent: () => boolean) {
  const data = await invokeBinding(snapshot, { kind: 'plan', request }, isCurrent);
  const parsed = MuseCausalBindingReceiptSchema.safeParse(data.receipt);
  if (!parsed.success || data.status !== 'preview-only' || data.changed !== false || data.revision !== snapshot.revision ||
      stableReceiptJson(parsed.data.request) !== stableReceiptJson(request)) throw Error('原著绑定预览回执不一致。');
  return parsed.data;
}

export async function invokeBinding(snapshot: EditorProjectSnapshot, action: DesktopMuseCausalBindingCommand['action'], isCurrent: () => boolean) {
  const data = await invoke(snapshot, session => DesktopMuseCausalBindingCommandSchema.parse({
    name: 'script.causal-binding', session, expectedRevision: snapshot.revision, action,
  }), isCurrent, action.kind !== 'plan');
  if (action.kind === 'confirm') {
    const parsed = MuseCausalBindingReceiptSchema.safeParse(data.receipt);
    if (data.status !== 'confirmed' || !parsed.success || parsed.data.proof !== action.expectedProof ||
        stableReceiptJson(parsed.data.request) !== stableReceiptJson(action.request)) throw new UncertainMuseWrite();
  } else if (action.kind === 'withdraw' && data.status !== 'withdrawn') throw new UncertainMuseWrite();
  return data;
}


export async function invokeCausalCut(snapshot:EditorProjectSnapshot,action:DesktopMuseCausalCutCommand['action'],isCurrent:()=>boolean) {
  const data=await invoke(snapshot,session=>DesktopMuseCausalCutCommandSchema.parse({
    name:'script.causal-cut',session,expectedRevision:snapshot.revision,action,
  }),isCurrent,action.kind!=='plan');
  if(action.kind==='apply'){
    const parsed=MuseCausalCutReceiptSchema.safeParse(data.receipt);
    if(data.status!=='applied'||data.mediaFilesChecked!==true||!parsed.success||
        parsed.data.projectId!==snapshot.project.id||parsed.data.beforeDigest!==action.expectedDigest||
        stableReceiptJson(parsed.data.request)!==stableReceiptJson(action.request)) throw new UncertainMuseWrite();
  } else if(action.kind==='withdraw'&&data.status!=='withdrawn') throw new UncertainMuseWrite();
  return data;
}
