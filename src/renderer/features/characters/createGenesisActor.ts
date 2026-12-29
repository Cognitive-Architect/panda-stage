import type { GenesisVisualCommitRequest, GenesisVisualCommitResponse } from '../../../shared/genesis-visual-api';
import type { ExternalAppearanceApplyResponse } from '../../../shared/character-appearance-api';
import type { GenesisActorInput } from '../../../domain/services/GenesisActorService';
import type { GenesisActorRequest, GenesisActorResponse } from '../../../shared/genesis-actor-api';
import type { GenesisScriptCommitRequest, GenesisScriptCommitResponse } from '../../../shared/genesis-script-api';
import {
  editorProjectStore, type EditorProjectOperationLease, type EditorProjectSnapshot, type EditorProjectStore,
} from '../../stores/EditorProjectStore';

type Invoke = (request: GenesisActorRequest) => Promise<GenesisActorResponse>;
type Reply = GenesisActorResponse | GenesisScriptCommitResponse | ExternalAppearanceApplyResponse | GenesisVisualCommitResponse;
type Capture = Pick<GenesisActorRequest, 'projectRoot' | 'project' | 'baseRevision' | 'openInstanceId'>;
type DurableEdit = Capture & { operationId: string; checkOnly?: boolean };
type Sync = (snapshot: EditorProjectSnapshot) => Promise<unknown>;

interface PendingCreate {
  request: Capture;
  operationId: string;
  lease: EditorProjectOperationLease;
  invoke: (checkOnly: boolean) => Promise<Reply>;
  verify: (reply: Extract<Reply, { ok: true }>) => boolean;
  present: (reply: Extract<Reply, { ok: true }>) => boolean;
  accepted?: (reply: Extract<Reply, { ok: true }>) => void;
  settled?: (reply: Reply) => void;
  label: string;
  createdMessage: string;
}

type Feedback =
  | { kind: 'idle' }
  | { kind: 'working'; message: string; openInstanceId: number }
  | { kind: 'unknown' | 'failed' | 'created'; message: string; openInstanceId: number };

/** The editor session owns the formal Genesis lease until Main settles it.
 * Actor library and script workbench consume the same receipt path. */
export class GenesisActorCreationController {
  private pending: PendingCreate | null = null;
  private feedback: Feedback = { kind: 'idle' };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: EditorProjectStore = editorProjectStore,
    private readonly replyTimeoutMs = 15_000,
  ) {}

  readonly getSnapshot = () => this.feedback;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  dismiss(): void {
    if (!this.pending) this.publish({ kind: 'idle' });
  }

  async start(actor: GenesisActorInput, sync: Sync, invoke: Invoke, present: (characterId: string) => boolean): Promise<void> {
    if (this.pending) return;
    const snapshot = this.store.getSnapshot();
    const openInstanceId = this.store.getProjectInstanceId();
    if (!snapshot || openInstanceId === null) throw new Error('请先打开项目。');
    const request: GenesisActorRequest = {
      projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
      openInstanceId, operationId: crypto.randomUUID(), actor,
    };
    await this.startOperation({
      request, operationId: request.operationId, label: '创建内置角色',
      createdMessage: `已创建“${actor.name}”，可在角色库中查看。`,
      invoke: checkOnly => invoke({ ...request, ...(checkOnly ? { checkOnly } : {}) }),
      verify: reply => 'characterId' in reply && reply.characterId === request.operationId &&
        reply.project.characters.some(c => c.id === reply.characterId),
      present: reply => 'characterId' in reply && present(reply.characterId),
    }, snapshot, sync, '正在保存替身…');
  }

  async startScript(request: GenesisScriptCommitRequest, sync: Sync,
    invoke: (request: GenesisScriptCommitRequest) => Promise<GenesisScriptCommitResponse>,
    label: string, present: (shotId: string, project: Capture['project']) => boolean,
    accepted?: (result: Extract<GenesisScriptCommitResponse, { ok: true }>) => void,
    settled?: (result: GenesisScriptCommitResponse) => void,
  ): Promise<GenesisScriptCommitResponse> {
    if (this.pending) return { ok: false, message: '另一次操作尚未结算。' };
    const snapshot = this.store.getSnapshot();
    if (!snapshot || snapshot.project !== request.project || snapshot.revision !== request.baseRevision ||
      snapshot.projectRoot !== request.projectRoot || this.store.getProjectInstanceId() !== request.openInstanceId) {
      return { ok: false, message: '工程已变化，请重新解析。' };
    }
    const reply = await this.startOperation({
      request, operationId: request.token, label, createdMessage: request.updateSourceId ? '剧本更新已保存。' : '已生成作品，可在镜头列表查看。',
      invoke: checkOnly => invoke({ ...request, ...(checkOnly ? { checkOnly } : {}) }),
      verify: result => 'firstShotId' in result && (request.updateSourceId
        ? result.updateSourceId === request.updateSourceId : result.createdShotIds.includes(result.firstShotId)) &&
        result.createdShotIds.every(id => result.project.shots.some(shot => shot.id === id)),
      present: result => 'firstShotId' in result && result.project.shots.some(shot => shot.id === result.firstShotId) && present(result.firstShotId, result.project),
      accepted: result => { if ('firstShotId' in result) accepted?.(result); },
      settled: result => { if (!result.ok || 'firstShotId' in result) settled?.(result); },
    }, snapshot, sync, '正在生成作品…');
    if (!reply.ok || 'firstShotId' in reply) return reply;
    return { ok: false, uncertain: true, message: '无法确认作品是否已保存，请查询同一操作。' };
  }

  async startVisual(
    request: GenesisVisualCommitRequest, sync: Sync,
    invoke: (request: GenesisVisualCommitRequest) => Promise<GenesisVisualCommitResponse>,
  ): Promise<GenesisVisualCommitResponse> {
    if (this.pending) return { ok: false, message: '另一次操作尚未结算。' };
    const snapshot = this.store.getSnapshot();
    if (!snapshot || snapshot.project !== request.project || snapshot.revision !== request.baseRevision ||
      snapshot.projectRoot !== request.projectRoot || this.store.getProjectInstanceId() !== request.openInstanceId) {
      return { ok: false, message: '工程已变化，请重新预演。' };
    }
    const reply = await this.startOperation({ request, operationId: request.token, label: '完善视觉图层',
      createdMessage: '视觉图层已保存。',
      invoke: checkOnly => invoke({ ...request, ...(checkOnly ? { checkOnly } : {}) }),
      verify: result => 'visualLayerId' in result &&
        result.project.shots.some(shot => shot.id === result.shotId &&
          shot.layers.some(layer => layer.id === result.visualLayerId) === !result.removed),
      present: () => true,
    }, snapshot, sync, '正在保存视觉图层…');
    return !reply.ok || 'visualLayerId' in reply ? reply
      : { ok: false, uncertain: true, message: '无法确认是否保存，请查询同一操作。' };
  }

  async startAppearance<T extends DurableEdit>(
    request: T, sync: Sync, invoke: (request: T) => Promise<ExternalAppearanceApplyResponse>, label = '跨项目换源',
    createdMessage = '换源结果已保存。',
  ): Promise<ExternalAppearanceApplyResponse> {
    if (this.pending) return { ok: false, message: '另一次操作尚未结算。' };
    const snapshot = this.store.getSnapshot();
    if (!snapshot || snapshot.project !== request.project || snapshot.revision !== request.baseRevision ||
      snapshot.projectRoot !== request.projectRoot || this.store.getProjectInstanceId() !== request.openInstanceId) {
      return { ok: false, message: '工程已变化，请重新预演换源。' };
    }
    const reply = await this.startOperation({ request, operationId: request.operationId, label,
      createdMessage, invoke: checkOnly => invoke({ ...request, ...(checkOnly ? { checkOnly } : {}) }),
      verify: reply => !("characterId" in reply) && !("firstShotId" in reply) && !("visualLayerId" in reply), present: () => true,
    }, snapshot, sync, '正在保存换源…');
    return !reply.ok || !('visualLayerId' in reply) ? reply
      : { ok: false, uncertain: true, message: '无法确认换源是否保存，请查询同一操作。' };
  }

  private async startOperation(
    operation: Omit<PendingCreate, 'lease'>, snapshot: EditorProjectSnapshot, sync: Sync, message: string,
  ): Promise<Reply> {
    const { request } = operation;
    const lease = this.store.acquireProjectOperationLease({
      projectRoot: request.projectRoot, projectId: request.project.id,
      revision: request.baseRevision, openInstanceId: request.openInstanceId,
    });
    const pending = { ...operation, lease };
    this.pending = pending;
    this.publish({ kind: 'working', message, openInstanceId: request.openInstanceId });
    try {
      await sync(snapshot);
    } catch (error) {
      const message = error instanceof Error ? error.message : '未能同步工程，没有保存。';
      this.finish(pending, 'failed', message);
      return { ok: false, message };
    }
    const reply = await this.call(pending, false);
    if (reply && this.settle(pending, reply)) return reply;
    return this.check(pending);
  }

  async query(operationId?: string): Promise<void> {
    if (!this.pending || this.feedback.kind !== 'unknown' ||
        (operationId !== undefined && operationId !== this.pending.operationId)) return;
    await this.check(this.pending, false);
  }

  private async check(pending: PendingCreate, present = true): Promise<Reply> {
    const openInstanceId = pending.request.openInstanceId;
    this.publish({ kind: 'working', message: '正在查询保存结果…', openInstanceId });
    const response = await this.call(pending, true);
    if (response && this.settle(pending, response, present)) return response;
    const message = response && !response.ok ? response.message : '暂时无法确认保存结果。请重查同一操作，不要重复创建。';
    this.publish({ kind: 'unknown', openInstanceId, message });
    return { ok: false, uncertain: true, message };
  }

  private async call(pending: PendingCreate, checkOnly: boolean): Promise<Reply | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => pending.invoke(checkOnly)),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.replyTimeoutMs); }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private settle(pending: PendingCreate, response: Reply, present = true): boolean {
    if (this.pending !== pending) return false;
    if (!response.ok) {
      if (response.uncertain) return false;
      this.finish(pending, 'failed', response.message);
      this.notifySettled(pending, response);
      return true;
    }
    const request = pending.request;
    if ('firstShotId' in response && response.changed === false) {
      if (response.operationId !== pending.operationId || response.savedRevision !== request.baseRevision ||
        response.project.id !== request.project.id || this.store.getProjectInstanceId() !== request.openInstanceId ||
        !pending.verify(response)) return false;
      this.store.releaseProjectOperationLease(pending.lease);
      this.pending = null;
      this.publish({ kind: 'idle' });
      this.notifySettled(pending, response);
      return true;
    }
    if (response.operationId !== pending.operationId ||
      response.savedRevision !== request.baseRevision + 1 || response.project.id !== request.project.id ||
      this.store.getProjectInstanceId() !== request.openInstanceId || !pending.verify(response)) return false;
    try {
      this.store.acceptSavedProjectCommand(pending.lease, response.project, response.savedRevision, pending.label);
    } catch {
      return false;
    }
    this.store.releaseProjectOperationLease(pending.lease);
    this.pending = null;
    let surfaced = false;
    try { pending.accepted?.(response); } catch { /* result is already saved */ }
    this.notifySettled(pending, response);
    try { surfaced = present && pending.present(response); } catch { /* result is already saved */ }
    this.publish(surfaced ? { kind: 'idle' } : {
      kind: 'created', openInstanceId: request.openInstanceId, message: pending.createdMessage,
    });
    return true;
  }

  private notifySettled(pending: PendingCreate, response: Reply): void {
    try { pending.settled?.(response); } catch { /* settlement is already final */ }
  }

  private finish(pending: PendingCreate, kind: 'failed', message: string): void {
    this.store.releaseProjectOperationLease(pending.lease);
    this.pending = null;
    this.publish({ kind, message, openInstanceId: pending.request.openInstanceId });
  }

  private publish(feedback: Feedback): void {
    this.feedback = feedback;
    this.listeners.forEach(listener => listener());
  }
}

export type CreateGenesisActor = (
  input: GenesisActorInput,
  present: (characterId: string) => boolean,
) => Promise<void>;
