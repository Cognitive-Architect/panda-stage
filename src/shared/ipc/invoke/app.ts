import { IPC_CHANNELS } from '../channels';
import { AppPingRequestSchema, AppPingResponseSchema } from '../contracts';
import type { InvokeContract } from '../invoke-contract';

/**
 * Main-window application-level invoke contracts.
 *
 * Only plain request/response calls live here. `desktopAutomation.status` sends
 * no payload at all while `ping` sends the empty object its schema requires, so
 * status stays a dedicated adapter instead of being forced into this shape.
 */
export const appInvoke = {
  ping: {
    channel: IPC_CHANNELS.APP_PING,
    request: AppPingRequestSchema,
    response: AppPingResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
