import { IPC_CHANNELS } from '../channels';
import {
  RecentProjectsListRequestSchema,
  RecentProjectsListResponseSchema,
  RecentProjectsOpenRequestSchema,
  RecentProjectsOpenResponseSchema,
  RecentProjectsRelocateRequestSchema,
  RecentProjectsRelocateResponseSchema,
  RecentProjectsRemoveRequestSchema,
} from '../../recent-projects-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * Recent-project contracts. `remove` answers with the refreshed list, which is
 * why it shares the list response schema rather than inventing a second one.
 */
export const recentProjectsInvoke = {
  list: {
    channel: IPC_CHANNELS.RECENT_PROJECTS_LIST,
    request: RecentProjectsListRequestSchema,
    response: RecentProjectsListResponseSchema,
  },
  open: {
    channel: IPC_CHANNELS.RECENT_PROJECTS_OPEN,
    request: RecentProjectsOpenRequestSchema,
    response: RecentProjectsOpenResponseSchema,
  },
  remove: {
    channel: IPC_CHANNELS.RECENT_PROJECTS_REMOVE,
    request: RecentProjectsRemoveRequestSchema,
    response: RecentProjectsListResponseSchema,
  },
  relocate: {
    channel: IPC_CHANNELS.RECENT_PROJECTS_RELOCATE,
    request: RecentProjectsRelocateRequestSchema,
    response: RecentProjectsRelocateResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
