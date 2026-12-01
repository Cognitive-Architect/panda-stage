import {
  CharacterService,
  LayerService,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type CharacterPart,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from '../unit/domain/testProject';

/** Stable action identity used by the semantic-slot legality tests. */
export const SEMANTIC_ACTION_ID = '76000000-0000-4000-8000-000000000001';

export interface SemanticPartSpec {
  readonly displayName: string;
  /** Bone name that drives the Part; omit for a name-only Part. */
  readonly boneName?: string;
  readonly boneLength?: number;
  readonly visible?: boolean;
  /** Bind the Part as the protected face target so `usableParts` excludes it. */
  readonly facePart?: boolean;
}

export interface SemanticCharacter {
  readonly project: Project;
  readonly characterId: string;
  /** Part ids in spec order. */
  readonly partIds: readonly string[];
}

export interface SemanticRig {
  readonly project: Project;
  readonly sourceId: string;
  readonly targetId: string;
  readonly layerId: string;
  readonly action: LayeredCharacterAction;
  readonly sourcePartIds: readonly string[];
  readonly targetPartIds: readonly string[];
}

function createIds(start: number): () => string {
  let next = start;
  return () => `76000000-0000-4000-8000-${String(next++).padStart(12, '0')}`;
}

function partsFromSpecs(specs: readonly SemanticPartSpec[], ids: () => string): CharacterPart[] {
  const fixture = adaptivePartsFixture(IDS.assetChar);
  return specs.map((spec, index) => ({
    ...fixture[index]!,
    partId: ids(),
    displayName: spec.displayName,
    visible: spec.visible ?? true,
    drawOrder: index,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
  }));
}

/** One root Bone plus one Part-bound Bone per named spec (Bone tree contract). */
function bonesFromSpecs(
  specs: readonly SemanticPartSpec[],
  partIds: readonly string[],
  ids: () => string,
): CharacterBone[] {
  const bound = specs.flatMap((spec, index) => spec.boneName
    ? [{
        id: ids(),
        parentBoneId: null,
        restLocal: { x: index * 90, y: 0, rotationDeg: 0 },
        partId: partIds[index]!,
        name: spec.boneName,
        length: spec.boneLength ?? 100,
      }]
    : []);
  if (!bound.length) return [];
  const root: CharacterBone = {
    id: ids(),
    parentBoneId: null,
    restLocal: { x: 0, y: 0, rotationDeg: 0 },
    name: 'root',
    length: 1,
  };
  return [root, ...bound.map((bone) => ({ ...bone, parentBoneId: root.id }))];
}

/**
 * Create one Adaptive Parts Character from Part specs. Bones, when a spec names
 * one, hang off a single root Bone; `facePart` marks the protected face target.
 */
export function createSemanticCharacter(
  project: Project,
  name: string,
  specs: readonly SemanticPartSpec[],
  idStart: number,
): SemanticCharacter {
  const parts = partsFromSpecs(specs, createIds(idStart));
  const created = new CharacterService().createAdaptiveParts(project, { name, parts });
  const characterId = created.characters.at(-1)!.id;
  const partIds = parts.map(({ partId }) => partId);
  const bones = bonesFromSpecs(specs, partIds, createIds(idStart + 1000));
  const faceIndex = specs.findIndex((spec) => spec.facePart);
  const next = ProjectSchema.parse({
    ...created,
    characters: created.characters.map((character) => {
      if (character.id !== characterId || character.mode !== 'adaptive-parts') return character;
      const adaptive: AdaptivePartsCharacter = {
        ...character,
        ...(bones.length ? { bones } : {}),
        ...(faceIndex >= 0
          ? {
              faceBinding: {
                targetPartId: partIds[faceIndex]!,
                replacePartIds: [],
                anchorRect: { x: 0, y: 0, width: 10, height: 10 },
                placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
              },
            }
          : {}),
      };
      return adaptive;
    }),
  });
  return { project: next, characterId, partIds };
}

/**
 * Two Adaptive Parts Characters plus one target Layer. Every source Part listed
 * in `actionPartIndexes` receives one rotation track so a suggestion can be
 * planned without inventing extra motion.
 */
export function buildSemanticRig(options: {
  readonly source: readonly SemanticPartSpec[];
  readonly target: readonly SemanticPartSpec[];
  readonly actionPartIndexes?: readonly number[];
}): SemanticRig {
  const source = createSemanticCharacter(buildProject(), '源角色', options.source, 100);
  const indexes = options.actionPartIndexes ?? options.source.map((_, index) => index);
  const action: LayeredCharacterAction = {
    id: SEMANTIC_ACTION_ID,
    name: '挥手',
    kind: 'layered',
    tracks: indexes.map((index) => ({
      partId: source.partIds[index]!,
      property: 'transform.rotationDeg',
      keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 1000, value: 30, interpolationToNext: 'linear' },
      ],
    })),
  };
  const withAction = ProjectSchema.parse({
    ...source.project,
    characters: source.project.characters.map((character) =>
      character.id === source.characterId ? { ...character, actions: [action] } : character),
  });
  const target = createSemanticCharacter(withAction, '目标角色', options.target, 300);
  const placed = new LayerService().createFromAdaptiveCharacter(
    target.project, IDS.shot, target.characterId, { x: 900, y: 400 });
  const placedAction = (placed.project.characters.find(({ id }) => id === source.characterId)!
    .actions as LayeredCharacterAction[])[0]!;
  return {
    project: placed.project,
    sourceId: source.characterId,
    targetId: target.characterId,
    layerId: placed.layer.id,
    action: placedAction,
    sourcePartIds: source.partIds,
    targetPartIds: target.partIds,
  };
}

export function adaptiveCharacter(project: Project, id: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === id);
  if (character?.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
  return character;
}
