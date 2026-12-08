import { describe, expect, it } from 'vitest';
import {
  AutoSubtitleAudioService,
  ProjectSchema,
  type AudioAsset,
  type Project,
} from '../../src/domain';
import { AssetDeleteResponseSchema } from '../../src/shared/asset-delete-api';
import { IDS, buildProject } from './domain/testProject';

const AUDIO_A = 'ff149400-0000-4000-8000-000000000001';
const AUDIO_B = 'ff149400-0000-4000-8000-000000000002';
const CLIP_A = 'ff149400-0000-4000-8000-000000000003';
const CLIP_B = 'ff149400-0000-4000-8000-000000000004';
const DIALOGUE_A = 'ff149400-0000-4000-8000-000000000005';
const DIALOGUE_B = 'ff149400-0000-4000-8000-000000000006';

function makeAudioAsset(id: string, name: string): AudioAsset {
  return {
    id,
    kind: 'audio',
    name,
    relativePath: `assets/audio/${name}.wav`,
    mimeType: 'audio/wav',
    sha256: id.replaceAll('-', '').padEnd(64, 'a').slice(0, 64),
    durationMs: 1_000,
  };
}

function buildReorderProject(): Project {
  const base = buildProject();
  return ProjectSchema.parse({
    ...base,
    assets: [...base.assets, makeAudioAsset(AUDIO_A, 'a'), makeAudioAsset(AUDIO_B, 'b')],
    shots: [
      {
        ...base.shots[0]!,
        durationMs: 4_000,
        dialogues: [
          {
            id: DIALOGUE_A,
            speakerType: 'narrator',
            audioClipId: CLIP_A,
            subtitleStyleId: IDS.subtitle,
            startMs: 0,
            endMs: 1_000,
            text: '第一句',
          },
          {
            id: DIALOGUE_B,
            speakerType: 'narrator',
            audioClipId: CLIP_B,
            subtitleStyleId: IDS.subtitle,
            startMs: 1_000,
            endMs: 2_000,
            text: '第二句',
          },
        ],
        audioClips: [
          {
            id: CLIP_A,
            name: 'a',
            assetId: AUDIO_A,
            role: 'dialogue',
            startMs: 0,
            endMs: 1_000,
            offsetMs: 0,
            volume: 1,
          },
          {
            id: CLIP_B,
            name: 'b',
            assetId: AUDIO_B,
            role: 'dialogue',
            startMs: 1_000,
            endMs: 2_000,
            offsetMs: 0,
            volume: 1,
          },
        ],
      },
    ],
  });
}

describe('final cross fixes (#1494)', () => {
  it('previews and commits an in-place swap of two existing voiced dialogues', () => {
    const project = buildReorderProject();
    const service = new AutoSubtitleAudioService();
    const input = {
      shotId: IDS.shot,
      startMs: 0,
      rows: [
        {
          draftRowId: 'row-b',
          sourceLineNumber: 1,
          text: '第二句',
          speakerType: 'narrator' as const,
          existingDialogueId: DIALOGUE_B,
          audioAssetId: AUDIO_B,
          sourceStartMs: 0,
          sourceEndMs: 1_000,
        },
        {
          draftRowId: 'row-a',
          sourceLineNumber: 2,
          text: '第一句',
          speakerType: 'narrator' as const,
          existingDialogueId: DIALOGUE_A,
          audioAssetId: AUDIO_A,
          sourceStartMs: 0,
          sourceEndMs: 1_000,
        },
      ],
    };
    const plan = service.plan(project, input);
    expect(plan.blockers).toEqual([]);
    expect(plan.ready).toBe(true);
    expect(plan.rows.map((row) => row.existingDialogueId)).toEqual([
      DIALOGUE_B,
      DIALOGUE_A,
    ]);
    expect(plan.rows.map((row) => row.startMs)).toEqual([0, 1_000]);

    const applied = service.apply(project, input);
    const shot = applied.project.shots[0]!;
    expect(shot.dialogues.find((dialogue) => dialogue.id === DIALOGUE_B)).toMatchObject({
      startMs: 0,
      endMs: 1_000,
      audioClipId: CLIP_B,
    });
    expect(shot.dialogues.find((dialogue) => dialogue.id === DIALOGUE_A)).toMatchObject({
      startMs: 1_000,
      endMs: 2_000,
      audioClipId: CLIP_A,
    });
    expect(applied.dialogueIds).toEqual([DIALOGUE_B, DIALOGUE_A]);
    expect(ProjectSchema.parse(applied.project)).toEqual(applied.project);
  });

  it('preserves legal bound mouth poses across an in-place dialogue swap', () => {
    const base = buildProject();
    const character = base.characters[0]!;
    const restPoseId = 'ff149700-0000-4000-8000-000000000001';
    const openPoseId = 'ff149700-0000-4000-8000-000000000002';
    const manualPoseId = 'ff149700-0000-4000-8000-000000000003';
    const generatedPoseId = 'ff149700-0000-4000-8000-000000000004';
    const generationId = 'ff149700-0000-4000-8000-000000000005';
    const project = ProjectSchema.parse({
      ...base,
      assets: [
        ...base.assets,
        makeAudioAsset(AUDIO_A, 'a'),
        makeAudioAsset(AUDIO_B, 'b'),
      ],
      characters: [
        {
          ...character,
          mouthPoseSet: {
            restPoseId,
            driveMode: 'mouth-poses',
            poses: [
              {
                id: restPoseId,
                name: '闭嘴',
                source: { kind: 'image', assetId: IDS.assetChar },
                target: { kind: 'face' },
              },
              {
                id: openPoseId,
                name: '张嘴',
                source: { kind: 'image', assetId: IDS.assetChar },
                target: { kind: 'face' },
              },
            ],
            analyzerMapping: {
              rest: restPoseId,
              closed: restPoseId,
              open: openPoseId,
              wide: openPoseId,
              round: openPoseId,
            },
          },
        },
      ],
      shots: [
        {
          ...base.shots[0]!,
          durationMs: 4_000,
          dialogues: [
            {
              id: DIALOGUE_A,
              characterId: IDS.character,
              voiceProfileId: IDS.voiceProfile,
              audioClipId: CLIP_A,
              subtitleStyleId: IDS.subtitle,
              startMs: 0,
              endMs: 1_000,
              text: '第一句',
            },
            {
              id: DIALOGUE_B,
              characterId: IDS.character,
              voiceProfileId: IDS.voiceProfile,
              audioClipId: CLIP_B,
              subtitleStyleId: IDS.subtitle,
              startMs: 1_000,
              endMs: 2_000,
              text: '第二句',
            },
          ],
          audioClips: [
            {
              id: CLIP_A,
              name: 'a',
              assetId: AUDIO_A,
              role: 'dialogue',
              startMs: 0,
              endMs: 1_000,
              offsetMs: 0,
              volume: 1,
            },
            {
              id: CLIP_B,
              name: 'b',
              assetId: AUDIO_B,
              role: 'dialogue',
              startMs: 1_000,
              endMs: 2_000,
              offsetMs: 0,
              volume: 1,
            },
          ],
          timelineEvents: [
            {
              id: manualPoseId,
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 100,
              endMs: 400,
              origin: 'manual',
              poseId: restPoseId,
              dialogueId: DIALOGUE_A,
            },
            {
              id: generatedPoseId,
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 1_100,
              endMs: 1_400,
              origin: 'generated',
              generationId,
              poseId: openPoseId,
              dialogueId: DIALOGUE_B,
            },
          ],
        },
      ],
    });
    const service = new AutoSubtitleAudioService();
    const input = {
      shotId: IDS.shot,
      startMs: 0,
      rows: [
        {
          draftRowId: 'row-b',
          sourceLineNumber: 1,
          text: '第二句',
          speakerType: 'character' as const,
          characterId: IDS.character,
          existingDialogueId: DIALOGUE_B,
          audioAssetId: AUDIO_B,
          sourceStartMs: 0,
          sourceEndMs: 1_000,
        },
        {
          draftRowId: 'row-a',
          sourceLineNumber: 2,
          text: '第一句',
          speakerType: 'character' as const,
          characterId: IDS.character,
          existingDialogueId: DIALOGUE_A,
          audioAssetId: AUDIO_A,
          sourceStartMs: 0,
          sourceEndMs: 1_000,
        },
      ],
    };
    const applied = service.apply(project, input);
    const shot = applied.project.shots[0]!;
    expect(
      shot.dialogues.find((dialogue) => dialogue.id === DIALOGUE_A),
    ).toMatchObject({ startMs: 1_000, endMs: 2_000, audioClipId: CLIP_A });
    expect(
      shot.dialogues.find((dialogue) => dialogue.id === DIALOGUE_B),
    ).toMatchObject({ startMs: 0, endMs: 1_000, audioClipId: CLIP_B });
    expect(shot.timelineEvents.find((event) => event.id === manualPoseId)).toMatchObject({
      startMs: 1_100,
      endMs: 1_400,
      poseId: restPoseId,
      dialogueId: DIALOGUE_A,
    });
    expect(
      shot.timelineEvents.find((event) => event.id === generatedPoseId),
    ).toMatchObject({
      startMs: 100,
      endMs: 400,
      poseId: openPoseId,
      dialogueId: DIALOGUE_B,
    });
  });

  it('reports duplicate existing-dialogue identity at preview and recovers after the row is fixed', () => {
    const project = buildReorderProject();
    const service = new AutoSubtitleAudioService();
    const rows = [
      {
        draftRowId: 'row-a',
        sourceLineNumber: 1,
        text: '第一句',
        speakerType: 'narrator' as const,
        existingDialogueId: DIALOGUE_A,
        audioAssetId: AUDIO_A,
        sourceStartMs: 0,
        sourceEndMs: 1_000,
      },
      {
        draftRowId: 'row-b',
        sourceLineNumber: 2,
        text: '第二句',
        speakerType: 'narrator' as const,
        existingDialogueId: DIALOGUE_A,
        audioAssetId: AUDIO_B,
        sourceStartMs: 0,
        sourceEndMs: 1_000,
      },
    ];
    const plan = service.plan(project, { shotId: IDS.shot, startMs: 0, rows });
    expect(plan.ready).toBe(false);
    expect(plan.blockers).toContainEqual(
      expect.objectContaining({
        code: 'DUPLICATE_DIALOGUE_IDENTITY',
        draftRowId: 'row-b',
        sourceLineNumber: 2,
        conflictDialogueId: DIALOGUE_A,
      }),
    );
    const fixed = service.plan(project, {
      shotId: IDS.shot,
      startMs: 0,
      rows: [rows[0]!, { ...rows[1]!, existingDialogueId: DIALOGUE_B }],
    });
    expect(fixed.blockers).toEqual([]);
    expect(fixed.ready).toBe(true);
  });

  it('accepts frozen Clip reference kinds in the asset-delete response contract', () => {
    const assetId = 'ff149400-0000-4000-8000-000000000007';
    const parsed = AssetDeleteResponseSchema.parse({
      ok: false,
      error: {
        code: 'ASSET_DELETE_REFERENCED',
        message: 'referenced',
        projectRoot: 'D:/x.pandastage',
        assetId,
        references: [
          {
            kind: 'shot-template-clip-visual',
            path: 'shotTemplates[0].snapshot.layers[0].shotMotion.adaptiveBasis!.parts[0].visualSource.assetId',
            label: '模板冻结视觉',
          },
          {
            kind: 'shot-clip-visual',
            path: 'shots[0].layers[0].shotMotion.adaptiveBasis!.parts[0].visualSource.assetId',
            label: '镜头冻结视觉',
          },
        ],
      },
    });
    expect(parsed.ok).toBe(false);
  });
});
