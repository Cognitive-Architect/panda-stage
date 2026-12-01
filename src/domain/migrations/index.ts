import { z } from 'zod';
import {
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
} from '../constants';
import {
  ProjectSchema,
  ProjectV8Schema,
  ProjectV9Schema,
  ProjectV10Schema,
  ProjectV11Schema,
  ProjectV12Schema,
  ProjectV13Schema,
  ProjectV14Schema,
  ProjectV15AdaptiveSchema,
  ProjectV15AnimationSchema,
  ProjectV16Schema,
  ProjectV17Schema,
  ProjectV18Schema,
  ProjectV19Schema,
  ProjectV20Schema,
  ProjectV21Schema,
  ProjectV22Schema,
  ProjectV23Schema,
  ProjectV24Schema,
  ProjectV25Schema,
  ProjectV26Schema,
  ProjectV27Schema,
  ProjectV28Schema,
  ProjectV29Schema,
  ProjectV30Schema,
  ProjectV31Schema,
  ProjectV32Schema,
  ProjectV33Schema,
  ProjectV34Schema,
  ProjectV35Schema,
  ProjectV36Schema,
  ProjectV37Schema,
  ProjectV38Schema,
  ProjectV39Schema,
  ProjectV40Schema,
  ProjectV41Schema,
  ProjectV42Schema,
  ProjectV43Schema,
  ProjectV44Schema,
  ProjectV45Schema,
  ProjectV46Schema,
  ProjectV47Schema,
  ProjectV48Schema,
  ProjectV49Schema,
  ProjectV50Schema,
  ProjectV1Schema,
  inferLegacyBackgroundLayerId,
  migrateFormalProject,
  type Project,
} from '../models/project';
import { isFlaGraphicDefinition } from '../models/animation';
import { resolveLegacyGraphicAttachmentIdentityPath } from '../layer-attachment';
import type { Layer } from '../models/layer';
import {
  LegacyProbeProjectV1Schema,
  ProjectV0Schema,
  type LegacyProbeProjectV1,
  type ProjectV0,
} from './legacy-probe';

export { LegacyProbeProjectV1Schema, ProjectV0Schema };
export type { LegacyProbeProjectV1, ProjectV0 };

export type DetectedSchemaVersion =
  | 26
  | 27
  | 28
  | 29
  | 30
  | 31
  | 32
  | 33
  | 34
  | 35
  | 36
  | 37
  | 38
  | 39
  | 40
  | 41
  | 42
  | 43
  | 44
  | 45
  | 46
  | 47
  | 48
  | 49
  | 50
  | 25
  | 24
  | 23
  | 22
  | 21
  | 20
  | 19
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | typeof PROJECT_SCHEMA_VERSION;

export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly receivedVersion: unknown) {
    super(
      `Unsupported project schemaVersion: ${String(
        receivedVersion,
      )}. Supported versions are 0 through ${PROJECT_SCHEMA_VERSION}.`,
    );
    this.name = 'UnsupportedSchemaVersionError';
  }
}

export function detectSchemaVersion(input: unknown): DetectedSchemaVersion {
  const envelope = z
    .object({ schemaVersion: z.unknown() })
    .passthrough()
    .safeParse(input);
  if (!envelope.success) {
    throw new UnsupportedSchemaVersionError(undefined);
  }
  const version = envelope.data.schemaVersion;
  if (
    version === 0 ||
    version === 1 ||
    version === 2 ||
    version === 3 ||
    version === 4 ||
    version === 5 ||
    version === 6 ||
    version === 7 ||
    version === 8 ||
    version === 9 ||
    version === 10 ||
    version === 11 ||
    version === 12 ||
    version === 13 ||
    version === 14 ||
    version === 15 ||
    version === 16 ||
    version === 17 ||
    version === 18 ||
    version === 19 ||
    version === 20 ||
    version === 21 ||
    version === 22 ||
    version === 23 ||
    version === 24 ||
    version === 25 ||
    version === 26 ||
    version === 27 ||
    version === 28 ||
    version === 29 ||
    version === 30 ||
    version === 31 ||
    version === 32 ||
    version === 33 ||
    version === 34 ||
    version === 35 ||
    version === 36 ||
    version === 37 ||
    version === 38 ||
    version === 39 ||
    version === 40 ||
    version === 41 ||
    version === 42 ||
    version === 43 ||
    version === 44 ||
    version === 45 ||
    version === 46 ||
    version === 47 ||
    version === 48 ||
    version === 49 ||
    version === 50 ||
    version === PROJECT_SCHEMA_VERSION
  ) {
    return version as DetectedSchemaVersion;
  }
  throw new UnsupportedSchemaVersionError(version);
}

const MIGRATED_SUBTITLE_STYLE_ID =
  '00000000-0000-4000-8000-000000000110';
const HISTORICAL_DEFAULT_SUBTITLE_BACKGROUND = '#0a1411c7';
const TRANSPARENT_SUBTITLE_BACKGROUND = '#0a141100';

function migrateVersion15(input: unknown): Project {
  const animationShape = ProjectV15AnimationSchema.safeParse(input);
  const adaptiveShape = ProjectV15AdaptiveSchema.safeParse(input);

  if (!animationShape.success && !adaptiveShape.success) {
    throw new Error(
      'schemaVersion 15 project matches neither the animation nor Adaptive Parts contract; refusing an ambiguous migration.',
    );
  }

  const migrateAnimationProject = (
    version15: z.infer<typeof ProjectV15AnimationSchema>,
  ): Project => {
    return ProjectSchema.parse({
      ...version15,
      schemaVersion: PROJECT_SCHEMA_VERSION,
      shots: version15.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.source.kind === 'animation'
            ? {
                ...layer,
                animationPlayback: {
                  mode: 'once' as const,
                  endBehavior: 'hold' as const,
                },
              }
            : layer,
        ),
      })),
    });
  };
  const migrateAdaptiveProject = (
    version15: z.infer<typeof ProjectV15AdaptiveSchema>,
  ): Project => {
    return ProjectSchema.parse({
      ...version15,
      schemaVersion: PROJECT_SCHEMA_VERSION,
    });
  };

  if (animationShape.success && adaptiveShape.success) {
    const animationProject = migrateAnimationProject(animationShape.data);
    const adaptiveProject = migrateAdaptiveProject(adaptiveShape.data);
    if (JSON.stringify(animationProject) !== JSON.stringify(adaptiveProject)) {
      throw new Error(
        'schemaVersion 15 project matches both historical contracts with different results; refusing an ambiguous migration.',
      );
    }
    return animationProject;
  }

  if (animationShape.success) {
    return migrateAnimationProject(animationShape.data);
  }
  if (adaptiveShape.success) {
    return migrateAdaptiveProject(adaptiveShape.data);
  }
  throw new Error('Unreachable schemaVersion 15 migration state.');
}

function migrateImageAuthorMetadata(input: unknown): Project {
  const envelope = z
    .object({ assets: z.array(z.unknown()) })
    .passthrough()
    .parse(input);
  return ProjectSchema.parse({
    ...envelope,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    animations: [],
    assets: envelope.assets.map((asset) => {
      if (
        !asset ||
        typeof asset !== 'object' ||
        !('kind' in asset) ||
        asset.kind !== 'image'
      ) {
        return asset;
      }
      return {
        ...asset,
        usage: 'uncategorized',
        keywords: [],
      };
    }),
  });
}

function migrateLegacyProject(
  legacy: ProjectV0 | LegacyProbeProjectV1,
): Project {
  return migrateImageAuthorMetadata({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: legacy.id,
    name: legacy.name,
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: legacy.assets,
    characters: [],
    voiceProfiles: [],
    subtitleStyles: [
      {
        id: MIGRATED_SUBTITLE_STYLE_ID,
        name: 'Migrated default subtitles',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#fffdf6',
        // The background is a new default synthesized for legacy projects.
        backgroundColor: '#0a141100',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: legacy.shots.map((shot) => {
      const layers: Layer[] = shot.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        source: { kind: 'asset', assetId: layer.assetId },
        anchor: layer.anchor,
        x: layer.x,
        y: layer.y,
        scaleX: layer.scaleX,
        scaleY: layer.scaleY,
        rotationDeg: layer.rotationDeg,
        opacity: layer.opacity,
        visible: layer.visible,
        locked: false,
        flipX: 'flipX' in layer ? layer.flipX : false,
        zIndex: layer.zIndex,
      }));
      return {
        id: shot.id,
        name: shot.name,
        durationMs: shot.durationMs,
        defaultSubtitleStyleId: MIGRATED_SUBTITLE_STYLE_ID,
        layers,
        backgroundLayerId:
          shot.backgroundLayerId ??
          inferLegacyBackgroundLayerId(legacy.assets, layers),
        dialogues: [],
        audioClips: [],
        timelineEvents: shot.timelineEvents.map((event) => ({
          id: event.id,
          type: event.type,
          layerId: event.layerId,
          startMs: event.startMs,
          endMs: event.startMs + event.durationMs,
          from: event.from,
          to: event.to,
          easing: event.easing,
        })),
      };
    }),
    createdAt: legacy.createdAt,
    updatedAt: legacy.updatedAt,
  });
}

/**
 * Removes only the historical product default from persisted styles. Explicit
 * custom backgrounds remain part of the project model and are preserved.
 */
function normalizeHistoricalSubtitleBackground(project: Project): Project {
  let changed = false;
  const subtitleStyles = project.subtitleStyles.map((style) => {
    if (
      style.backgroundColor !== HISTORICAL_DEFAULT_SUBTITLE_BACKGROUND
    ) {
      return style;
    }
    changed = true;
    return {
      ...style,
      backgroundColor: TRANSPARENT_SUBTITLE_BACKGROUND,
    };
  });

  return changed ? { ...project, subtitleStyles } : project;
}

/**
 * The single authoritative persisted-project migration pipeline.
 *
 * Every persisted envelope (v0-v18) is routed here by version and resolved to
 * the current v19 project. The formal v1-v7
 * transforms live in
 * `migrateFormalProject` (a shared helper, NOT wired into `ProjectSchema`),
 * and the current-project validator (`ProjectSchema`) is used only to
 * validate the resolved current shape. For pre-v18 projects, a narrow normalization
 * replaces the one historical subtitle default while preserving all other
 * style values. There is no second, implicit migration path:
 * `ProjectSchema.parse` never migrates legacy input.
 */
export function migrateProject(input: unknown): Project {
  const version = detectSchemaVersion(input);
  let project: Project;
  switch (version) {
    case 0:
      project = migrateLegacyProject(ProjectV0Schema.parse(input));
      break;
    case 1:
      project = migrateVersion1(input);
      break;
    case 2:
    case 3:
    case 4:
    case 5:
    case 6:
    case 7:
      // Formal v2-v7 envelopes are migrated to the current schema by the
      // shared formal transform, then validated as a current project.
      project = migrateImageAuthorMetadata(migrateFormalProject(input));
      break;
    case 8:
      // Historical v8 envelope: validate its strict pre-Head shape, then
      // advance only the schema version so incumbent Character visuals stay
      // unchanged.
      project = migrateImageAuthorMetadata({
        ...ProjectV8Schema.parse(input),
        schemaVersion: PROJECT_SCHEMA_VERSION,
      });
      break;
    case 9: {
      const version9 = ProjectV9Schema.parse(input);
      project = migrateImageAuthorMetadata({
        ...version9,
        schemaVersion: PROJECT_SCHEMA_VERSION,
        characters: version9.characters.map((character) =>
          character.mode === 'composite'
            ? { ...character, talkingHeadMotionIntensityPercent: 100 }
            : character,
        ),
      });
      break;
    }
    case 12:
      // v12 image assets had no author-defined usage or search keywords.
      // Their facts remain explicitly uncategorized during the v16 upgrade.
      project = migrateImageAuthorMetadata(ProjectV12Schema.parse(input));
      break;
    case 13: {
      const version13 = ProjectV13Schema.parse(input);
      project = ProjectSchema.parse({
        ...version13,
        schemaVersion: PROJECT_SCHEMA_VERSION,
        animations: [],
      });
      break;
    }
    case 14: {
      const version14 = ProjectV14Schema.parse(input);
      project = ProjectSchema.parse({
        ...version14,
        schemaVersion: PROJECT_SCHEMA_VERSION,
      });
      break;
    }
    case 15:
      project = migrateVersion15(input);
      break;
    case 16: {
      const version16 = ProjectV16Schema.parse(input);
      project = ProjectSchema.parse({
        ...version16,
        schemaVersion: PROJECT_SCHEMA_VERSION,
      });
      break;
    }
    case 17: {
      const version17 = ProjectV17Schema.parse(input);
      project = ProjectSchema.parse({
        ...version17,
        schemaVersion: PROJECT_SCHEMA_VERSION,
      });
      break;
    }
    case 18:
      // Envelope-only upgrade: no speaker defaults, styling or content rewrite.
      return ProjectSchema.parse({
        ...ProjectV18Schema.parse(input),
        schemaVersion: PROJECT_SCHEMA_VERSION,
      });
    case 19:
      return ProjectSchema.parse({ ...ProjectV19Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 20:
      return ProjectSchema.parse({ ...ProjectV20Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 21:
      return ProjectSchema.parse({ ...ProjectV21Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 22:
      return ProjectSchema.parse({ ...ProjectV22Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 23:
      return ProjectSchema.parse({ ...ProjectV23Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 24:
      return ProjectSchema.parse({ ...ProjectV24Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 25:
      return ProjectSchema.parse({ ...ProjectV25Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 26:
      return ProjectSchema.parse({ ...ProjectV26Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 27:
      return ProjectSchema.parse({ ...ProjectV27Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 28:
      return ProjectSchema.parse({ ...ProjectV28Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 29:
      return ProjectSchema.parse({ ...ProjectV29Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 30:
      return ProjectSchema.parse({ ...ProjectV30Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 31:
      return ProjectSchema.parse({ ...ProjectV31Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 32:
      return ProjectSchema.parse({ ...ProjectV32Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 33:
      return ProjectSchema.parse({ ...ProjectV33Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 34:
      return ProjectSchema.parse({ ...ProjectV34Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 35:
      return ProjectSchema.parse({ ...ProjectV35Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 36:
      return ProjectSchema.parse({ ...ProjectV36Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 37:
      return ProjectSchema.parse({ ...ProjectV37Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 38:
      return ProjectSchema.parse({ ...ProjectV38Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 39:
      return ProjectSchema.parse({ ...ProjectV39Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 40:
      return ProjectSchema.parse({ ...ProjectV40Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 41:
      return ProjectSchema.parse({ ...ProjectV41Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 42:
      return ProjectSchema.parse({ ...ProjectV42Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 43:
      return ProjectSchema.parse({ ...ProjectV43Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 44:
      return upgradeV44Project(ProjectV44Schema.parse(input));
    case 45:
      return ProjectSchema.parse({ ...ProjectV45Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 46:
      return ProjectSchema.parse({ ...ProjectV46Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 47:
      // v47 has no named Shot templates yet; the optional array stays absent.
      return ProjectSchema.parse({ ...ProjectV47Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 48:
      // v48 predates the #1522 NLA blend fields, which are optional per event.
      return ProjectSchema.parse({ ...ProjectV48Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 49:
      // v49 predates #1532 Bone tracks, which are optional per layered action.
      return ProjectSchema.parse({ ...ProjectV49Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case 50:
      // v50 predates #1536 Bone entries in stored body poses, which are optional.
      return ProjectSchema.parse({ ...ProjectV50Schema.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION });
    case PROJECT_SCHEMA_VERSION:
      // Current projects are validated without an implicit compatibility rewrite.
      project = ProjectSchema.parse(input);
      return project;
    case 10: {
      const version10 = ProjectV10Schema.parse(input);
      project = migrateImageAuthorMetadata({
        ...version10,
        schemaVersion: PROJECT_SCHEMA_VERSION,
        characters: version10.characters.map((character) =>
          character.mode === 'composite'
            ? {
                ...character,
                facePlacement: {
                  ...character.facePlacement,
                  rotationDeg: 0,
                  flipX: false,
                },
                ...(character.head
                  ? {
                      head: {
                        ...character.head,
                        placement: {
                          ...character.head.placement,
                          rotationDeg: 0,
                          flipX: false,
                        },
                      },
                    }
                  : {}),
              }
            : character,
        ),
      });
      break;
    }
    case 11: {
      const version11 = ProjectV11Schema.parse(input);
      project = migrateImageAuthorMetadata({
        ...version11,
        schemaVersion: PROJECT_SCHEMA_VERSION,
        characters: version11.characters.map((character) =>
          character.mode === 'composite'
            ? {
                ...character,
                bodyPlacement: { offsetX: 0, offsetY: 0, scale: 1 },
              }
            : character,
        ),
      });
      break;
    }
    default:
      throw new UnsupportedSchemaVersionError(version);
  }
  return normalizeHistoricalSubtitleBackground(project);
}

/**
 * Resolves the `schemaVersion === 1` collision between the formal v1 envelope
 * and the legacy probe v1 envelope. A formal v1 project is migrated through
 * the shared formal transform; a legacy probe v1 project is migrated through
 * `migrateLegacyProject`. An envelope that claims v1 but matches neither shape
 * is rejected as ambiguous/corrupt instead of silently guessing a path.
 */
function upgradeV44Project(input: z.infer<typeof ProjectV44Schema>): Project {
  return ProjectSchema.parse({
    ...input,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    shots: input.shots.map((shot) => {
      const layersById = new Map(shot.layers.map((layer) => [layer.id, layer]));
      return {
        ...shot,
        layers: shot.layers.map((layer) => {
          const attachment = layer.parentAttachment;
          if (!attachment || attachment.target.kind !== 'graphic-node' || !layer.parentLayerId) {
            return layer;
          }
          const owner = layersById.get(layer.parentLayerId);
          if (!owner || owner.source.kind !== 'animation') return layer;
          const animationId = owner.source.animationId;
          const definition = input.animations.find(({ id }) => id === animationId);
          if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) return layer;
          const proven = resolveLegacyGraphicAttachmentIdentityPath(definition.structure, attachment.target.nodePath);
          if (!proven) return layer;
          return {
            ...layer,
            parentAttachment: {
              ...attachment,
              target: { kind: 'graphic-node' as const, identityPath: [...proven] },
            },
          };
        }),
      };
    }),
  });
}

function migrateVersion1(input: unknown): Project {
  const formal = ProjectV1Schema.safeParse(input);
  if (formal.success) {
    return migrateImageAuthorMetadata(migrateFormalProject(input));
  }
  const probe = LegacyProbeProjectV1Schema.safeParse(input);
  if (probe.success) {
    return migrateLegacyProject(probe.data);
  }
  return migrateImageAuthorMetadata(migrateFormalProject(input));
}
