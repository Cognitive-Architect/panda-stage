import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  resolveDefinitionReusePlan,
  type ProjectResourceReuseAnalysis,
  type ProjectResourceReusableDefinition,
  type ProjectResourceImportClosure,
  type Project,
  type Character,
  type CharacterMotionMapping,
} from '../../src/domain';

function makeReuseDef(
  sourceId: string,
  targetId: string,
  kind: 'character' | 'animation' = 'character',
): ProjectResourceReusableDefinition {
  return {
    kind,
    sourceId,
    sourceName: `S-${sourceId.slice(0, 6)}`,
    targetId,
    targetName: `T-${targetId.slice(0, 6)}`,
    dependencyAnimationIds: [],
    dependencyAssetIds: [],
  };
}

function makeAnalysis(
  reusable: ProjectResourceReusableDefinition[],
): ProjectResourceReuseAnalysis {
  const reusableCharacterBySourceId = new Map<
    string,
    ProjectResourceReusableDefinition
  >();
  const reusableAnimationBySourceId = new Map<
    string,
    ProjectResourceReusableDefinition
  >();
  for (const r of reusable) {
    if (r.kind === 'character') {
      reusableCharacterBySourceId.set(r.sourceId, r);
    } else {
      reusableAnimationBySourceId.set(r.sourceId, r);
    }
  }
  return {
    reusableDefinitions: reusable,
    diagnostics: [],
    reusableAnimationBySourceId,
    reusableCharacterBySourceId,
    requiredTargetAssetPairsByCandidate: new Map(),
  };
}

function makeMapping(
  sourceCharacterId: string,
  sourceActionId: string,
  generatedActionId: string,
): CharacterMotionMapping {
  return {
    sourceCharacterId,
    sourceActionId,
    generatedActionId,
    rules: [
      {
        sourcePartId: randomUUID(),
        targetPartId: randomUUID(),
        mirror: false,
        translationScale: 1,
        pivotOffset: { x: 0, y: 0 },
        properties: ['transform.rotationDeg'],
      },
    ],
  };
}

function makeChar(
  id: string,
  mappings?: CharacterMotionMapping[],
): Character {
  return {
    id,
    name: `角色-${id.slice(0, 6)}`,
    mode: 'adaptive-parts',
    defaultVoiceProfileId: randomUUID(),
    defaultScale: 1,
    defaultFlipX: false,
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [],
    expressions: [],
    ...(mappings ? { motionMappings: mappings } : {}),
  } as unknown as Character;
}

function makeClosure(chars: Character[]): ProjectResourceImportClosure {
  return {
    characters: chars,
    animations: [],
    assets: [],
    voiceProfiles: [],
    subtitleStyles: [],
    shotTemplateIds: [],
    templateCharacterIds: [],
    assetIds: [],
    animationIds: [],
    characterIds: chars.map((c) => c.id),
    voiceProfileIds: [],
    subtitleStyleIds: [],
    issues: [],
  };
}

function makeTargetProject(chars: Character[]): Project {
  return { characters: chars } as unknown as Project;
}

// ─── P2-01 ──────────────────────────────────────────────────────────────────

describe('P2-01: multi-level dependency degradation converges finitely', () => {
  it('degrades C→B→A chain when A is copied (iterative propagation)', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const idC = randomUUID();
    const tgtB = randomUUID();
    const tgtC = randomUUID();

    const charB = makeChar(idB, [makeMapping(idA, randomUUID(), randomUUID())]);
    const charC = makeChar(idC, [makeMapping(idB, randomUUID(), randomUUID())]);
    const closure = makeClosure([makeChar(idA), charB, charC]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, randomUUID()),
      makeReuseDef(idB, tgtB),
      makeReuseDef(idC, tgtC),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idB, targetId: tgtB },
        { kind: 'character', sourceId: idC, targetId: tgtC },
      ],
      closure,
    );

    // Round 1: B degraded (A not reused). Round 2: C degraded (B just removed).
    expect(plan.reusedCharacters.has(idB)).toBe(false);
    expect(plan.reusedCharacters.has(idC)).toBe(false);
    expect(plan.reusedCharacters.size).toBe(0);
    expect(plan.rejectedChoices.length).toBe(2);
  });

  it('keeps independent D when A→B chain is degraded', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const idD = randomUUID();
    const tgtB = randomUUID();
    const tgtD = randomUUID();

    const charB = makeChar(idB, [makeMapping(idA, randomUUID(), randomUUID())]);
    const closure = makeClosure([makeChar(idA), charB, makeChar(idD)]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, randomUUID()),
      makeReuseDef(idB, tgtB),
      makeReuseDef(idD, tgtD),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idB, targetId: tgtB },
        { kind: 'character', sourceId: idD, targetId: tgtD },
      ],
      closure,
    );

    expect(plan.reusedCharacters.has(idB)).toBe(false);
    expect(plan.reusedCharacters.has(idD)).toBe(true);
    expect(plan.reusedCharacters.size).toBe(1);
  });

  it('allows circular dependency when both are reused', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const tgtA = randomUUID();
    const tgtB = randomUUID();

    const charA = makeChar(idA, [makeMapping(idB, randomUUID(), randomUUID())]);
    const charB = makeChar(idB, [makeMapping(idA, randomUUID(), randomUUID())]);
    const closure = makeClosure([charA, charB]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, tgtA),
      makeReuseDef(idB, tgtB),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idA, targetId: tgtA },
        { kind: 'character', sourceId: idB, targetId: tgtB },
      ],
      closure,
    );

    expect(plan.reusedCharacters.size).toBe(2);
    expect(plan.rejectedChoices.length).toBe(0);
  });

  it('degrades circular chain when one is copied', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const tgtB = randomUUID();

    const charA = makeChar(idA, [makeMapping(idB, randomUUID(), randomUUID())]);
    const charB = makeChar(idB, [makeMapping(idA, randomUUID(), randomUUID())]);
    const closure = makeClosure([charA, charB]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, randomUUID()),
      makeReuseDef(idB, tgtB),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [{ kind: 'character', sourceId: idB, targetId: tgtB }],
      closure,
    );

    expect(plan.reusedCharacters.has(idB)).toBe(false);
    expect(plan.reusedCharacters.size).toBe(0);
  });
});

// ─── P2-02 ──────────────────────────────────────────────────────────────────

describe('P2-02: final target identity must match actual references', () => {
  it('degrades B when its target mapping references stale A1 instead of final A2', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const tgtA2 = randomUUID();
    const tgtB = randomUUID();

    const sourceCharB = makeChar(idB, [
      makeMapping(idA, randomUUID(), randomUUID()),
    ]);
    const closure = makeClosure([makeChar(idA), sourceCharB]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, tgtA2),
      makeReuseDef(idB, tgtB),
    ]);

    // Target B references a stale character (not A2).
    const targetCharB = makeChar(tgtB, [
      makeMapping(randomUUID(), randomUUID(), randomUUID()),
    ]);
    const targetProject = makeTargetProject([targetCharB]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idA, targetId: tgtA2 },
        { kind: 'character', sourceId: idB, targetId: tgtB },
      ],
      closure,
      targetProject,
    );

    expect(plan.reusedCharacters.has(idB)).toBe(false);
    expect(plan.reusedCharacters.has(idA)).toBe(true);
  });

  it('keeps B when its target mapping correctly references final A2', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const tgtA2 = randomUUID();
    const tgtB = randomUUID();
    const srcActionId = randomUUID();
    const tgtActionId = randomUUID();

    const sourceCharB = makeChar(idB, [
      makeMapping(idA, srcActionId, randomUUID()),
    ]);
    const closure = makeClosure([makeChar(idA), sourceCharB]);

    const defA = makeReuseDef(idA, tgtA2);
    const defAWithMap: ProjectResourceReusableDefinition = {
      ...defA,
      actionIdMap: { [srcActionId]: tgtActionId },
    };
    const analysis = makeAnalysis([defAWithMap, makeReuseDef(idB, tgtB)]);

    // Target B correctly references A2 with the mapped action.
    const targetCharB = makeChar(tgtB, [
      makeMapping(tgtA2, tgtActionId, randomUUID()),
    ]);
    const targetProject = makeTargetProject([targetCharB]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idA, targetId: tgtA2 },
        { kind: 'character', sourceId: idB, targetId: tgtB },
      ],
      closure,
      targetProject,
    );

    expect(plan.reusedCharacters.size).toBe(2);
    expect(plan.rejectedChoices.length).toBe(0);
  });
});

// ─── P2-03 ──────────────────────────────────────────────────────────────────

describe('P2-03: rejectedChoices tracks dependency-degraded characters', () => {
  it('rejectedChoices includes characters degraded by dependency closure', () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const tgtB = randomUUID();

    const charB = makeChar(idB, [makeMapping(idA, randomUUID(), randomUUID())]);
    const closure = makeClosure([makeChar(idA), charB]);

    const analysis = makeAnalysis([
      makeReuseDef(idA, randomUUID()),
      makeReuseDef(idB, tgtB),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [{ kind: 'character', sourceId: idB, targetId: tgtB }],
      closure,
    );

    expect(plan.rejectedChoices.some((r) => r.sourceId === idB)).toBe(true);
    expect(plan.reusedCharacters.has(idB)).toBe(false);
  });

  it('rejectedChoices is empty when all requested reuses survive', () => {
    const idA = randomUUID();
    const idD = randomUUID();
    const tgtA = randomUUID();
    const tgtD = randomUUID();

    const closure = makeClosure([makeChar(idA), makeChar(idD)]);
    const analysis = makeAnalysis([
      makeReuseDef(idA, tgtA),
      makeReuseDef(idD, tgtD),
    ]);

    const plan = resolveDefinitionReusePlan(
      analysis,
      [
        { kind: 'character', sourceId: idA, targetId: tgtA },
        { kind: 'character', sourceId: idD, targetId: tgtD },
      ],
      closure,
    );

    expect(plan.rejectedChoices.length).toBe(0);
    expect(plan.reusedCharacters.size).toBe(2);
  });
});
