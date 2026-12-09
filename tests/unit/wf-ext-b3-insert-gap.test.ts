import { describe, expect, it } from 'vitest';
import {
  LayerMotionService,
  ProjectSchema,
  TimelineEventBatchService,
  layerCompositeKeyTimes,
  type Dialogue,
  type FlipEvent,
  type MoveEvent,
  type Project,
} from '../../src/domain';
import { buildProject, IDS } from './domain/testProject';

const LAYER_ID = '60000000-0000-4000-8000-000000000199';
const LOCKED_LAYER_ID = '60000000-0000-4000-8000-000000000198';
const DIALOGUE_BEFORE = '82000000-0000-4000-8000-000000000201';
const DIALOGUE_CROSSING = '82000000-0000-4000-8000-000000000202';
const DIALOGUE_AFTER = '82000000-0000-4000-8000-000000000203';
const DIALOGUE_TAIL = '82000000-0000-4000-8000-000000000204';
const EVENT_POINT = '87000000-0000-4000-8000-000000000201';
const EVENT_INTERVAL = '87000000-0000-4000-8000-000000000202';
const EVENT_CROSSING = '87000000-0000-4000-8000-000000000203';
const EVENT_LOCKED = '87000000-0000-4000-8000-000000000204';

function buildGapProject(durationMs = 3_000): Project {
  const base = buildProject();
  const shot = base.shots[0]!;
  const motionLayer = {
    ...shot.layers[0]!,
    id: LAYER_ID,
    name: '运动层',
    source: { kind: 'asset' as const, assetId: IDS.assetBg },
    cameraSpace: 'screen' as const,
  };
  const lockedLayer = {
    ...motionLayer,
    id: LOCKED_LAYER_ID,
    name: '锁定层',
    locked: true,
  };
  const dialog = (
    id: string,
    startMs: number,
    endMs: number,
    text: string,
  ): Dialogue => ({
    id,
    characterId: IDS.character,
    voiceProfileId: IDS.voiceProfile,
    subtitleStyleId: IDS.subtitle,
    startMs,
    endMs,
    text,
  });
  const point: FlipEvent = {
    id: EVENT_POINT,
    type: 'flip',
    layerId: LAYER_ID,
    startMs: 1_200,
    endMs: 1_200,
    axis: 'horizontal',
    flipped: true,
  };
  const interval: MoveEvent = {
    id: EVENT_INTERVAL,
    type: 'move',
    layerId: LAYER_ID,
    startMs: 1_100,
    endMs: 1_500,
    from: { x: 0, y: 0 },
    to: { x: 100, y: 0 },
    easing: 'linear',
  };
  const crossing: MoveEvent = {
    id: EVENT_CROSSING,
    type: 'move',
    layerId: LAYER_ID,
    startMs: 900,
    endMs: 1_300,
    from: { x: 100, y: 0 },
    to: { x: 200, y: 0 },
    easing: 'linear',
  };
  const lockedPoint: FlipEvent = {
    id: EVENT_LOCKED,
    type: 'flip',
    layerId: LOCKED_LAYER_ID,
    startMs: 1_200,
    endMs: 1_200,
    axis: 'horizontal',
    flipped: true,
  };

  let project = ProjectSchema.parse({
    ...base,
    shots: [
      {
        ...shot,
        durationMs,
        layers: [...shot.layers, motionLayer, lockedLayer],
        dialogues: [
          dialog(DIALOGUE_BEFORE, 400, 800, '插入点之前'),
          dialog(DIALOGUE_CROSSING, 800, 1_100, '跨越插入点'),
          dialog(DIALOGUE_AFTER, 1_200, 1_600, '插入点之后'),
          dialog(DIALOGUE_TAIL, 2_500, 2_900, '尾部内容'),
        ],
        timelineEvents: [point, interval, crossing, lockedPoint],
      },
    ],
  });

  const motion = new LayerMotionService();
  for (const timeMs of [500, 1_000, 1_500]) {
    project = motion.applyTransform(
      project,
      { shotId: IDS.shot, layerId: LAYER_ID, timeMs, autoKey: true },
      { x: 400 + timeMs / 10 },
    );
  }
  return project;
}

function keyTimes(project: Project): number[] {
  return layerCompositeKeyTimes(
    project.shots[0]!.layers.find((layer) => layer.id === LAYER_ID)!,
  );
}

describe('WF-EXT B3 insert time gap', () => {
  it('shifts supported content at/after the playhead and reports crossing/locked items', () => {
    const service = new TimelineEventBatchService();
    const project = buildGapProject(5_000);

    const plan = service.planInsertGap(project, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID, LOCKED_LAYER_ID],
      includeDialogueLane: true,
    });

    expect(plan.changedCount).toBeGreaterThan(0);
    expect(plan.dialogueIds).toEqual([DIALOGUE_AFTER, DIALOGUE_TAIL]);
    expect(plan.eventIds).toEqual([EVENT_POINT, EVENT_INTERVAL]);
    expect(plan.layerMotionSpans).toHaveLength(1);
    expect(plan.layerMotionSpans[0]!.keyTimesMs).toEqual([1_000, 1_500]);
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: DIALOGUE_CROSSING, reasonCode: 'CROSSES_INSERT_POINT' }),
        expect.objectContaining({ itemId: EVENT_CROSSING, reasonCode: 'CROSSES_INSERT_POINT' }),
        expect.objectContaining({ itemId: EVENT_LOCKED, reasonCode: 'LAYER_LOCKED' }),
      ]),
    );
    expect(plan.needsShotExtension).toBe(false);

    const applied = service.applyInsertGap(project, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID, LOCKED_LAYER_ID],
      includeDialogueLane: true,
    });
    const shot = applied.shots[0]!;
    expect(shot.dialogues.find((item) => item.id === DIALOGUE_BEFORE)).toMatchObject({
      startMs: 400,
      endMs: 800,
    });
    expect(shot.dialogues.find((item) => item.id === DIALOGUE_AFTER)).toMatchObject({
      startMs: 1_700,
      endMs: 2_100,
    });
    expect(shot.timelineEvents.find((item) => item.id === EVENT_POINT)).toMatchObject({
      startMs: 1_700,
      endMs: 1_700,
    });
    expect(shot.timelineEvents.find((item) => item.id === EVENT_INTERVAL)).toMatchObject({
      startMs: 1_600,
      endMs: 2_000,
    });
    expect(shot.timelineEvents.find((item) => item.id === EVENT_CROSSING)).toMatchObject({
      startMs: 900,
      endMs: 1_300,
    });
    expect(keyTimes(applied)).toEqual([0, 500, 1_500, 2_000]);
  });

  it('extends the shot in the same candidate plan when tail content would overflow', () => {
    const service = new TimelineEventBatchService();
    const project = buildGapProject(3_000);

    const plan = service.planInsertGap(project, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID],
      includeDialogueLane: true,
    });
    expect(plan.needsShotExtension).toBe(true);
    expect(plan.extensionToMs).toBe(3_400);

    const applied = service.applyInsertGap(project, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID],
      includeDialogueLane: true,
    });
    expect(applied.shots[0]!.durationMs).toBe(3_400);
    expect(
      applied.shots[0]!.dialogues.find((item) => item.id === DIALOGUE_TAIL),
    ).toMatchObject({ startMs: 3_000, endMs: 3_400 });
    expect(keyTimes(applied)).toEqual([0, 500, 1_500, 2_000]);
  });

  it('does not move anything when the playhead is at the shot end', () => {
    const service = new TimelineEventBatchService();
    const project = buildGapProject(5_000);
    const plan = service.planInsertGap(project, {
      shotId: IDS.shot,
      atMs: 5_000,
      durationMs: 500,
      layerIds: [LAYER_ID],
      includeDialogueLane: true,
    });
    expect(plan.changedCount).toBe(0);
    expect(service.applyInsertGap(project, {
      shotId: IDS.shot,
      atMs: 5_000,
      durationMs: 500,
      layerIds: [LAYER_ID],
      includeDialogueLane: true,
    })).toBe(project);
  });

  it('reports unsupported manual mouth poses, mouth cues and character clip keys', () => {
    const service = new TimelineEventBatchService();
    const project = buildGapProject(5_000);
    const shot = project.shots[0]!;
    const restPoseId = 'ff149500-0000-4000-8000-000000000001';
    const openPoseId = 'ff149500-0000-4000-8000-000000000002';
    const character = project.characters[0]!;
    const withPoseAndEvents = ProjectSchema.parse({
      ...project,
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
          ...shot,
          layers: shot.layers.map((layer) =>
            layer.id === IDS.layerChar
              ? {
                  ...layer,
                  shotMotion: {
                    nodeBases: [
                      {
                        target: {
                          kind: 'character-node',
                          layerId: IDS.layerChar,
                          nodeId: 'root',
                        },
                        baseTransform: {
                          x: layer.x,
                          y: layer.y,
                          scaleX: layer.scaleX,
                          scaleY: layer.scaleY,
                          rotationDeg: layer.rotationDeg,
                        },
                        pivot: { space: 'target-local', x: 0, y: 0 },
                      },
                    ],
                    tracks: [
                      {
                        target: {
                          kind: 'character-node',
                          layerId: IDS.layerChar,
                          nodeId: 'root',
                        },
                        property: 'transform.offsetX',
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                          { timeMs: 1_500, value: 12, interpolationToNext: 'linear' },
                        ],
                      },
                    ],
                  },
                }
              : layer,
          ),
          timelineEvents: [
            ...shot.timelineEvents,
            {
              id: 'ff149500-0000-4000-8000-000000000003',
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 1_150,
              endMs: 1_250,
              origin: 'manual',
              poseId: restPoseId,
            },
            {
              id: 'ff149500-0000-4000-8000-000000000004',
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 1_200,
              endMs: 1_300,
              origin: 'manual',
              poseId: openPoseId,
              dialogueId: DIALOGUE_AFTER,
            },
            {
              id: 'ff149500-0000-4000-8000-000000000005',
              type: 'mouth-cue',
              layerId: IDS.layerChar,
              startMs: 1_100,
              endMs: 1_100,
              state: 'open',
            },
            {
              id: 'ff149500-0000-4000-8000-000000000006',
              type: 'mouth-cue',
              layerId: IDS.layerChar,
              startMs: 1_000,
              endMs: 1_000,
              state: 'open',
            },
            {
              id: 'ff149500-0000-4000-8000-000000000007',
              type: 'mouth-cue',
              layerId: IDS.layerChar,
              startMs: 900,
              endMs: 900,
              state: 'open',
            },
            {
              id: 'ff149500-0000-4000-8000-000000000008',
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 900,
              endMs: 1_050,
              origin: 'manual',
              poseId: openPoseId,
              dialogueId: DIALOGUE_CROSSING,
            },
          ],
        },
      ],
    });
    const plan = service.planInsertGap(withPoseAndEvents, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID, IDS.layerChar],
      includeDialogueLane: true,
    });
    expect(plan.unsupported.map((item) => item.kind)).toEqual(
      expect.arrayContaining(['manual-mouth-pose', 'mouth-cue', 'character-clip-key']),
    );
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({
        itemId: 'ff149500-0000-4000-8000-000000000004',
        reasonCode: 'MOUTH_POSE_BOUND_TO_DIALOGUE',
      }),
    );
    expect(plan.eventIds).not.toContain('ff149500-0000-4000-8000-000000000003');
    expect(plan.eventIds).not.toContain('ff149500-0000-4000-8000-000000000004');
    expect(plan.eventIds).not.toContain('ff149500-0000-4000-8000-000000000005');
    const mouthCueReports = plan.unsupported.filter(
      (item) => item.kind === 'mouth-cue',
    );
    expect(mouthCueReports).toHaveLength(2);
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({
        itemId: 'ff149500-0000-4000-8000-000000000008',
        reasonCode: 'MOUTH_POSE_DIALOGUE_NOT_MOVED',
      }),
    );

    const applied = service.applyInsertGap(withPoseAndEvents, {
      shotId: IDS.shot,
      atMs: 1_000,
      durationMs: 500,
      layerIds: [LAYER_ID, IDS.layerChar],
      includeDialogueLane: true,
    });
    const appliedShot = applied.shots[0]!;
    expect(
      appliedShot.timelineEvents.find(
        (event) => event.id === 'ff149500-0000-4000-8000-000000000003',
      ),
    ).toMatchObject({ startMs: 1_150 });
    expect(
      appliedShot.timelineEvents.find(
        (event) => event.id === 'ff149500-0000-4000-8000-000000000005',
      ),
    ).toMatchObject({ startMs: 1_100 });
    expect(
      appliedShot.timelineEvents.find(
        (event) => event.id === 'ff149500-0000-4000-8000-000000000004',
      ),
    ).toMatchObject({ startMs: 1_700 });
    const characterLayer = appliedShot.layers.find(
      (layer) => layer.id === IDS.layerChar,
    )!;
    const clip = characterLayer.shotMotion!;
    expect(clip.tracks[0]!.keys[1]!.timeMs).toBe(1_500);
    expect(
      appliedShot.dialogues.find((dialogue) => dialogue.id === DIALOGUE_AFTER),
    ).toMatchObject({ startMs: 1_700 });
  });
});
