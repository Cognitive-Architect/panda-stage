import type { GenesisActorInput } from '../../../domain/services/GenesisActorService';
import type { GenesisActorRequest, GenesisActorResponse } from '../../../shared/genesis-actor-api';
import {
  editorProjectStore, type EditorProjectOperationLease, type EditorProjectSnapshot, type EditorProjectStore,
} from '../../stores/EditorProjectStore';

type Invoke = (request: GenesisActorRequest) => Promise<GenesisActorResponse>;

interface PendingCreate {
  request: GenesisActorRequest;
  lease: EditorProjectOperationLease;
  invoke: Invoke;
}

type Feedback =
  | { kind: 'idle' }
  | { kind: 'working'; message: string; openInstanceId: number }
  | { kind: 'unknown' | 'failed' | 'created'; message: string; openInstanceId: number };

/** The EditorShell owns one create task, not the transient character form.
 * The same saved-command lease used by FLA stays held until Main settles. */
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

  async start(
    actor: GenesisActorInput,
    sync: (snapshot: EditorProjectSnapshot) => Promise<unknown>,
    invoke: Invoke,
    present: (characterId: string) => boolean,
  ): Promise<void> {
    // A second confirmation while the first write is unresolved may never
    // become a second request, even if the author re-enters the create view.
    if (this.pending) return;
    const snapshot = this.store.getSnapshot();
    const openInstanceId = this.store.getProjectInstanceId();
    if (!snapshot || openInstanceId === null) throw new Error('请先打开项目。');
    const request: GenesisActorRequest = {
      projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
      openInstanceId, operationId: crypto.randomUUID(), actor,
    };
    const lease = this.store.acquireProjectOperationLease({
      projectRoot: request.projectRoot, projectId: request.project.id,
      revision: request.baseRevision, openInstanceId,
    });
    const pending = { request, lease, invoke };
    this.pending = pending;
    this.publish({ kind: 'working', message: '正在保存替身…', openInstanceId });
    try {
      await sync(snapshot);
    } catch (error) {
      this.finish(pending, 'failed', error instanceof Error ? error.message : '未能同步工程，未创建替身。');
      return;
    }
    const response = await this.call(pending, false);
    if (this.settle(pending, response, present)) return;
    // As in FLA, try to settle a lost response once via Main's read-only
    // status path. A further retry is user-driven and uses the same ID.
    await this.check(pending, present);
  }

  async query(): Promise<void> {
    if (!this.pending || this.feedback.kind !== 'unknown') return;
    await this.check(this.pending);
  }

  private async check(pending: PendingCreate, present?: (characterId: string) => boolean): Promise<void> {
    const openInstanceId = pending.request.openInstanceId;
    this.publish({ kind: 'working', message: '正在查询替身保存结果…', openInstanceId });
    const response = await this.call(pending, true);
    if (this.settle(pending, response, present)) return;
    this.publish({
      kind: 'unknown', openInstanceId,
      message: response && !response.ok ? response.message : '暂时无法确认保存结果。请重查同一操作，不要重复创建。',
    });
  }

  private async call(pending: PendingCreate, checkOnly: boolean): Promise<GenesisActorResponse | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => pending.invoke({ ...pending.request, ...(checkOnly ? { checkOnly } : {}) })),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.replyTimeoutMs); }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private settle(
    pending: PendingCreate,
    response: GenesisActorResponse | null,
    present?: (characterId: string) => boolean,
  ): boolean {
    if (!response || this.pending !== pending) return false;
    if (!response.ok) {
      if (response.uncertain) return false;
      this.finish(pending, 'failed', response.message);
      return true;
    }
    const request = pending.request;
    if (response.operationId !== request.operationId || response.characterId !== request.operationId ||
      response.savedRevision !== request.baseRevision + 1 || response.project.id !== request.project.id ||
      !response.project.characters.some(c => c.id === response.characterId) ||
      this.store.getProjectInstanceId() !== request.openInstanceId) return false;
    try {
      this.store.acceptSavedProjectCommand(pending.lease, response.project, response.savedRevision, '创建内置角色');
    } catch {
      return false;
    }
    // Presentation is not the commit. Release before rendering the result;
    // a closed opener must not resurrect a pane, take focus, or rewrite state.
    this.store.releaseProjectOperationLease(pending.lease);
    this.pending = null;
    let surfaced = false;
    try { surfaced = present?.(response.characterId) ?? false; } catch { /* role is already saved */ }
    this.publish(surfaced ? { kind: 'idle' } : {
      kind: 'created', openInstanceId: request.openInstanceId,
      message: `已创建“${request.actor.name}”，可在角色库中查看。`,
    });
    return true;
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
