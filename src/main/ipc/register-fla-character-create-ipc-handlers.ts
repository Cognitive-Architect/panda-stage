import { type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  FlaCharacterCreateRequestSchema,
  FlaCharacterCreateResponseSchema,
  FlaCharacterCreateStatusRequestSchema,
  FlaCharacterCreateStatusResponseSchema,
  type FlaCharacterCreateRequest,
  type FlaCharacterCreateOutcome,
} from '../../shared/fla-character-create-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import {
  FlaCharacterCreateService,
  FlaCharacterCreateServiceError,
} from '../services/FlaCharacterCreateService';
import { fixedSenderGuard } from './trusted-sender';
import { createIpcRegistrar } from './registration';

const requireTrustedSender = fixedSenderGuard('Untrusted FLA character creation IPC sender');

export interface FlaCharacterCreateIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  service: FlaCharacterCreateService;
  afterCommitBeforeResponse?: (
    request: FlaCharacterCreateRequest,
    result: FlaCharacterCreateOutcome,
  ) => void | Promise<void>;
}

function failure(error: unknown, operationId?: string) {
  const code = error instanceof FlaCharacterCreateServiceError
    ? error.code
    : 'COMMIT_FAILED';
  const message = error instanceof Error
    ? error.message.slice(0, 1_000)
    : 'FLA character creation failed.';
  return FlaCharacterCreateResponseSchema.parse({
    ok: false,
    status: 'ERROR',
    ...(operationId ? { operationId } : {}),
    error: { code, message },
  });
}

export function registerFlaCharacterCreateIpcHandlers(
  dependencies: FlaCharacterCreateIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const commit = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    const parsed = FlaCharacterCreateRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return failure(new FlaCharacterCreateServiceError('INVALID_REQUEST', 'Invalid F1-03 Character creation request.'));
    }
    let result: FlaCharacterCreateOutcome;
    try {
      result = await dependencies.service.commit(parsed.data);
    } catch (error) {
      return failure(error, parsed.data.operationId);
    }
    await dependencies.afterCommitBeforeResponse?.(parsed.data, result);
    return FlaCharacterCreateResponseSchema.parse({ ok: true, status: 'COMMITTED', result });
  };

  const status = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, dependencies.getMainWindow());
    const parsed = FlaCharacterCreateStatusRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return FlaCharacterCreateStatusResponseSchema.parse({
        ok: false,
        status: 'ERROR',
        error: { code: 'INVALID_REQUEST', message: 'Invalid F1-03 operation status request.' },
      });
    }
    return FlaCharacterCreateStatusResponseSchema.parse(
      await dependencies.service.getStatus(parsed.data),
    );
  };

  ipc.handle(IPC_CHANNELS.FLA_CHARACTER_CREATE, commit);
  ipc.handle(IPC_CHANNELS.FLA_CHARACTER_CREATE_STATUS, status);
  return () => {
    ipc.dispose();
  };
}
