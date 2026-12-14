import { describe, expect, it } from 'vitest';
import {
  LayerMotionService,
  ProjectSchema,
  applyRecurringPerformanceRule,
  applyRippleRangeEdit,
  applyTimelinePatternFill,
  createRuleBasedActionLoop,
  editDialogueAnchor,
  expandRuleBasedActionLoop,
  resizeShotDurationNonDestructive,
  rippleAdjustDialogueDuration,
  stretchTimelineRange,
} from '../../src/domain';
import { buildProjectWithAnimation, IDS } from './domain/testProject';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

const DIALOGUE_1_ID = '00000000-0000-4000-8000-000000000e01';
const DIALOGUE_2_ID = '00000000-0000-4000-8000-000000000e02';
const AUDIO_ASSET_BGM = '00000000-0000-4000-8000-000000000e11';
const AUDIO_ASSET_SFX = '00000000-0000-4000-8000-000000000e12';
const CLIP_BGM_ID = '00000000-0000-4000-8000-000000000e21';
const CLIP_SFX_ID = '00000000-0000-4000-8000-000000000e22';
const EV_ANCHORED_ID = '00000000-0000-4000-8000-000000000e31';
const EV_AFTER_ID = '00000000-0000-4000-8000-000000000e32';
const ACTION_WALK_ID = '00000000-0000-4000-8000-000000000e41';
const RULE_BLINK_ID = '00000000-0000-4000-8000-000000000e51';

function buildCutEProject() {
  const base = buildProjectWithAnimation();
  const shot1 = base.shots[0]!;
  const styleId = base.subtitleStyles[0]!.id;
  const voiceProfileId = base.voiceProfiles[0]!.id;

  const bgmAsset = {
    id: AUDIO_ASSET_BGM,
    kind: 'audio' as const,
    name: 'Classroom BGM',
    usage: 'bgm' as const,
    keywords: [],
    relativePath: 'assets/bgm.wav',
    mimeType: 'audio/wav' as const,
    durationMs: 10000,
    sha256: 'c'.repeat(64),
  };
  const sfxAsset = {
    id: AUDIO_ASSET_SFX,
    kind: 'audio' as const,
    name: 'Bell SFX',
    usage: 'sfx' as const,
    keywords: [],
    relativePath: 'assets/bell.wav',
    mimeType: 'audio/wav' as const,
    durationMs: 500,
    sha256: 'd'.repeat(64),
  };

  const withWalkAction = {
    ...base,
    assets: [...base.assets, bgmAsset, sfxAsset],
    characters: base.characters.map((character) =>
      character.id !== IDS.character
        ? character
        : {
            ...character,
            actions: [
              {
                id: ACTION_WALK_ID,
                name: 'walk',
                animationId: base.animations[0]!.id,
                placement: { offsetX: 0, offsetY: 0, scale: 1 },
              },
            ],
          },
    ),
    shots: [
      {
        ...shot1,
        durationMs: 6000,
        layers: shot1.layers.map((layer) =>
          layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' as const } : layer,
        ),
        dialogues: [
          {
            id: DIALOGUE_1_ID,
            characterId: IDS.character,
            voiceProfileId,
            speakerLayerId: IDS.layerChar,
            text: '你好，同学们！',
            startMs: 0,
            endMs: 1500,
            subtitleStyleId: styleId,
          },
          {
            id: DIALOGUE_2_ID,
            characterId: IDS.character,
            voiceProfileId,
            speakerLayerId: IDS.layerChar,
            text: '开始上课了。',
            startMs: 2000,
            endMs: 3500,
            subtitleStyleId: styleId,
          },
        ],
        audioClips: [
          {
            id: CLIP_BGM_ID,
            name: 'BGM',
            assetId: AUDIO_ASSET_BGM,
            startMs: 0,
            endMs: 6000,
            offsetMs: 0,
            volume: 0.5,
            role: 'bgm' as const,
          },
          {
            id: CLIP_SFX_ID,
            name: 'Bell',
            assetId: AUDIO_ASSET_SFX,
            startMs: 2200,
            endMs: 2700,
            offsetMs: 0,
            volume: 1,
            role: 'sfx' as const,
          },
        ],
        timelineEvents: [
          {
            id: EV_ANCHORED_ID,
            type: 'opacity' as const,
            layerId: IDS.layerAsset,
            startMs: 1600,
            endMs: 1900,
            from: 1,
            to: 0.5,
            easing: 'linear' as const,
          },
          {
            id: EV_AFTER_ID,
            type: 'opacity' as const,
            layerId: IDS.layerAsset,
            startMs: 2500,
            endMs: 3000,
            from: 0.5,
            to: 1,
            easing: 'linear' as const,
          },
        ],
        camera: {
          mode: 'manual' as const,
          keys: [
            { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
            { timeMs: 2500, centerX: 1020, centerY: 540, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' as const },
          ],
        },
      },
    ],
  };

  return ProjectSchema.parse(withWalkAction);
}

describe('C02 Cut E: Timeline Intelligence (U10–U12, Q46–Q56)', () => {
  it('U10/Q46–Q50: extending dialogue moves anchored event ONCE, ripples subsequent dialogue/SFX/camera, and protects independent BGM', () => {
    let project = buildCutEProject();
    // Anchor EV_ANCHORED_ID to DIALOGUE_1 end edge (offset +100ms)
    project = editDialogueAnchor(project, {
      shotId: IDS.shot,
      dialogueId: DIALOGUE_1_ID,
      edge: 'end',
      eventId: EV_ANCHORED_ID,
    });

    // Extend DIALOGUE_1 from 1500ms -> 2500ms (+1000ms)
    const resized = rippleAdjustDialogueDuration(project, {
      shotId: IDS.shot,
      dialogueId: DIALOGUE_1_ID,
      newEndMs: 2500,
      rippleSubsequent: true,
      protectBgm: true,
    });

    expect(resized.deltaMs).toBe(1000);
    expect(resized.protectedBgmIds).toEqual([CLIP_BGM_ID]);

    const shot = resized.project.shots[0]!;
    const anchoredEvent = shot.timelineEvents.find((e) => e.id === EV_ANCHORED_ID)!;
    const afterEvent = shot.timelineEvents.find((e) => e.id === EV_AFTER_ID)!;
    const d2 = shot.dialogues.find((d) => d.id === DIALOGUE_2_ID)!;
    const sfx = shot.audioClips.find((c) => c.id === CLIP_SFX_ID)!;
    const bgm = shot.audioClips.find((c) => c.id === CLIP_BGM_ID)!;

    // Anchored event shifted ONCE: 1600 + 1000 = 2600 (NOT 3600!)
    expect(anchoredEvent.startMs).toBe(2600);
    expect(afterEvent.startMs).toBe(3500);
    expect(d2.startMs).toBe(3000);
    expect(sfx.startMs).toBe(3200);
    // Camera key shifted from 2500 -> 3500
    expect(shot.camera?.keys[1]?.timeMs).toBe(3500);
    // Independent BGM untouched!
    expect(bgm.startMs).toBe(0);
    expect(bgm.endMs).toBe(6000);

    // Ripple delete-range closes [2500, 3000) cleanly
    const deleted = applyRippleRangeEdit(resized.project, {
      shotId: IDS.shot,
      action: 'delete-range',
      startMs: 2500,
      durationMs: 500,
    });
    expect(deleted.project.shots[0]!.dialogues.find((d) => d.id === DIALOGUE_2_ID)!.startMs).toBe(2500);
  });

  it('U11/Q51: stretches a 4s performance to 3s preserving relative keyframe rhythm and unselected content', () => {
    const base = buildCutEProject();
    const motion = new LayerMotionService();
    let project = motion.applyTransform(
      base,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 2000, autoKey: true },
      { x: 600 },
    );
    project = motion.applyTransform(
      project,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 4000, autoKey: true },
      { x: 900 },
    );
    // Key outside [0, 4000] range at 5000ms must stay at 5000ms!
    project = motion.applyTransform(
      project,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 5000, autoKey: true },
      { x: 1100 },
    );

    const stretched = stretchTimelineRange(project, {
      shotId: IDS.shot,
      rangeStartMs: 0,
      rangeEndMs: 4000,
      newDurationMs: 3000,
      layerIds: [IDS.layerAsset],
    });

    const track = stretched.project.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
    const times = track.keys.map((k) => k.timeMs);
    expect(times).toEqual([0, 1500, 3000, 5000]); // 2000->1500, 4000->3000, 5000 untouched!
  });

  it('U12/Q52–Q55: rule-based loop + expand slice, pattern fill, recurring blink protecting manual edits, and non-destructive shorten/restore', () => {
    const boneFixture = buildBoneFixture();
    const baseShot = boneFixture.project.shots[0]!;
    const layeredProject = ProjectSchema.parse({
      ...boneFixture.project,
      characters: boneFixture.project.characters.map((character) =>
        character.id !== boneFixture.characterId
          ? character
          : {
              ...character,
              actions: [
                {
                  id: ACTION_WALK_ID,
                  name: 'walk',
                  kind: 'layered' as const,
                  tracks: [
                    {
                      partId: boneFixture.partIds[0]!,
                      property: 'transform.rotationDeg' as const,
                      keys: [
                        { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                        { timeMs: 1000, value: 25, interpolationToNext: 'linear' as const },
                      ],
                    },
                  ],
                },
              ],
            },
      ),
      shots: [
        {
          ...baseShot,
          durationMs: 6000,
          timelineEvents: [
            {
              id: EV_AFTER_ID,
              type: 'opacity' as const,
              layerId: boneFixture.layerId,
              startMs: 2500,
              endMs: 3000,
              from: 0.5,
              to: 1,
              easing: 'linear' as const,
            },
          ],
          camera: {
            mode: 'manual' as const,
            keys: [
              { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
              { timeMs: 2500, centerX: 1020, centerY: 540, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' as const },
            ],
          },
        },
      ],
    });
    let project = layeredProject;
    const shotId = baseShot.id;
    const charLayerId = boneFixture.layerId;

    // 1. Q53: Create rule-based walk loop (4 cycles of 1000ms -> 0..4000ms)
    const looped = createRuleBasedActionLoop(project, {
      shotId,
      layerId: charLayerId,
      actionId: ACTION_WALK_ID,
      startMs: 0,
      cycleDurationMs: 1000,
      loopCount: 4,
    });
    project = looped.project;
    const loopEv = project.shots[0]!.timelineEvents.find((e) => e.id === looped.eventId)!;
    expect(loopEv.type === 'character-action' && loopEv.loop).toBe(true);
    expect(loopEv.endMs).toBe(4000);

    // Expand middle slice [1000, 3000] into 2 independent cycles while keeping 0..1000 & 3000..4000 looping!
    const expanded = expandRuleBasedActionLoop(project, shotId, looped.eventId, 1000, {
      expandStartMs: 1000,
      expandEndMs: 3000,
    });
    expect(expanded.expandedEventIds).toHaveLength(2);
    const charActions = expanded.project.shots[0]!.timelineEvents.filter(
      (e) => e.type === 'character-action',
    );
    expect(charActions).toHaveLength(4); // 1 leading loop + 2 expanded independent + 1 trailing loop!

    // 2. Q52: Pattern fill (repeat with 200ms gap) from EV_AFTER_ID
    const filled = applyTimelinePatternFill(expanded.project, {
      shotId,
      seedEventIds: [EV_AFTER_ID],
      mode: 'repeat',
      count: 2,
      gapMs: 200,
    });
    expect(filled.createdEventIds).toHaveLength(2);

    // 3. Q54: Recurring blink rule skips manual expression conflict at t=1000ms
    const exprProject = buildCutEProject();
    const exprId = (exprProject.characters[0]!.expressions ?? [])[0]!.id;
    const withManualExpr = ProjectSchema.parse({
      ...exprProject,
      shots: [
        {
          ...exprProject.shots[0]!,
          timelineEvents: [
            ...exprProject.shots[0]!.timelineEvents,
            {
              id: '00000000-0000-4000-8000-000000000e61',
              type: 'expression' as const,
              layerId: IDS.layerChar,
              expressionId: exprId,
              startMs: 1000,
              endMs: 1000,
            },
          ],
        },
      ],
    });
    const blinked = applyRecurringPerformanceRule(withManualExpr, IDS.shot, {
      id: RULE_BLINK_ID,
      name: '定时眨眼',
      layerId: IDS.layerChar,
      kind: 'expression',
      expressionId: exprId,
      startMs: 0,
      endMs: 3000,
      intervalMs: 1000,
      holdMs: 150,
      enabled: true,
    });
    expect(blinked.skippedConflictStartsMs).toEqual([1000]);
    expect(blinked.createdEventIds).toHaveLength(2); // t=0 and t=2000 created, t=1000 manual preserved!

    // 4. Q55: Non-destructive shorten to 2000ms -> loop adapts to 2000ms, EV_AFTER (2500..3000) & camera key (2500) retained!
    const shortened = resizeShotDurationNonDestructive(project, shotId, 2000);
    expect(shortened.project.shots[0]!.durationMs).toBe(2000);
    expect(shortened.retainedCount).toBeGreaterThan(0);
    expect(shortened.project.shots[0]!.retainedBeyondDuration?.timelineEvents.some((e) => e.id === EV_AFTER_ID)).toBe(true);
    expect(shortened.project.shots[0]!.timelineEvents.find((e) => e.id === looped.eventId)?.endMs).toBe(2000);

    // Re-extend back to 6000ms -> retained EV_AFTER & camera key restored at exact original timestamps!
    const restored = resizeShotDurationNonDestructive(shortened.project, shotId, 6000);
    expect(restored.restoredCount).toBeGreaterThan(0);
    expect(restored.project.shots[0]!.retainedBeyondDuration).toBeUndefined();
    expect(restored.project.shots[0]!.timelineEvents.find((e) => e.id === EV_AFTER_ID)?.startMs).toBe(2500);
    expect(restored.project.shots[0]!.camera?.keys.some((k) => k.timeMs === 2500)).toBe(true);
  });
});
