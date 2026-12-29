import type { z } from 'zod';
import type { IpcChannel } from './channels';

/**
 * One fixed invoke channel bound to the exact request and response schema that
 * both the Main handler and the typed client use (C01-E, #1628).
 *
 * This is the only place a plain request/response IPC method declares its
 * channel-to-schema association. The client call, the Main registration and
 * the renderer bridge type are derived from it, so a schema or signature
 * change is enforced on both sides by TypeScript. The main window's sandbox
 * separately allows individual channels, with no duplicate schema graph.
 *
 * Contract modules live in `src/shared/ipc/invoke/`, next to the channels they
 * bind, and only import already-existing domain schemas. They never wrap,
 * copy or relax a schema: the contract is the association, not a new contract.
 */
export interface InvokeContract<
  Request extends z.ZodType = z.ZodType,
  Response extends z.ZodType = z.ZodType,
> {
  readonly channel: IpcChannel;
  readonly request: Request;
  readonly response: Response;
}

/** Public argument type of a contract: the existing `z.infer` request type. */
export type ContractRequest<C extends InvokeContract> = z.infer<C['request']>;

/** Public result type of a contract: the parsed response. */
export type ContractResponse<C extends InvokeContract> = z.output<C['response']>;

/** A plain `request -> response` bridge method derived from its contract. */
export type ContractInvoke<C extends InvokeContract> = (
  request: ContractRequest<C>,
) => Promise<ContractResponse<C>>;
