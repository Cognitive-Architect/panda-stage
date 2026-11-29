import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CharacterService,
  CharacterServiceError,
  migrateProject,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  scanAssetReferences,
  scanCharacterReferences,
  ShotService,
  ShotServiceError,
  ShotSchema,
  type Project,
  type Shot,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { ShotEditor } from '../../src/renderer/features/shots/ShotEditor';
import { ShotQuickActions } from '../../src/renderer/features/shots/ShotQuickActions';
import { ShotTemplateDialog } from '../../src/renderer/features/shots/ShotTemplateDialog';
import { buildProject, IDS } from './domain/testProject';

const AUDIO_ASSET_DIALOGUE = '10000000-0000-4000-8000-0000000000a1';
const AUDIO_ASSET_BGM = '10000000-0000-4000-8000-0000000000a2';
const AUDIO_ASSET_SFX = '10000000-0000-4000-8000-0000000000a3';
const DIALOGUE_ID = '90000000-0000-4000-8000-000000000001';
const DIALOGUE_AUDIO_ID = '90000000-0000-4000-8000-000000000002';
const BGM_ID = '90000000-0000-4000-8000-000000000003';
const SFX_ID = '90000000-0000-4000-8000-000000000004';
const EXPRESSION_EVENT_ID = '90000000-0000-4000-8000-000000000005';
const CAMERA_OVERRIDE_ID = '90000000-0000-4000-8000-000000000006';

function sequentialIds(prefix = '9'): () => string {
  let counter = 0;
  return () =>
    `${prefix}0000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
}

function fixedNow(): Date {
  return new Date('2026-11-29T00:00:00.000Z');
}

function audioAsset(id: string, name: string, durationMs: number) {
  return {
    id,
    kind: 'audio' as const,
    name,
    relativePath: `${name}.mp3`,
    mimeType: 'audio/mpeg',
    durationMs,
  };
}

/**
 * A shot with dialogues, dialogue/BGM/SFX audio, an independent expression
 * event, parenting, and a manual camera with an override interval. It exercises
 * every retention and remapping rule a named template must honor.
 */
function templateReadyProject(): Project {
  const base = buildProject();
  const shot = base.shots[0]!;
  const enrichedShot: Shot = {
    ...shot,
    durationMs: 4_000,
    dialogues: [
      {
        id: DIALOGUE_ID,
        characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile,
        text: '开场白',
        startMs: 500,
        endMs: 1_500,
        audioClipId: DIALOGUE_AUDIO_ID,
        subtitleStyleId: IDS.subtitle,
      },
    ],
    audioClips: [
      {
        id: DIALOGUE_AUDIO_ID,
        name: '对白音频',
        assetId: AUDIO_ASSET_DIALOGUE,
        role: 'dialogue',
        startMs: 500,
        endMs: 1_500,
        offsetMs: 0,
        volume: 1,
      },
      {
        id: BGM_ID,
        name: 'BGM',
        assetId: AUDIO_ASSET_BGM,
        role: 'bgm',
        startMs: 0,
        endMs: 4_000,
        offsetMs: 0,
        volume: 1,
      },
      {
        id: SFX_ID,
        name: '音效',
        assetId: AUDIO_ASSET_SFX,
        role: 'sfx',
        startMs: 2_000,
        endMs: 2_500,
        offsetMs: 0,
        volume: 1,
      },
    ],
    timelineEvents: [
      {
        id: EXPRESSION_EVENT_ID,
        type: 'expression',
        layerId: IDS.layerChar,
        startMs: 2_000,
        endMs: 2_000,
        expressionId: IDS.expressionAngry,
      },
    ],
    layers: shot.layers.map((layer) =>
      layer.id === IDS.layerChar
        ? {
            ...layer,
            parentLayerId: IDS.layerAsset,
            parentKeys: [
              { timeMs: 0, parentLayerId: IDS.layerAsset },
              { timeMs: 3_000, parentLayerId: null },
            ],
          }
        : layer,
    ),
    camera: {
      mode: 'manual',
      keys: [
        {
          timeMs: 0,
          centerX: 960,
          centerY: 540,
          zoom: 1.2,
          rotationDeg: 0,
          interpolationToNext: 'linear',
        },
      ],
      overrides: [
        {
          id: CAMERA_OVERRIDE_ID,
          startMs: 1_000,
          endMs: 2_000,
          blendInMs: 200,
          blendOutMs: 200,
        },
      ],
    },
  };
  return ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      audioAsset(AUDIO_ASSET_DIALOGUE, 'dialogue', 4_000),
      audioAsset(AUDIO_ASSET_BGM, 'bgm', 4_000),
      audioAsset(AUDIO_ASSET_SFX, 'sfx', 4_000),
    ],
    shots: [enrichedShot],
  });
}

function collectShotEntityIds(shot: Shot): Set<string> {
  return new Set([
    shot.id,
    ...shot.layers.map((layer) => layer.id),
    ...shot.audioClips.map((clip) => clip.id),
    ...shot.dialogues.map((dialogue) => dialogue.id),
    ...shot.timelineEvents.map((event) => event.id),
    ...(shot.camera?.overrides?.map((override) => override.id) ?? []),
  ]);
}

function saveTemplate(
  service: ShotService,
  project: Project,
  includeNonDialogueAudio = false,
): Project {
  return service.saveShotTemplate(project, project.shots[0]!.id, {
    name: '开场模板',
    includeNonDialogueAudio,
  });
}

describe('named in-project Shot templates (#1442)', () => {
  it('saves a structure-only snapshot with fresh identities and without dialogues or dialogue audio', () => {
    const service = new ShotService({
      createId: sequentialIds(),
      now: fixedNow,
    });
    const project = templateReadyProject();
    const saved = saveTemplate(service, project);

    const template = saved.shotTemplates![0]!;
    expect(template.name).toBe('开场模板');
    expect(template.includeNonDialogueAudio).toBe(false);
    expect(template.createdAt).toBe('2026-11-29T00:00:00.000Z');
    // Structure and camera survive; dialogue content does not.
    expect(template.snapshot.layers).toHaveLength(project.shots[0]!.layers.length);
    expect(template.snapshot.audioClips).toEqual([]);
    expect(template.snapshot.timelineEvents.map((event) => event.id)).toHaveLength(1);
    expect(template.snapshot.camera?.overrides).toHaveLength(1);
    expect(template.snapshot).not.toHaveProperty('dialogues');
    expect(template.snapshot.durationMs).toBe(4_000);

    // Snapshot identities are independent of the source Shot.
    const sourceIds = collectShotEntityIds(project.shots[0]!);
    expect(sourceIds.has(template.snapshot.layers[0]!.id)).toBe(false);
    expect(sourceIds.has(template.snapshot.camera?.overrides?.[0]?.id ?? '')).toBe(false);
    // Parenting inside the snapshot is remapped to the snapshot's own layers.
    const snapshotChar = template.snapshot.layers.find(
      (layer) => layer.id !== IDS.layerChar && layer.source.kind === 'character',
    )!;
    const snapshotParent = template.snapshot.layers.find(
      (layer) => layer.name === '道具',
    )!;
    expect(snapshotChar.parentLayerId).toBe(snapshotParent.id);
    expect(snapshotChar.parentKeys?.[0]?.parentLayerId).toBe(snapshotParent.id);
    expect(snapshotChar.parentKeys?.[1]?.parentLayerId).toBeNull();

    // Saving never mutates the source Shot or shares its instance identity.
    expect(saved.shots).toEqual(project.shots);
    expect(saved.shotTemplates![0]!.snapshot.layers[0]!.id).not.toBe(
      project.shots[0]!.layers[0]!.id,
    );
  });

  it('keeps BGM/SFX only when explicitly retained and always drops dialogue audio', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const project = templateReadyProject();
    const saved = saveTemplate(service, project, true);
    const template = saved.shotTemplates![0]!;

    expect(template.includeNonDialogueAudio).toBe(true);
    expect(template.snapshot.audioClips.map((clip) => clip.role).sort()).toEqual([
      'bgm',
      'sfx',
    ]);
    expect(
      template.snapshot.audioClips.some((clip) => clip.role === 'dialogue'),
    ).toBe(false);
    expect(template.snapshot.audioClips[0]!.id).not.toBe(BGM_ID);
  });

  it('instantiates independent Shots with new IDs and shared project definitions', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const project = templateReadyProject();
    const withTemplate = saveTemplate(service, project);
    const templateId = withTemplate.shotTemplates![0]!.id;

    const first = service.createShotFromTemplate(withTemplate, templateId, {
      name: '模板镜头 A',
    });
    const second = service.createShotFromTemplate(first, templateId, {
      name: '模板镜头 B',
    });

    expect(second.shots).toHaveLength(3);
    const [source, shotA, shotB] = second.shots;
    // Definitions and media stay shared, not copied.
    expect(second.assets).toEqual(project.assets);
    expect(second.characters).toEqual(project.characters);
    expect(second.animations).toEqual(project.animations);

    const sourceIds = collectShotEntityIds(source!);
    const idsA = collectShotEntityIds(shotA!);
    const idsB = collectShotEntityIds(shotB!);
    for (const id of idsA) expect(sourceIds.has(id)).toBe(false);
    for (const id of idsB) {
      expect(sourceIds.has(id)).toBe(false);
      expect(idsA.has(id)).toBe(false);
    }
    expect(shotA!.dialogues).toEqual([]);
    expect(shotA!.audioClips).toEqual([]);
    expect(shotA!.durationMs).toBe(4_000);
    // Remapped parenting and camera override survive the round trip.
    const charA = shotA!.layers.find((layer) => layer.name === '角色')!;
    const propA = shotA!.layers.find((layer) => layer.name === '道具')!;
    expect(charA.parentLayerId).toBe(propA.id);
    expect(charA.parentKeys?.[0]?.parentLayerId).toBe(propA.id);
    expect(shotA!.camera?.overrides?.[0]?.id).toBeDefined();
    expect(shotA!.camera?.overrides?.[0]?.id).not.toBe(CAMERA_OVERRIDE_ID);
    // A fresh instance accepts new dialogue authoring again.
    const withDialogue = ShotSchema.parse({
      ...shotA!,
      dialogues: [
        {
          id: '90000000-0000-4000-8000-0000000000b1',
          speakerType: 'narrator',
          subtitleStyleId: IDS.subtitle,
          startMs: 0,
          endMs: 800,
          text: '模板实例新对白',
        },
      ],
    });
    expect(withDialogue.dialogues[0]!.text).toBe('模板实例新对白');
    expect(ProjectSchema.parse(second)).toEqual(second);
  });

  it('editing or deleting the source Shot and deleting the template leaves instances intact', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const project = templateReadyProject();
    const withTemplate = saveTemplate(service, project);
    const templateId = withTemplate.shotTemplates![0]!.id;
    const withInstance = service.createShotFromTemplate(withTemplate, templateId, {
      name: '独立镜头',
    });

    const renamedSource = service.rename(withInstance, withInstance.shots[0]!.id, '源镜头改名');
    expect(renamedSource.shots[1]!.name).toBe('独立镜头');
    const withoutSource = service.remove(renamedSource, renamedSource.shots[0]!.id);
    expect(withoutSource.shots).toHaveLength(1);
    expect(withoutSource.shotTemplates).toHaveLength(1);

    const withoutTemplate = service.deleteShotTemplate(withoutSource, templateId);
    expect(withoutTemplate.shotTemplates).toEqual([]);
    expect(withoutTemplate.shots).toHaveLength(1);
    expect(ProjectSchema.parse(withoutTemplate)).toEqual(withoutTemplate);
    expect(withoutTemplate.shots[0]!.layers.length).toBeGreaterThan(0);
  });

  it('rejects duplicate names and out-of-range durations', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const project = templateReadyProject();
    const withTemplate = saveTemplate(service, project);
    const templateId = withTemplate.shotTemplates![0]!.id;

    expect(() =>
      service.saveShotTemplate(project, project.shots[0]!.id, { name: '开场模板' }),
    ).not.toThrow();
    expect(() =>
      service.saveShotTemplate(withTemplate, project.shots[0]!.id, {
        name: '开场模板',
      }),
    ).toThrowError(ShotServiceError);
    expect(() =>
      service.createShotFromTemplate(withTemplate, templateId, {
        name: withTemplate.shots[0]!.name,
      }),
    ).toThrowError(ShotServiceError);
    expect(() =>
      service.createShotFromTemplate(withTemplate, templateId, {
        name: '太短',
        durationMs: 1_000,
      }),
    ).toThrowError(ShotServiceError);
    expect(() => service.deleteShotTemplate(withTemplate, IDS.animation)).toThrowError(
      ShotServiceError,
    );

    const renamed = service.renameShotTemplate(withTemplate, templateId, '改名的模板');
    expect(renamed.shotTemplates![0]!.name).toBe('改名的模板');
    expect(renamed.shots).toEqual(withTemplate.shots);
  });

  it('round-trips templates through JSON and migrates v47 projects without templates', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const withTemplate = saveTemplate(service, templateReadyProject());
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(withTemplate)));
    expect(reopened).toEqual(withTemplate);
    expect(reopened.shotTemplates).toHaveLength(1);

    const v47Body: Record<string, unknown> = { ...withTemplate };
    delete v47Body.shotTemplates;
    const migrated = migrateProject({ ...v47Body, schemaVersion: 47 });
    expect(migrated.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(migrated.shotTemplates).toBeUndefined();
    expect(migrated.shots).toEqual(withTemplate.shots);
    expect(new ShotService().duplicate(migrated, migrated.shots[0]!.id).shots).toHaveLength(2);
  });

  it('protects project definitions referenced only by a template', () => {
    const service = new ShotService({ createId: sequentialIds(), now: fixedNow });
    const withTemplate = saveTemplate(service, templateReadyProject());
    const templateOnly = service.remove(withTemplate, withTemplate.shots[0]!.id);

    const characterReferences = scanCharacterReferences(templateOnly, IDS.character);
    expect(characterReferences.some((reference) =>
      reference.kind === 'shot-template-character',
    )).toBe(true);
    expect(() =>
      new CharacterService().deleteCharacter(templateOnly, IDS.character),
    ).toThrowError(CharacterServiceError);

    const assetReferences = scanAssetReferences(templateOnly, IDS.assetBg);
    expect(assetReferences.some((reference) =>
      reference.kind === 'shot-template-layer',
    )).toBe(true);
    expect(() =>
      ProjectSchema.parse({
        ...templateOnly,
        characters: [],
        voiceProfiles: [],
        assets: templateOnly.assets.filter((asset) => asset.id !== IDS.assetBg),
      }),
    ).toThrow();
  });

  it('records template save and instantiation as single Undo/Redo entries and selects the new Shot', () => {
    const editor = new EditorProjectStore();
    const store = new ShotStore(
      editor,
      new ShotService({ createId: sequentialIds(), now: fixedNow }),
    );
    const project = templateReadyProject();
    editor.open('D:\\template.pandastage', project);
    const sourceShotId = project.shots[0]!.id;
    const revisionBefore = editor.getSnapshot()!.revision;

    store.saveShotTemplate(sourceShotId, '开场模板');
    expect(editor.getSnapshot()).toMatchObject({
      dirty: true,
      revision: revisionBefore + 1,
    });
    const templateId = editor.getSnapshot()!.project.shotTemplates![0]!.id;
    expect(templateId).toBeDefined();

    store.createFromTemplate(templateId, '模板镜头');
    expect(editor.getSnapshot()!.revision).toBe(revisionBefore + 2);
    expect(store.getCurrentShotId()).toBe(
      editor.getSnapshot()!.project.shots.at(-1)!.id,
    );

    editor.undo();
    expect(editor.getSnapshot()!.project.shots).toHaveLength(1);
    expect(editor.getSnapshot()!.project.shotTemplates).toHaveLength(1);
    editor.undo();
    expect(editor.getSnapshot()!.project.shotTemplates ?? []).toEqual([]);
    expect(editor.getSnapshot()!.project).toEqual(project);
    editor.redo();
    editor.redo();
    expect(editor.getSnapshot()!.project.shots).toHaveLength(2);
    store.dispose();
  });

  it('exposes template actions and dialog copy in the Shot UI', () => {
    const project = templateReadyProject();
    const template = new ShotService({
      createId: sequentialIds(),
      now: fixedNow,
    }).saveShotTemplate(project, project.shots[0]!.id, { name: '开场模板' })
      .shotTemplates![0]!;

    const editorMarkup = renderToStaticMarkup(
      createElement(ShotEditor, {
        index: 0,
        onDuplicate: () => undefined,
        onCreateFromTemplate: () => undefined,
        onRemove: () => undefined,
        onRename: () => undefined,
        onSaveTemplate: () => undefined,
        onSetDuration: () => undefined,
        project,
        shot: project.shots[0]!,
      }),
    );
    expect(editorMarkup).toContain('data-testid="shot-save-template-button"');
    expect(editorMarkup).toContain('data-testid="shot-create-from-template-button"');
    expect(editorMarkup).toContain('存为模板');

    const quickMarkup = renderToStaticMarkup(
      createElement(ShotQuickActions, {
        index: 0,
        onDuplicate: () => undefined,
        onCreateFromTemplate: () => undefined,
        onRemove: () => undefined,
        onRename: () => undefined,
        onSaveTemplate: () => undefined,
        onSetDuration: () => undefined,
        shot: project.shots[0]!,
      }),
    );
    expect(quickMarkup).toContain('data-testid="shot-quick-save-template"');
    expect(quickMarkup).toContain('data-testid="shot-quick-create-from-template"');

    const saveMarkup = renderToStaticMarkup(
      createElement(ShotTemplateDialog, {
        mode: 'save',
        onClose: () => undefined,
        onCreate: () => null,
        onDelete: () => null,
        onSave: () => null,
        shot: project.shots[0]!,
        templates: [],
      }),
    );
    expect(saveMarkup).toContain('保存为镜头模板');
    expect(saveMarkup).toContain('data-testid="shot-template-name-input"');
    expect(saveMarkup).toContain('data-testid="shot-template-keep-audio"');

    const createMarkup = renderToStaticMarkup(
      createElement(ShotTemplateDialog, {
        mode: 'create',
        onClose: () => undefined,
        onCreate: () => null,
        onDelete: () => null,
        onOpenCrossProjectImport: () => undefined,
        onSave: () => null,
        shot: project.shots[0]!,
        templates: [template],
      }),
    );
    expect(createMarkup).toContain('从镜头模板新建');
    expect(createMarkup).toContain(`data-testid="shot-template-option-${template.id}"`);
    expect(createMarkup).toContain(`data-testid="shot-template-delete-${template.id}"`);
    expect(createMarkup).toContain('data-testid="shot-template-new-shot-name"');
    expect(createMarkup).toContain('data-testid="shot-template-import-cross-project"');
  });
});
