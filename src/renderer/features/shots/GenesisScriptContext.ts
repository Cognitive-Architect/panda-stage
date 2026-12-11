import { createContext } from 'react';
import type { Project } from '../../../domain';
import type {
  GenesisScriptCommitRequest, GenesisScriptCommitResponse, GenesisScriptPlanRequest, GenesisScriptPlanResponse,
} from '../../../shared/genesis-script-api';

export interface GenesisScriptActions {
  plan(request: GenesisScriptPlanRequest): Promise<GenesisScriptPlanResponse>;
  commit(request: GenesisScriptCommitRequest, label: string,
    present: (shotId: string, project: Project) => boolean): Promise<GenesisScriptCommitResponse>;
  preview(project: Project, shotId: string): boolean;
}

export const GenesisScriptContext = createContext<GenesisScriptActions | null>(null);
