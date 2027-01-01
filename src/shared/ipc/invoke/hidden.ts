import { IPC_CHANNELS } from '../channels';
import { HiddenReadyRequestSchema, HiddenReadyResponseSchema } from '../contracts';
import type { InvokeContract } from '../invoke-contract';

import { z } from 'zod';
import { ExportVideoSegmentDeliverySchema } from '../../export-types';

export const hiddenInvoke = {
  videoSegment: {
    channel: IPC_CHANNELS.EXPORT_VIDEO_SEGMENT,
    request: ExportVideoSegmentDeliverySchema,
    response: z.boolean(),
  },
  ready: {
    channel: IPC_CHANNELS.HIDDEN_READY,
    request: HiddenReadyRequestSchema,
    response: HiddenReadyResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
