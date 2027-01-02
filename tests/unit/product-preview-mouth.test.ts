import { readFileSync } from 'node:fs';
import { asExpressionCharacter } from '../helpers/characterAssertions';
import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  ProjectSchema,
  evaluateShotAtTime,
  mapProjectTime,
  migrateProject,
  resolveLayerVisualParts,
  upsertExpressionEventAtTime,
  upsertMouthCueEventAtTime,
  prepareSpeakerFocusCamera,
  evaluateSpeakerFocusCamera,
  type Project,
} from '../../src/domain';
import { evaluateSubtitleAtTime } from '../../src/shared/preview/subtitle-engine';
import {
  applyProductPreviewMouthFallback,
  buildProductPreviewCues,
  buildProductPreviewImagePlan,
  listProductPreviewAssetIds,
  projectProductPreviewDialogue,
  projectProductPreviewMouth,
} from '../../src/renderer/shell/productPreviewModel';
import { resolveProductPreviewAudio } from '../../src/renderer/shell/productPreviewAudio';
import { buildProject, IDS } from './domain/testProject';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';

it('selects the effective expression talking source and falls back to the common source after reopening', () => {
  const mouth = buildMouthProject();
  const graphic = graphicFaceProject();
  const service = new CharacterService();
  const playback = { mode: 'single frame' as const, firstFrame: 0, lastFrame: 0, restFrame: 2 };
  let project = ProjectSchema.parse({
    ...mouth,
    animations: graphic.animations,
    assets: [...mouth.assets.map((asset) => asset.id === AUDIO_ID ? { ...asset, sha256: 'b'.repeat(64) } : asset),
      ...graphic.assets.filter((asset) => !mouth.assets.some((entry) => entry.id === asset.id))],
  });
  project = service.setTalkingAnimation(project, IDS.character, FACE_GRAPHIC_ID, playback);
  project = service.setExpressionTalkingAnimation(project, IDS.character, IDS.expressionAngry, FACE_GRAPHIC_ID, {
    ...playback, firstFrame: 1, lastFrame: 1, restFrame: 3,
  });
  project = upsertExpressionEventAtTime(project, IDS.shot, IDS.layerChar, IDS.expressionAngry, 250);
  const reopened = migrateProject(JSON.parse(JSON.stringify(project)));
  const shot = reopened.shots[0]!;
  function face(current: Project, time: number, quiet = false) {
    const currentShot = current.shots[0]!;
    const silence = quiet ? { [AUDIO_ID]: { sha256: 'b'.repeat(64), intervals: [[400, 500] as [number, number]] } } : undefined;
    const projected = projectProductPreviewDialogue(current, currentShot, evaluateShotAtTime(currentShot, time, current), DIALOGUE_A_ID, silence);
    const exported = evaluateExportShotAtTime(current, currentShot, time, DIALOGUE_A_ID, silence);
    const display = (layers: typeof exported.layers) => resolveLayerVisualParts(current, currentShot,
      layers.find((layer) => layer.id === IDS.layerChar)!, time).activeFace?.visualSource;
    expect(display(projected.layers)).toEqual(display(exported.layers));
    return display(exported.layers);
  }
  expect(shot.layers).toEqual(mouth.shots[0]!.layers);
  expect(face(reopened, 100)).toMatchObject({ firstFrame: 0 });
  expect(face(reopened, 300)).toMatchObject({ firstFrame: 1 });
  const talkingShot = projectProductPreviewDialogue(reopened, shot, evaluateShotAtTime(shot, 300, reopened), DIALOGUE_A_ID);
  expect(buildProductPreviewImagePlan(reopened, shot, talkingShot).fallbackAssetIds).toContain(IDS.assetChar);
  const degraded = applyProductPreviewMouthFallback(reopened, shot, talkingShot, new Set([IDS.assetChar2]));
  const fallbackVisual = resolveLayerVisualParts(reopened, shot, degraded.layers.find((layer) => layer.id === IDS.layerChar)!,
    300, (assetId) => assetId === IDS.assetChar2);
  expect(fallbackVisual.activeFace?.visualSource).toMatchObject({ firstFrame: 0 });
  expect(face(reopened, 450, true)).toMatchObject({ firstFrame: 3 });
  expect(face(reopened, 950)).toMatchObject({ firstFrame: 3 });
  const missing = structuredClone(reopened);
  missing.characters[0]!.expressionTalkingSources![IDS.expressionAngry]!.animationId = '91000000-0000-4000-8000-000000009999';
  const fallback = migrateProject(JSON.parse(JSON.stringify(missing)));
  expect(face(fallback, 300)).toMatchObject({ firstFrame: 0 });
  expect(face(fallback, 450, true)).toMatchObject({ firstFrame: 2 });
  const manuallyOpen = upsertMouthCueEventAtTime(reopened, IDS.shot, IDS.layerChar, 'open', 500);
  const manualShot = manuallyOpen.shots[0]!;
  const manual = evaluateExportShotAtTime(manuallyOpen, manualShot, 550, DIALOGUE_A_ID);
  const manualLayer = manual.layers.find((layer) => layer.id === IDS.layerChar)!;
  expect(manualLayer.talkingAnimationElapsedMs).toBeUndefined();
  const visual = resolveLayerVisualParts(manuallyOpen, manualShot, manualLayer, 550);
  expect(visual.activeFace?.assetId).toBe(MOUTH_A_ID);
  const duplicate = structuredClone(reopened);
  const duplicateShot = duplicate.shots[0]!;
  duplicateShot.layers.push({ ...duplicateShot.layers.find((layer) => layer.id === IDS.layerChar)!,
    id: '60000000-0000-4000-8000-000000000099', zIndex: 8 });
  expect(evaluateExportShotAtTime(duplicate, duplicateShot, 300, DIALOGUE_A_ID).layers
    .filter((layer) => layer.talkingAnimationElapsedMs !== undefined)).toHaveLength(0);
});

const MOUTH_A_ID = '10000000-0000-4000-8000-000000000301';
const MOUTH_B_ID = '10000000-0000-4000-8000-000000000302';
const AUDIO_ID = '10000000-0000-4000-8000-000000000303';
const CLIP_A_ID = '70000000-0000-4000-8000-000000000301';
const CLIP_B_ID = '70000000-0000-4000-8000-000000000302';
const DIALOGUE_A_ID = '80000000-0000-4000-8000-000000000301';
const DIALOGUE_B_ID = '80000000-0000-4000-8000-000000000302';
const CHARACTER_B_ID = '20000000-0000-4000-8000-000000000004';
const EXPRESSION_B_ID = '20000000-0000-4000-8000-000000000005';
const VOICE_B_ID = '30000000-0000-4000-8000-000000000002';
const LAYER_B_ID = '60000000-0000-4000-8000-000000000004';

function imageAsset(id: string, name: string): Project['assets'][number] {
  return {
    id,
    kind: 'image',
    name,
    relativePath: `assets/${name}.png`,
    mimeType: 'image/png',
    width: 640,
    height: 640,
    usage: 'uncategorized',
    keywords: [],
  };
}

function buildMouthProject(twoCharacters = false): Project {
  const base = buildProject();
  return ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      imageAsset(MOUTH_A_ID, 'mouth-a'),
      ...(twoCharacters ? [imageAsset(MOUTH_B_ID, 'mouth-b')] : []),
      {
        id: AUDIO_ID,
        kind: 'audio',
        name: 'voice',
        relativePath: 'assets/voice.wav',
        mimeType: 'audio/wav',
        durationMs: 2_000,
      },
    ],
    characters: [
      ...base.characters.map((character) => ({
        ...character,
        mouthOpenAssetId: MOUTH_A_ID,
      })),
      ...(twoCharacters
        ? [
            {
              id: CHARACTER_B_ID,
              mode: 'single-image',
              name: 'character-b',
              baseAssetId: IDS.assetChar2,
              defaultVoiceProfileId: VOICE_B_ID,
              expressions: [
                {
                  id: EXPRESSION_B_ID,
                  name: 'normal-b',
                  assetId: IDS.assetChar2,
                },
              ],
              defaultExpressionId: EXPRESSION_B_ID,
              defaultScale: 1,
              defaultFlipX: false,
              mouthOpenAssetId: MOUTH_B_ID,
            },
          ]
        : []),
    ],
    voiceProfiles: [
      ...base.voiceProfiles,
      ...(twoCharacters
        ? [
            {
              id: VOICE_B_ID,
              name: 'voice-b',
              characterId: CHARACTER_B_ID,
              locale: 'zh-CN',
              rate: 1,
              pitch: 0,
            },
          ]
        : []),
    ],
    shots: base.shots.map((shot) => ({
      ...shot,
      dialogues: [
        {
          id: DIALOGUE_A_ID,
          characterId: IDS.character,
          voiceProfileId: IDS.voiceProfile,
          subtitleStyleId: IDS.subtitle,
          audioClipId: CLIP_A_ID,
          startMs: 0,
          endMs: 1_500,
          text: 'A speaks',
        },
        ...(twoCharacters
          ? [
              {
                id: DIALOGUE_B_ID,
                characterId: CHARACTER_B_ID,
                voiceProfileId: VOICE_B_ID,
                subtitleStyleId: IDS.subtitle,
                audioClipId: CLIP_B_ID,
                startMs: 700,
                endMs: 1_300,
                text: 'B speaks',
              },
            ]
          : []),
      ],
      audioClips: [
        {
          id: CLIP_A_ID,
          role: 'dialogue',
          name: 'voice-a',
          assetId: AUDIO_ID,
          startMs: 0,
          endMs: 900,
          offsetMs: 0,
          volume: 1,
        },
        ...(twoCharacters
          ? [
              {
                id: CLIP_B_ID,
                role: 'dialogue',
                name: 'voice-b',
                assetId: AUDIO_ID,
                startMs: 700,
                endMs: 1_200,
                offsetMs: 0,
                volume: 1,
              },
            ]
          : []),
      ],
      layers: [
        ...shot.layers,
        ...(twoCharacters
          ? [
              {
                id: LAYER_B_ID,
                name: 'character-b-layer',
                source: {
                  kind: 'character' as const,
                  characterId: CHARACTER_B_ID,
                  expressionId: EXPRESSION_B_ID,
                },
                anchor: 'center' as const,
                x: 1_000,
                y: 600,
                scaleX: 0.5,
                scaleY: 0.5,
                rotationDeg: 0,
                opacity: 1,
                visible: true,
                zIndex: 3,
                locked: false,
                flipX: false,
              },
            ]
          : []),
      ],
    })),
  });
}

function layerAsset(project: Project, timeMs: number, dialogueId: string) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project);
  return projectProductPreviewMouth(
    project,
    shot,
    evaluated,
    dialogueId,
  );
}

describe('Product Preview mouth preload - Phase 3 A', () => {
  it('preloads valid mouth images once and ignores invalid mouth refs safely', () => {
    const project = buildMouthProject(true);
    const shot = project.shots[0]!;
    const ids = listProductPreviewAssetIds(project, shot);

    expect(ids).toEqual(expect.arrayContaining([MOUTH_A_ID, MOUTH_B_ID]));
    expect(ids.filter((id) => id === MOUTH_A_ID)).toHaveLength(1);
    expect(ids).toEqual(
      expect.arrayContaining([IDS.assetBg, IDS.assetChar, IDS.assetChar2]),
    );

    const invalid = {
      ...project,
      characters: project.characters.map((character) => ({
        ...character,
        mouthOpenAssetId: character.id === IDS.character ? AUDIO_ID : 'missing',
      })),
    } as Project;
    expect(listProductPreviewAssetIds(invalid, shot)).not.toContain(AUDIO_ID);
  });
});

describe('Product Preview mouth projection - Phase 3 B', () => {
  it('uses the bound AudioClip half-open interval, not the subtitle tail', () => {
    const project = buildMouthProject();
    for (const [timeMs, assetId] of [
      [0, MOUTH_A_ID], [159, MOUTH_A_ID],
      [160, IDS.assetChar], [319, IDS.assetChar],
      [320, MOUTH_A_ID], [899, IDS.assetChar],
      [900, IDS.assetChar],
    ] as const) {
      expect(layerAsset(project, timeMs, DIALOGUE_A_ID).layers.find(
        (layer) => layer.id === IDS.layerChar,
      )?.assetId).toBe(assetId);
    }
    expect(evaluateSubtitleAtTime(buildProductPreviewCues(project.shots[0]!), 900)?.id)
      .toBe(DIALOGUE_A_ID);
  });

  it('starts open at 1000ms and repeats the same audio-relative phase after moving the clip', () => {
    const base = buildMouthProject();
    const shot = base.shots[0]!;
    const moved = ProjectSchema.parse({
      ...base,
      shots: [{
        ...shot,
        dialogues: shot.dialogues.map((dialogue) => ({
          ...dialogue, startMs: 1_000, endMs: 2_200,
        })),
        audioClips: shot.audioClips.map((clip) => ({
          ...clip, startMs: 1_000, endMs: 2_000,
        })),
      }],
    });
    const before = JSON.stringify(moved);
    for (const [timeMs, assetId] of [
      [999, IDS.assetChar], [1_000, MOUTH_A_ID],
      [1_159, MOUTH_A_ID], [1_160, IDS.assetChar],
      [1_319, IDS.assetChar], [1_320, MOUTH_A_ID],
      [2_000, IDS.assetChar],
    ] as const) {
      const first = layerAsset(moved, timeMs, DIALOGUE_A_ID);
      expect(first.layers.find((layer) => layer.id === IDS.layerChar)?.assetId)
        .toBe(assetId);
      expect(layerAsset(moved, timeMs, DIALOGUE_A_ID)).toEqual(first);
    }
    for (const elapsed of [0, 159, 160, 319, 320, 899]) {
      expect(layerAsset(moved, 1_000 + elapsed, DIALOGUE_A_ID).layers.find(
        (layer) => layer.id === IDS.layerChar,
      )?.assetId).toBe(layerAsset(base, elapsed, DIALOGUE_A_ID).layers.find(
        (layer) => layer.id === IDS.layerChar,
      )?.assetId);
    }
    expect(JSON.stringify(moved)).toBe(before);
  });

  it('changes only the speaking character asset and preserves formal state', () => {
    const project = buildMouthProject(true);
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 750, project);
    const snapshot = structuredClone(evaluated);
    const projectedA = projectProductPreviewMouth(
      project,
      shot,
      evaluated,
      DIALOGUE_A_ID,
    );

    expect(projectedA.layers.find((layer) => layer.id === IDS.layerChar)?.assetId)
      .toBe(MOUTH_A_ID);
    expect(projectedA.layers.find((layer) => layer.id === LAYER_B_ID))
      .toEqual(evaluated.layers.find((layer) => layer.id === LAYER_B_ID));
    expect(evaluated).toEqual(snapshot);

    const projectedB = projectProductPreviewMouth(
      project,
      shot,
      evaluated,
      DIALOGUE_B_ID,
    );
    expect(projectedB.layers.find((layer) => layer.id === IDS.layerChar))
      .toEqual(evaluated.layers.find((layer) => layer.id === IDS.layerChar));
    expect(projectedB.layers.find((layer) => layer.id === LAYER_B_ID)?.assetId)
      .toBe(MOUTH_B_ID);
  });

  it('falls back to the exact formal result for missing or invalid inputs', () => {
    const project = buildMouthProject();
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 400, project);

    expect(projectProductPreviewMouth(project, shot, evaluated, null)).toBe(evaluated);
    expect(
      projectProductPreviewMouth(
        project,
        { ...shot, dialogues: shot.dialogues.map((dialogue) => ({
          ...dialogue, audioClipId: undefined,
        })) },
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);
    expect(
      projectProductPreviewMouth(
        project,
        { ...shot, audioClips: [] },
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);

    const noMouth = {
      ...project,
      characters: project.characters.map((character) => {
        const next = { ...asExpressionCharacter(character) };
        delete next.mouthOpenAssetId;
        return next;
      }),
    } as Project;
    expect(
      projectProductPreviewMouth(
        noMouth,
        shot,
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);

    const nonImageMouth = {
      ...project,
      characters: project.characters.map((character) => ({
        ...character,
        mouthOpenAssetId: AUDIO_ID,
      })),
    } as Project;
    expect(
      projectProductPreviewMouth(
        nonImageMouth,
        shot,
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);

    const missingAudioAsset = {
      ...project,
      assets: project.assets.filter((asset) => asset.id !== AUDIO_ID),
    } as Project;
    expect(
      projectProductPreviewMouth(
        missingAudioAsset,
        shot,
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);

    expect(
      projectProductPreviewMouth(
        project,
        { ...shot, layers: [] },
        evaluated,
        DIALOGUE_A_ID,
      ),
    ).toBe(evaluated);
  });

  it('follows the shared subtitle winner during overlap', () => {
    const project = buildMouthProject(true);
    const shot = project.shots[0]!;
    const cues = buildProductPreviewCues(shot);
    const winnerA = evaluateSubtitleAtTime(cues, 640);
    const winnerB = evaluateSubtitleAtTime(cues, 750);

    expect(winnerA?.id).toBe(DIALOGUE_A_ID);
    expect(winnerB?.id).toBe(DIALOGUE_B_ID);
    expect(
      layerAsset(project, 640, winnerA!.id).layers.find(
        (layer) => layer.id === IDS.layerChar,
      )?.assetId,
    ).toBe(MOUTH_A_ID);
    expect(
      layerAsset(project, 750, winnerB!.id).layers.find(
        (layer) => layer.id === LAYER_B_ID,
      )?.assetId,
    ).toBe(MOUTH_B_ID);
    expect(layerAsset(project, 750, winnerB!.id).layers.find(
      (layer) => layer.id === IDS.layerChar,
    )?.assetId).toBe(IDS.assetChar);
  });

  it('keeps duplicate occurrences neutral unless the Dialogue binds one instance', () => {
    const base = buildMouthProject();
    const shot = base.shots[0]!;
    const secondId = '60000000-0000-4000-8000-000000000305';
    const project = ProjectSchema.parse({
      ...base,
      shots: [{
        ...shot,
        layers: [
          ...shot.layers,
          { ...shot.layers.find((layer) => layer.id === IDS.layerChar)!,
            id: secondId, zIndex: 3 },
        ],
      }],
    });
    const ambiguous = layerAsset(project, 320, DIALOGUE_A_ID).layers;
    expect(ambiguous.find(({ id }) => id === IDS.layerChar)?.assetId).toBe(IDS.assetChar);
    expect(ambiguous.find(({ id }) => id === secondId)?.assetId).toBe(IDS.assetChar);
    project.shots[0]!.dialogues[0]!.speakerLayerId = IDS.layerChar;
    for (const [timeMs, assetId] of [
      [320, MOUTH_A_ID], [480, IDS.assetChar],
    ] as const) {
      const layers = layerAsset(project, timeMs, DIALOGUE_A_ID).layers;
      expect(layers.find((layer) => layer.id === IDS.layerChar)?.assetId).toBe(assetId);
      expect(layers.find((layer) => layer.id === secondId)?.assetId).toBe(IDS.assetChar);
    }
  });
});

describe('Product Preview mouth integration - Phase 3 C', () => {
  it('BGM and overlapping SFX cannot change active Dialogue, Mouth or Auto Camera speaker focus', () => {
    const baseline = buildMouthProject(true);
    const project = structuredClone(baseline);
    const shot = project.shots[0]!;
    const template = shot.audioClips[0]!;
    shot.audioClips.push(
      { ...template, id: 'bgm', role: 'bgm', startMs: 0, endMs: 2000 },
      { ...template, id: 'sfx-a', role: 'sfx', startMs: 400, endMs: 2000 },
      { ...template, id: 'sfx-b', role: 'sfx', startMs: 600, endMs: 2000 },
    );
    const before = structuredClone(project);
    const baselineShot = baseline.shots[0]!;
    const baselineCamera = prepareSpeakerFocusCamera(baseline, baselineShot);
    const mixedCamera = prepareSpeakerFocusCamera(project, shot);
    for (const timeMs of [100, 800, 1250, 1600]) {
      const cue = evaluateSubtitleAtTime(buildProductPreviewCues(shot), timeMs);
      const originalCue = evaluateSubtitleAtTime(buildProductPreviewCues(baselineShot), timeMs);
      expect(cue).toEqual(originalCue);
      expect(projectProductPreviewMouth(project, shot, evaluateShotAtTime(shot, timeMs, project), cue?.id ?? null).layers)
        .toEqual(projectProductPreviewMouth(baseline, baselineShot, evaluateShotAtTime(baselineShot, timeMs, baseline), originalCue?.id ?? null).layers);
      expect(evaluateSpeakerFocusCamera(mixedCamera, timeMs)).toEqual(evaluateSpeakerFocusCamera(baselineCamera, timeMs));
    }
    expect(project).toEqual(before);
  });
  it('projects between the formal evaluator and CanvasStage using the shared clock', () => {
    const overlay = readFileSync(
      'src/renderer/shell/ProductPreviewOverlay.tsx',
      'utf8',
    );

    expect(overlay).toContain('sampleAnimationFrameTimeMs(activeShotTimeMs, shot.durationMs, project.fps)');
    expect(overlay).toContain('evaluatePreparedShotAtTime(prepareShotCached(project, shot), sampledShotTimeMs)');
    expect(overlay).toContain('evaluateSubtitleAtTime(cues, evaluatedShot.timeMs)');
    expect(overlay).toContain('projectProductPreviewDialogue(');
    expect(overlay).not.toContain('activeCue?.id ?? null');
    expect(overlay).toContain('resolveActiveSubtitleCaptions(');
    expect(overlay).toMatch(/projectProductPreviewDialogue\(\s*project,\s*shot,\s*evaluatedShot,\s*undefined,/u);
    expect(overlay).toContain('evaluatedShot={renderedShot}');
    expect(overlay).not.toContain('mouthTime');
    expect(overlay).not.toContain('mouthStore');
  });

  it('hands subtitle, audio, and mouth ownership to Shot B at the exact boundary', () => {
    const base = buildMouthProject();
    const firstShot = {
      ...base.shots[0]!,
      durationMs: 1_000,
      dialogues: base.shots[0]!.dialogues.map((dialogue) => ({
        ...dialogue,
        endMs: 900,
      })),
      audioClips: base.shots[0]!.audioClips.map((clip) => ({
        ...clip,
        endMs: 900,
      })),
    };
    const secondShot = {
      ...base.shots[0]!,
      id: '50000000-0000-4000-8000-000000000402',
      durationMs: 1_000,
      dialogues: [
        {
          ...base.shots[0]!.dialogues[0]!,
          id: DIALOGUE_B_ID,
          audioClipId: CLIP_B_ID,
          endMs: 900,
          text: 'B speaks',
        },
      ],
      audioClips: [
        {
          ...base.shots[0]!.audioClips[0]!,
          id: CLIP_B_ID,
          endMs: 900,
        },
      ],
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: base.assets.map((asset) =>
        asset.id === AUDIO_ID
          ? { ...asset, sha256: 'e'.repeat(64) }
          : asset,
      ),
      shots: [firstShot, secondShot],
    });

    const position = mapProjectTime(project, 1_000);
    expect(position).toMatchObject({
      shot: project.shots[1],
      shotIndex: 1,
      shotLocalTimeMs: 0,
      shotStartMs: 1_000,
    });
    const activeShot = position.shot!;
    const evaluated = evaluateShotAtTime(
      activeShot,
      position.shotLocalTimeMs,
      project,
    );
    const cue = evaluateSubtitleAtTime(
      buildProductPreviewCues(activeShot),
      evaluated.timeMs,
    );
    const projected = projectProductPreviewMouth(
      project,
      activeShot,
      evaluated,
      cue?.id ?? null,
    );
    const audio = resolveProductPreviewAudio(
      project,
      activeShot,
      cue?.id ?? null,
    );

    expect(cue).toMatchObject({ id: DIALOGUE_B_ID, text: 'B speaks' });
    expect(audio?.clip.id).toBe(CLIP_B_ID);
    expect(
      projected.layers.find((layer) => layer.id === IDS.layerChar)?.assetId,
    ).toBe(MOUTH_A_ID);
  });
});
