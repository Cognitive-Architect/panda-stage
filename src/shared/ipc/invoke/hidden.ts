import { IPC_CHANNELS } from '../channels';
import { HiddenReadyRequestSchema, HiddenReadyResponseSchema } from '../contracts';
import type { InvokeContract } from '../invoke-contract';

/**
 * The hidden export renderer's only request/response channel. Its other
 * channels are load/render/frame events with their own job correlation and stay
 * dedicated adapters; this one is a plain handshake.
 */
export const hiddenInvoke = {
  ready: {
    channel: IPC_CHANNELS.HIDDEN_READY,
    request: HiddenReadyRequestSchema,
    response: HiddenReadyResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
