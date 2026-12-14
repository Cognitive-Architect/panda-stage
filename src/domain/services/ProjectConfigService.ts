import {
  ProjectDefaultsSchema,
  ProjectRuleSchema,
  ProjectSchema,
  type Project,
  type ProjectDefaults,
  type ProjectRule,
} from '../models';
import { normalizeSceneResourceName } from '../scene/sceneResolver';

export interface DefaultPriorityChain<T> {
  readonly explicit?: T;
  readonly preset?: T;
  readonly projectDefault?: T;
  readonly userPreference?: T;
  readonly productDefault: T;
}

export type ResolvedDefaultSource =
  | 'explicit'
  | 'preset'
  | 'projectDefault'
  | 'userPreference'
  | 'productDefault';

export interface ResolvedDefaultValue<T> {
  readonly value: T;
  readonly source: ResolvedDefaultSource;
}

/**
 * Q26: Resolves an effective setting strictly along the 5-level hierarchy:
 * explicit > preset/template > projectDefault > userPreference > productDefault.
 * Legitimate `false`, `0`, or `''` values are preserved (only `undefined` is unset).
 */
export function resolveDefaultPriority<T>(
  chain: DefaultPriorityChain<T>,
): ResolvedDefaultValue<T> {
  if (chain.explicit !== undefined) return { value: chain.explicit, source: 'explicit' };
  if (chain.preset !== undefined) return { value: chain.preset, source: 'preset' };
  if (chain.projectDefault !== undefined) {
    return { value: chain.projectDefault, source: 'projectDefault' };
  }
  if (chain.userPreference !== undefined) {
    return { value: chain.userPreference, source: 'userPreference' };
  }
  return { value: chain.productDefault, source: 'productDefault' };
}

/**
 * Updates project-level defaults for future operations without mutating existing shots/objects.
 */
export function updateProjectDefaults(
  rawProject: Project,
  patch: Partial<ProjectDefaults>,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const merged = ProjectDefaultsSchema.parse({
    ...(project.projectDefaults ?? {}),
    ...patch,
  });
  return ProjectSchema.parse({
    ...project,
    projectDefaults: merged,
    updatedAt: now().toISOString(),
  });
}

/**
 * Q29: Explicitly creates or updates a project-level rule bound to real target IDs.
 */
export function upsertProjectRule(
  rawProject: Project,
  rawRule: ProjectRule,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const rule = ProjectRuleSchema.parse(rawRule);
  const existing = project.projectRules ?? [];
  const index = existing.findIndex((candidate) => candidate.id === rule.id);
  const nextRules =
    index >= 0
      ? existing.map((candidate, idx) => (idx === index ? rule : candidate))
      : [...existing, rule];
  return ProjectSchema.parse({
    ...project,
    projectRules: nextRules,
    updatedAt: now().toISOString(),
  });
}

/**
 * Q29: Explicitly deletes a project-level rule.
 */
export function removeProjectRule(
  rawProject: Project,
  ruleId: string,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const existing = project.projectRules ?? [];
  if (!existing.some((candidate) => candidate.id === ruleId)) return rawProject;
  const nextRules = existing.filter((candidate) => candidate.id !== ruleId);
  const updated: Project = {
    ...project,
    updatedAt: now().toISOString(),
  };
  if (nextRules.length > 0) {
    updated.projectRules = nextRules;
  } else {
    delete updated.projectRules;
  }
  return ProjectSchema.parse(updated);
}

export interface ProjectRuleEvaluation {
  readonly rule: ProjectRule;
  readonly status: 'valid' | 'stale-target';
  readonly reason?: string;
}

/**
 * Q29: Checks whether each saved project rule still points to a valid target in the project.
 * Stale targets are flagged as exceptions rather than silently producing broken objects.
 */
export function evaluateProjectRules(project: Project): readonly ProjectRuleEvaluation[] {
  const rules = project.projectRules ?? [];
  return rules.map((rule) => {
    if (rule.targetKind === 'usage') {
      return { rule, status: 'valid' };
    }
    const targetId = rule.targetId;
    if (!targetId) {
      return { rule, status: 'stale-target', reason: '规则缺少目标对象 ID。' };
    }
    if (rule.targetKind === 'character') {
      const exists = project.characters.some((character) => character.id === targetId);
      return exists
        ? { rule, status: 'valid' }
        : { rule, status: 'stale-target', reason: '规则指向的角色已不存在。' };
    }
    if (rule.targetKind === 'asset') {
      const exists = project.assets.some((asset) => asset.id === targetId);
      return exists
        ? { rule, status: 'valid' }
        : { rule, status: 'stale-target', reason: '规则指向的素材已不存在。' };
    }
    if (rule.targetKind === 'animation') {
      const exists = project.animations.some((anim) => anim.id === targetId);
      return exists
        ? { rule, status: 'valid' }
        : { rule, status: 'stale-target', reason: '规则指向的动画定义已不存在。' };
    }
    const exists = project.voiceProfiles.some((profile) => profile.id === targetId);
    return exists
      ? { rule, status: 'valid' }
      : { rule, status: 'stale-target', reason: '规则指向的音色配置已不存在。' };
  });
}

export interface VerifiedImportReuseCandidate {
  readonly kind: 'character' | 'animation';
  readonly sourceId: string;
  readonly compatibleTargetIds: readonly string[];
}

export interface ImportReuseChoice {
  readonly kind: 'character' | 'animation';
  readonly sourceId: string;
  readonly targetId: string;
}

export interface ImportReuseDefaultPlan {
  readonly reuseIdenticalAssets: boolean;
  readonly reuseDefinitions: readonly ImportReuseChoice[];
  readonly ambiguousSourceIds: readonly string[];
}

/**
 * Q27: Pre-fills verified compatible reuse decisions based on explicit policy
 * while keeping ambiguous candidates (2+ compatible targets) as explicit exceptions
 * and never collapsing distinct intents (file deduplication vs definition sharing).
 */
export function resolveImportReuseDefaults(
  candidates: readonly VerifiedImportReuseCandidate[],
  options: {
    readonly preferReuseIdenticalAssets: boolean;
    readonly preferReuseCompatibleDefinitions: boolean;
    readonly forceIndependentCopyIds?: readonly string[];
  },
): ImportReuseDefaultPlan {
  const independentSet = new Set(options.forceIndependentCopyIds ?? []);
  const reuseDefinitions: ImportReuseChoice[] = [];
  const ambiguousSourceIds: string[] = [];

  if (options.preferReuseCompatibleDefinitions) {
    for (const candidate of candidates) {
      if (independentSet.has(candidate.sourceId)) continue;
      if (candidate.compatibleTargetIds.length === 1) {
        reuseDefinitions.push({
          kind: candidate.kind,
          sourceId: candidate.sourceId,
          targetId: candidate.compatibleTargetIds[0]!,
        });
      } else if (candidate.compatibleTargetIds.length > 1) {
        ambiguousSourceIds.push(candidate.sourceId);
      }
    }
  }

  return {
    reuseIdenticalAssets: options.preferReuseIdenticalAssets,
    reuseDefinitions,
    ambiguousSourceIds,
  };
}

export type MatchRole = 'character' | 'background' | 'prop';

export interface EquivalenceMatchItem {
  readonly itemId: string;
  readonly role: MatchRole;
  readonly rawName: string;
  readonly requiredExpression?: string;
  readonly contextKey?: string;
  readonly eligibleTargetIds: readonly string[];
  readonly status: 'matched' | 'ambiguous' | 'missing' | 'skipped';
  readonly resolvedTargetId?: string;
  readonly localException?: boolean;
  readonly staleRuleReason?: string;
}

/**
 * Q28: Builds a strict equivalence key combining resource role, normalized name,
 * required expression/context, and sorted eligible candidates. Same text across
 * different roles (e.g. character vs prop) NEVER produces the same equivalence key.
 */
export function buildMatchEquivalenceKey(
  item: Pick<
    EquivalenceMatchItem,
    'role' | 'rawName' | 'requiredExpression' | 'contextKey' | 'eligibleTargetIds'
  >,
): string {
  const normalizedName = normalizeSceneResourceName(item.rawName);
  const normalizedExpr = item.requiredExpression
    ? normalizeSceneResourceName(item.requiredExpression)
    : '';
  const candidateSig = [...item.eligibleTargetIds].sort().join(',');
  return JSON.stringify([
    item.role,
    normalizedName,
    normalizedExpr,
    item.contextKey ?? '',
    candidateSig,
  ]);
}

export interface EquivalentCorrectionResult {
  readonly items: readonly EquivalenceMatchItem[];
  readonly propagatedItemIds: readonly string[];
  readonly preservedExceptionIds: readonly string[];
}

/**
 * Q28/U05: Propagates a single manual match correction to all truly equivalent
 * items whose candidate set accepts the chosen target, while strictly preserving
 * row-level local exceptions and explicitly skipped items.
 */
export function applyEquivalentMatchCorrection(
  items: readonly EquivalenceMatchItem[],
  sourceItemId: string,
  resolution: { readonly kind: 'target'; readonly targetId: string } | { readonly kind: 'skip' },
  options: { readonly propagateToEquivalent?: boolean } = {},
): EquivalentCorrectionResult {
  const sourceItem = items.find((item) => item.itemId === sourceItemId);
  if (!sourceItem) {
    return { items, propagatedItemIds: [], preservedExceptionIds: [] };
  }
  const propagate = options.propagateToEquivalent ?? true;
  const sourceKey = buildMatchEquivalenceKey(sourceItem);
  const propagatedItemIds: string[] = [];
  const preservedExceptionIds: string[] = [];

  const nextItems = items.map((item) => {
    if (item.itemId === sourceItemId) {
      if (resolution.kind === 'skip') {
        return {
          ...item,
          status: 'skipped' as const,
          resolvedTargetId: undefined,
          localException: true,
        };
      }
      return {
        ...item,
        status: 'matched' as const,
        resolvedTargetId: resolution.targetId,
        localException: !propagate,
      };
    }

    if (!propagate) return item;
    if (buildMatchEquivalenceKey(item) !== sourceKey) return item;

    // Row-level explicit local exception or explicit skip takes precedence (Q28)
    if (item.localException || item.status === 'skipped') {
      preservedExceptionIds.push(item.itemId);
      return item;
    }

    if (resolution.kind === 'skip') {
      propagatedItemIds.push(item.itemId);
      return {
        ...item,
        status: 'skipped' as const,
        resolvedTargetId: undefined,
      };
    }

    if (
      item.eligibleTargetIds.length > 0 &&
      !item.eligibleTargetIds.includes(resolution.targetId)
    ) {
      return item;
    }

    propagatedItemIds.push(item.itemId);
    return {
      ...item,
      status: 'matched' as const,
      resolvedTargetId: resolution.targetId,
    };
  });

  return {
    items: nextItems,
    propagatedItemIds,
    preservedExceptionIds,
  };
}

/**
 * Q29/Q30: Applies explicit project rules (character/background/prop aliases)
 * to matching items. Stale rules flag an explicit exception instead of writing
 * invalid targets. Local exceptions always win over project rules.
 */
export function applyProjectRulesToMatchItems(
  project: Project,
  items: readonly EquivalenceMatchItem[],
): readonly EquivalenceMatchItem[] {
  const evaluated = evaluateProjectRules(project);
  const ruleKindForRole: Record<MatchRole, ProjectRule['kind']> = {
    character: 'character-alias',
    background: 'background-alias',
    prop: 'prop-alias',
  };

  return items.map((item) => {
    if (item.localException || item.status === 'skipped') return item;
    const expectedKind = ruleKindForRole[item.role];
    const normalized = normalizeSceneResourceName(item.rawName);
    const matchedEval = evaluated.find(
      (entry) =>
        entry.rule.kind === expectedKind &&
        normalizeSceneResourceName(entry.rule.matchText) === normalized,
    );
    if (!matchedEval) return item;

    if (matchedEval.status === 'stale-target') {
      return {
        ...item,
        status: 'missing' as const,
        resolvedTargetId: undefined,
        staleRuleReason: matchedEval.reason ?? '工程规则目标已失效。',
      };
    }

    const targetId = matchedEval.rule.targetId;
    if (!targetId) return item;
    if (item.eligibleTargetIds.length > 0 && !item.eligibleTargetIds.includes(targetId)) {
      return {
        ...item,
        status: 'ambiguous' as const,
        staleRuleReason: '工程规则目标与当前语境候选不兼容。',
      };
    }

    return {
      ...item,
      status: 'matched' as const,
      resolvedTargetId: targetId,
      staleRuleReason: undefined,
    };
  });
}

/**
 * Q30: Exception-driven partition: deterministic matched items vs items needing
 * creator judgment (ambiguous, missing, or stale rule exceptions).
 */
export function partitionExceptionDrivenItems(items: readonly EquivalenceMatchItem[]): {
  readonly autoResolved: readonly EquivalenceMatchItem[];
  readonly exceptions: readonly EquivalenceMatchItem[];
} {
  const autoResolved: EquivalenceMatchItem[] = [];
  const exceptions: EquivalenceMatchItem[] = [];
  for (const item of items) {
    if (item.status === 'matched' || item.status === 'skipped') {
      autoResolved.push(item);
    } else {
      exceptions.push(item);
    }
  }
  return { autoResolved, exceptions };
}
