// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import demo from '../../demo-project/project-v1.example.json';
import { evaluateShotAtTime, migrateProject, ProjectSchema, projectShotDialogueVisual } from '../../src/domain';
import { buildEditorTemporalCanvasModel } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { evaluateSubtitleAtTime } from '../../src/shared/preview/subtitle-engine';
import { registerRegressionCleanup } from './canvas-temporal-preview-fixtures';

registerRegressionCleanup();

describe("Shared camera-draft time for dialogue and subtitles", () => {
  describe('P2-03 (#1398): camera curve draft unified preview time across subtitle & dialogue projection', () => {
    it('evaluates subtitle cue and dialogue projection at the same curve-draft sample time across speaker boundaries without moving the playhead', () => {
      const base = migrateProject(structuredClone(demo));
      const shot0 = base.shots[0]!;
      const charA = base.characters[0]!;
      const charALayer = shot0.layers.find(
        (l) => l.source.kind === 'character' && l.source.characterId === charA.id,
      )!;
      const charBId = randomUUID();
      const charBVoiceId = randomUUID();
      const charBLayerId = randomUUID();
      const dlgAId = randomUUID();
      const dlgBId = randomUUID();
      const audioAId = randomUUID();
      const audioBId = randomUUID();
      const baseAudioAsset = base.assets.find((a) => a.kind === 'audio')!;
      const exprAssetId = charA.expressions?.find((e) => e.id === charA.defaultExpressionId)?.assetId;
      const baseImageAsset =
        base.assets.find((a) => a.kind === 'image' && a.id !== exprAssetId) ??
        base.assets.find((a) => a.kind === 'image')!;
      const baseVoice = base.voiceProfiles.find((vp) => vp.id === charA.defaultVoiceProfileId)!;
      const project = ProjectSchema.parse({
        ...base,
        characters: [
          {
            ...charA,
            mouthOpenAssetId: baseImageAsset.id,
          },
          {
            ...charA,
            id: charBId,
            name: '角色B',
            defaultVoiceProfileId: charBVoiceId,
            mouthOpenAssetId: baseImageAsset.id,
          },
        ],
        voiceProfiles: [
          ...base.voiceProfiles,
          {
            ...baseVoice,
            id: charBVoiceId,
            characterId: charBId,
            name: '角色B声音',
          },
        ],
        shots: [
          {
            ...shot0,
            durationMs: 2_000,
            audioClips: [
              {
                id: audioAId,
                name: '台词A音频',
                role: 'dialogue',
                assetId: baseAudioAsset.id,
                startMs: 0,
                endMs: 500,
                volume: 1,
              },
              {
                id: audioBId,
                name: '台词B音频',
                role: 'dialogue',
                assetId: baseAudioAsset.id,
                startMs: 500,
                endMs: 1_200,
                volume: 1,
              },
            ],
            timelineEvents: [],
            layers: [
              ...shot0.layers,
              {
                ...charALayer,
                id: charBLayerId,
                name: '角色B图层',
                zIndex: 10,
                x: 1_300,
                source: {
                  kind: 'character',
                  characterId: charBId,
                  expressionId: charA.defaultExpressionId ?? charA.expressions?.[0]?.id ?? '',
                },
              },
            ],
            dialogues: [
              {
                id: dlgAId,
                characterId: charA.id,
                voiceProfileId: charA.defaultVoiceProfileId,
                audioClipId: audioAId,
                text: '第一句台词A',
                startMs: 0,
                endMs: 500,
                subtitleStyleId: shot0.defaultSubtitleStyleId,
              },
              {
                id: dlgBId,
                characterId: charBId,
                voiceProfileId: charBVoiceId,
                audioClipId: audioBId,
                text: '第二句台词B',
                startMs: 500,
                endMs: 1_200,
                subtitleStyleId: shot0.defaultSubtitleStyleId,
              },
            ],
          },
        ],
      });

      const shot = project.shots[0]!;
      const cues = buildDialogueSubtitleCues(shot.dialogues);
      // Playhead is at 80ms (Speaker A open phase), while camera curve draft previews at 580ms (Speaker B open phase)
      const playheadCue = evaluateSubtitleAtTime(cues, 80);
      const draftCue = evaluateSubtitleAtTime(cues, 580);
      expect(playheadCue?.id).toBe(dlgAId);
      expect(draftCue?.id).toBe(dlgBId);

      const canvasModelAtDraft = buildEditorTemporalCanvasModel({
        project,
        shot,
        currentTimeMs: 580,
        cameraViewActive: true,
        activeDialogueId: draftCue?.id ?? null,
        readyAssetIds: new Set(),
        previousVisuals: new Map(),
      });
      const formalAtDraft = projectShotDialogueVisual(
        project,
        shot,
        evaluateShotAtTime(shot, 580, project),
        draftCue?.id ?? null,
      );
      expect(canvasModelAtDraft.evaluatedShot).toEqual(formalAtDraft);
      // Verify Speaker B (not Speaker A) receives dialogue projection at 580ms
      const layerA = canvasModelAtDraft.evaluatedShot.layers.find((l) => l.id === charALayer.id)!;
      const layerB = canvasModelAtDraft.evaluatedShot.layers.find((l) => l.id === charBLayerId)!;
      expect(layerA.mouthOverrideAssetId).toBeNull();
      expect(layerB.mouthOverrideAssetId).toBe(baseImageAsset.id);

      // Contrast with stale playheadCue (bug before P2-03): Speaker B would NOT receive mouth override
      const staleModel = buildEditorTemporalCanvasModel({
        project,
        shot,
        currentTimeMs: 580,
        cameraViewActive: true,
        activeDialogueId: playheadCue?.id ?? null,
        readyAssetIds: new Set(),
        previousVisuals: new Map(),
      });
      expect(staleModel.evaluatedShot.layers.find((l) => l.id === charBLayerId)!.mouthOverrideAssetId).toBeNull();
    });
  });
});
