import { createContext, useContext } from 'react';
import { ACTION_PRESETS, type ActionPresetId, type Point, type Project, type Shot } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import type { CreativeToolId } from '../tools/creativeToolCatalog';
import { shotStore } from '../../stores/shotStore';

const ACTION_PRESET_DRAG = 'application/x-pandastage-action-preset';
export type ActionScope = { shotId: string; instanceId: number };
export type StageHit = { point: Point; layerId?: string };
export type RequestStagePick = (kind: 'point' | 'layer', apply: (hit: StageHit) => void) => void;

export function actionExpressions(project: Project, shot: Shot, layerIds: readonly string[]) {
  const layers = layerIds.flatMap((id) => shot.layers.filter((layer) => layer.id === id && !layer.locked));
  const sources = layers.flatMap((layer) => layer.source.kind === 'character' ? [layer.source.characterId] : []);
  const character = project.characters.find(({ id }) => id === sources[0]);
  return !character || (character.mode === 'adaptive-parts' && !character.faceBinding)
    ? [] : character.expressions ?? [];
}

export function currentActionScope(): ActionScope | undefined {
  const shotId = shotStore.getCurrentShotId();
  const instanceId = editorProjectStore.getProjectInstanceId();
  return shotId && instanceId !== null ? { shotId, instanceId } : undefined;
}

export function writeActionPresetDrag(data: DataTransfer, presetId: ActionPresetId): void {
  const scope = currentActionScope();
  if (!scope) return;
  data.setData(ACTION_PRESET_DRAG, JSON.stringify({ ...scope, presetId }));
  data.effectAllowed = 'copy';
}

export function hasActionPresetDrag(data: DataTransfer): boolean {
  return Array.from(data.types).includes(ACTION_PRESET_DRAG);
}

export function readActionPresetDrag(data: DataTransfer): ActionPresetId | undefined {
  try {
    const value: unknown = JSON.parse(data.getData(ACTION_PRESET_DRAG));
    if (!value || typeof value !== 'object') return undefined;
    const payload = value as Partial<ActionScope & { presetId: ActionPresetId }>;
    const scope = currentActionScope();
    if (scope && payload.shotId === scope.shotId && payload.instanceId === scope.instanceId) {
      return ACTION_PRESETS.find(({ id }) => id === payload.presetId)?.id;
    }
  } catch { /* A foreign or expired drag has no edit authority. */ }
  return undefined;
}

export type CharacterAppearanceLaunch = {
  shotId: string; layerId: string; characterId: string;
  wholeFallback?: { isCurrent: () => boolean; returnFocusTo: HTMLElement };
};

export interface ActionWorkbench {
  openLibrary(): void;
  openCharacterAppearance?(target: CharacterAppearanceLaunch): void;
  openTool?(tool: CreativeToolId, layerId?: string): boolean;
  openPreset(presetId: ActionPresetId, layerId?: string, startMs?: number): boolean;
  previewPreset(presetId: ActionPresetId): string | undefined;
  quickApply(presetId: ActionPresetId): string | undefined;
  stagePick: { kind: 'point' | 'layer'; accept: (hit: StageHit) => void;
    timelineTarget?: { shotId: string; instanceId: number; layerId: string } } | null;
}

export const ActionWorkbenchContext = createContext<ActionWorkbench | null>(null);
export const useActionWorkbench = (): ActionWorkbench | null => useContext(ActionWorkbenchContext);
