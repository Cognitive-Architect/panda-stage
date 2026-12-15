import type { Project } from '../models';
import type { ScenePlanOverrides } from './scenePlanner';
import { normalizeSceneResourceName, resolveBackgroundMatch, resolveCharacterMatch, resolvePropMatch } from './sceneResolver';
import { parseScriptSceneInput } from './scriptPerformanceInput';
import { findSceneTemplate, templateSceneSlots } from './templateScene';

type Match = ReturnType<typeof resolveBackgroundMatch> | ReturnType<typeof resolveCharacterMatch> | ReturnType<typeof resolvePropMatch>;
type Kind = 'background' | 'cast' | 'prop';

export function inspectProductionSceneNeeds(project: Project, script: string, scene: ScenePlanOverrides = {}) {
  const parsed = parseScriptSceneInput(script);
  const projected = new Map(project.characters.map(item => [item.id, item]));
  const needs = new Map<string, {
    id: string;
    kind: Kind;
    name: string | null;
    expression?: string;
    status: Match['status'] | 'placeholder';
    selected: Match['selectedRef'];
    candidates: { name: string; ref: Match['selectedRef'] }[];
    candidateCount: number;
    occurrences: { blockIndex: number; index?: number }[];
    externalSearch?: { id: string; search: string };
  }>();
  const unresolvedTemplates: { blockIndex: number; templateName?: string; templateId?: string }[] = [];
  function collect(kind: Kind, match: Match, blockIndex: number, index?: number, expression?: string) {
    const ref = match.selectedRef;
    const placeholder = ref && 'characterId' in ref && projected.get(ref.characterId)?.appearanceStatus === 'placeholder';
    const status = placeholder ? 'placeholder' : match.status;
    const tag = JSON.stringify([kind, normalizeSceneResourceName(match.queryName ?? ''), expression ?? '', status, ref]);
    const prior = needs.get(tag);
    if (prior) { prior.occurrences.push({ blockIndex, index }); return; }
    const id = `need${needs.size + 1}`;
    const alternatives = match.status === 'ambiguous' ? match.candidates : [];
    needs.set(tag, { id, kind, name: match.queryName, expression, status, selected: ref, candidateCount: alternatives.length,
      candidates: alternatives.slice(0, 8).map(({ name, ref }) => ({ name, ref })), occurrences: [{ blockIndex, index }],
      ...((status === 'missing' || status === 'unusable' || status === 'placeholder') && match.queryName
        ? { externalSearch: { id, search: match.queryName } } : {}),
    });
  }
  for (const block of parsed.blocks) {
    const choice = scene[block.index];
    if (choice?.included === false) continue;
    const template = findSceneTemplate(project, block, choice);
    if (!template && (choice?.templateId || block.templateName)) {
      unresolvedTemplates.push({ blockIndex: block.index, templateId: choice?.templateId, templateName: block.templateName });
      continue;
    }
    const inherited = template && templateSceneSlots(template.snapshot);
    if (block.backgroundName !== null || choice?.background !== undefined) {
      collect('background', resolveBackgroundMatch(project, block.backgroundName, choice?.background), block.index);
    }
    for (const actor of block.cast) {
      const index = actor.index + (inherited?.cast.length ?? 0);
      collect('cast', resolveCharacterMatch(project, index, actor.name, actor.expressionName, choice?.cast?.[index]),
        block.index, index, actor.expressionName);
    }
    for (const object of block.props) {
      const index = object.index + (inherited?.props.length ?? 0);
      collect('prop', resolvePropMatch(project, index, object.name, choice?.props?.[index]), block.index, index);
    }
  }
  return { needs: [...needs.values()], parseIssues: parsed.issues, unresolvedTemplates };
}
