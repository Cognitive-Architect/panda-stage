import { asExpressionCharacter } from '../helpers/characterAssertions';
import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  migrateProject,
  indexProjectAssetReferences,
  scanAssetReferences,
  scanCharacterReferences,
  scanExpressionReferences,
} from '../../src/domain';
import exampleProject from '../../demo-project/project-v1.example.json';

const project = migrateProject(exampleProject);

describe('indexProjectAssetReferences', () => {
  it('preserves the authoritative scanner edge order, paths and labels for bulk readers', () => {
    const report = indexProjectAssetReferences(project);
    expect(indexProjectAssetReferences(project)).toBe(report);
    for (const { id } of project.assets) {
      expect(report.get(id) ?? []).toEqual(scanAssetReferences(project, id));
    }
    expect(report.has('f0000000-0000-4000-8000-000000000001')).toBe(false);
  });

  it('does not revisit an unchanged Shot, but invalidates changed inputs and moved positional paths', () => {
    const source = project.shots[0]!;
    let reads = 0;
    const unchanged = {
      ...source,
      get layers() { reads++; return source.layers; },
    };
    const sibling = {
      ...source, id: 'f0000000-0000-4000-8000-000000000002', name: 'Before',
      dialogues: [], audioClips: [], timelineEvents: [],
    };
    const indexed = { ...project, shots: [unchanged, sibling] };
    indexProjectAssetReferences(indexed);
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    const afterEdit = { ...indexed, shots: [unchanged, { ...sibling, name: 'After', layers: [] }] };
    const report = indexProjectAssetReferences(afterEdit);
    expect(reads).toBe(0);
    expect(report.get(project.assets[0]!.id)).toEqual([
      expect.objectContaining({ path: 'shots[0].layers[0].source.assetId' }),
    ]);
    const afterMove = { ...afterEdit, shots: [...afterEdit.shots].reverse() };
    expect(indexProjectAssetReferences(afterMove).get(project.assets[0]!.id)).toEqual([
      expect.objectContaining({ path: 'shots[1].layers[0].source.assetId' }),
    ]);
    expect(reads).toBeGreaterThan(0);
  });
});

describe('scanAssetReferences', () => {
  it('reports background, character, audio clip, and dialogue locations', () => {
    const background = scanAssetReferences(
      project,
      project.assets[0]!.id,
    );
    const character = scanAssetReferences(
      project,
      project.assets[1]!.id,
    );
    const audio = scanAssetReferences(
      project,
      project.assets[3]!.id,
    );

    expect(background).toEqual([
      expect.objectContaining({
        kind: 'shot-background',
        path: 'shots[0].layers[0].source.assetId',
        label: expect.stringContaining('Opening'),
      }),
    ]);
    expect(character.map((reference) => reference.kind)).toEqual([
      'character-base',
      'character-expression',
    ]);
    expect(character.map((reference) => reference.label).join(' ')).toContain(
      'Panda',
    );
    expect(audio.map((reference) => reference.kind)).toEqual([
      'audio-clip',
      'dialogue-audio',
    ]);
    expect(audio[1]?.label).toContain('每一个故事');
  });

  it('is deterministic, pure, and returns no reference for an unused asset ID', () => {
    const before = JSON.stringify(project);
    expect(
      scanAssetReferences(
        project,
        'f0000000-0000-4000-8000-000000000001',
      ),
    ).toEqual([]);
    expect(JSON.stringify(project)).toBe(before);
  });

  it('bounds human-readable dialogue labels for strict IPC responses', () => {
    const audioAssetId =
      '10000000-0000-4000-8000-000000000005';
    const longDialogue = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        dialogues: shot.dialogues.map((dialogue) => ({
          ...dialogue,
          text: '很长的对白 '.repeat(1_000),
        })),
      })),
    });

    const dialogueReference = scanAssetReferences(
      longDialogue,
      audioAssetId,
    ).find((reference) => reference.kind === 'dialogue-audio');

    expect(dialogueReference?.label).toContain('…');
    expect(dialogueReference!.label.length).toBeLessThanOrEqual(500);
  });
});

describe('character reference scans', () => {
  it('uses the shared scanner for character and expression deletion protection', () => {
    const character = asExpressionCharacter(project.characters[0]!);
    const expression = character.expressions[0]!;

    expect(
      scanCharacterReferences(project, character.id).map(
        (reference) => reference.kind,
      ),
    ).toEqual(['shot-layer-character', 'dialogue-character']);
    expect(
      scanExpressionReferences(
        project,
        character.id,
        expression.id,
      ).map((reference) => reference.kind),
    ).toEqual(['shot-layer-expression']);
  });

  it('reports a character mouth asset through the asset scanner', () => {
    const character = asExpressionCharacter(project.characters[0]!);
    const withMouth = ProjectSchema.parse({
      ...project,
      characters: project.characters.map((candidate) =>
        candidate.id === character.id
          ? {
              ...candidate,
              mouthOpenAssetId: project.assets[2]!.id,
            }
          : candidate,
      ),
    });

    expect(
      scanAssetReferences(withMouth, project.assets[2]!.id).map(
        (reference) => reference.kind,
      ),
    ).toContain('character-mouth');
  });
});
