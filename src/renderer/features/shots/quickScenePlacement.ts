import { normalizeSceneResourceName, parseScriptSceneInput, type SceneBlockOverrides, type SceneDraftBlock, type ScenePlanOverrides } from '../../../domain';
import type { QuickSceneDraft } from './quickSceneDraft';

type Slot = 'background' | 'cast' | 'props';

export function applyQuickSceneBatch<S extends Slot>(
  drafts: readonly QuickSceneDraft[],
  overrides: ScenePlanOverrides,
  sourceBlock: number,
  slot: S,
  sourceIndex: number,
  planned: readonly SceneDraftBlock[] = [],
): ScenePlanOverrides {
  const byIndex = new Map(planned.map(block => [block.index, block]));
  const blocks = drafts.length > 0
    ? drafts.map((row, index) => byIndex.get(index + 1) ?? parseScriptSceneInput(row.text).blocks[0])
    : Array.from({ length: Math.max(0, ...planned.map(block => block.index)) }, (_, index) => byIndex.get(index + 1));
  const scene = blocks[sourceBlock - 1];
  const choice = overrides[sourceBlock];
  if (!scene || !choice) return overrides;
  const next: Record<number, SceneBlockOverrides> = { ...overrides };
  const name = (value: string) => normalizeSceneResourceName(value);
  if (slot === 'background') {
    if (!scene.backgroundName || choice.background === undefined) return overrides;
    const query = name(scene.backgroundName);
    for (const [index, block] of blocks.entries()) {
      const current = overrides[index + 1];
      if (block?.backgroundName && name(block.backgroundName) === query && current?.background === undefined) {
        next[index + 1] = { ...current, background: choice.background };
      }
    }
  } else if (slot === 'cast') {
    const source = scene.cast.find(item => item.index === sourceIndex);
    const picked = choice.cast?.[sourceIndex];
    if (!source || picked === undefined) return overrides;
    for (const [index, block] of blocks.entries()) {
      const current = overrides[index + 1];
      const cast = { ...current?.cast };
      for (const item of block?.cast ?? []) {
        if (cast[item.index] === undefined && name(item.name) === name(source.name) &&
          name(item.expressionName ?? '') === name(source.expressionName ?? '') && item.genesisTemplate === source.genesisTemplate) cast[item.index] = picked;
      }
      if (Object.keys(cast).length) next[index + 1] = { ...current, cast };
    }
  } else {
    const source = scene.props.find(item => item.index === sourceIndex);
    const picked = choice.props?.[sourceIndex];
    if (!source || picked === undefined) return overrides;
    for (const [index, block] of blocks.entries()) {
      const current = overrides[index + 1];
      const props = { ...current?.props };
      for (const item of block?.props ?? []) {
        if (props[item.index] === undefined && name(item.name) === name(source.name)) props[item.index] = picked;
      }
      if (Object.keys(props).length) next[index + 1] = { ...current, props };
    }
  }
  return next;
}
