import { evaluateManualCamera } from '../../src/domain/shot-camera';
import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  ShotService,
  applyRippleRangeEdit,
  evaluateShotAtTime,
  resizeShotDurationNonDestructive,
  rippleAdjustDialogueDuration,
  scanAssetReferences,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const EXTRA = {
  audioDlg: '30000000-0000-4000-8000-000000000001',
  audioSfx: '30000000-0000-4000-8000-000000000002',
  audioBgm: '30000000-0000-4000-8000-000000000003',
  clipDlg: '30000000-0000-4000-8000-000000000011',
  clipSfx: '30000000-0000-4000-8000-000000000012',
  clipBgm: '30000000-0000-4000-8000-000000000013',
  dlg1: '30000000-0000-4000-8000-000000000021',
  evtAnchored: '30000000-0000-4000-8000-000000000031',
  evtLater: '30000000-0000-4000-8000-000000000032',
  evtStraddle: '30000000-0000-4000-8000-000000000033',
  anchorEvt: '30000000-0000-4000-8000-000000000041',
  anchorMotion: '30000000-0000-4000-8000-000000000042',
  anchorCam: '30000000-0000-4000-8000-000000000043',
  ctrl1: '30000000-0000-4000-8000-000000000051',
};

const shotService = new ShotService();

function buildR004R005Project(): Project {
  const base = buildProject();
  const shot = base.shots[0]!;
  return ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: EXTRA.audioDlg,
        kind: 'audio',
        name: 'LineAudio',
        relativePath: 'assets/line.wav',
        mimeType: 'audio/wav',
        durationMs: 4000,
        keywords: [],
      },
      {
        id: EXTRA.audioSfx,
        kind: 'audio',
        name: 'RetainedSFX',
        relativePath: 'assets/sfx.wav',
        mimeType: 'audio/wav',
        durationMs: 4000,
        keywords: [],
      },
      {
        id: EXTRA.audioBgm,
        kind: 'audio',
        name: 'BGM',
        relativePath: 'assets/bgm.wav',
        mimeType: 'audio/wav',
        durationMs: 6000,
        keywords: [],
      },
    ],
    shots: [
      {
        ...shot,
        durationMs: 4000,
        dialogues: [
          {
            id: EXTRA.dlg1,
            audioClipId: EXTRA.clipDlg,
            subtitleStyleId: shot.defaultSubtitleStyleId,
            startMs: 0,
            endMs: 1000,
            text: '第一句对白',
            speakerType: 'narrator',
          },
        ],
        dialogueAnchors: [
          {
            id: EXTRA.anchorEvt,
            dialogueId: EXTRA.dlg1,
            edge: 'end',
            offsetMs: 0,
            target: { kind: 'event', eventId: EXTRA.evtAnchored },
          },
          {
            id: EXTRA.anchorMotion,
            dialogueId: EXTRA.dlg1,
            edge: 'end',
            offsetMs: 0,
            target: { kind: 'motion', layerId: IDS.layerAsset, keyCount: 1 },
          },
          {
            id: EXTRA.anchorCam,
            dialogueId: EXTRA.dlg1,
            edge: 'end',
            offsetMs: 0,
            target: { kind: 'camera', keyCount: 1 },
          },
        ],
        audioClips: [
          {
            id: EXTRA.clipDlg,
            name: 'Line',
            assetId: EXTRA.audioDlg,
            startMs: 0,
            endMs: 1000,
            offsetMs: 0,
            volume: 1,
            role: 'dialogue',
          },
          {
            id: EXTRA.clipSfx,
            name: 'LateSFX',
            assetId: EXTRA.audioSfx,
            startMs: 1500,
            endMs: 3500,
            offsetMs: 0,
            volume: 1,
            role: 'sfx',
          },
          {
            id: EXTRA.clipBgm,
            name: 'BGTrack',
            assetId: EXTRA.audioBgm,
            startMs: 0,
            endMs: 4000,
            offsetMs: 0,
            volume: 0.4,
            role: 'bgm',
          },
        ],
        camera: {
          mode: 'manual',
          keys: [
            { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
            {
              timeMs: 1000,
              centerX: 980,
              centerY: 540,
              zoom: 1.2,
              rotationDeg: 0,
              interpolationToNext: 'linear',
              dialogueAnchorId: EXTRA.anchorCam,
            },
            { timeMs: 2500, centerX: 960, centerY: 540, zoom: 1.4, rotationDeg: 0, interpolationToNext: 'linear' },
          ],
        },
        timelineEvents: [
          {
            id: EXTRA.evtAnchored,
            type: 'move',
            layerId: IDS.layerChar,
            startMs: 1000,
            endMs: 1500,
            from: { x: 500, y: 600 },
            to: { x: 700, y: 600 },
            easing: 'linear',
          },
          {
            id: EXTRA.evtLater,
            type: 'move',
            layerId: IDS.layerChar,
            startMs: 2500,
            endMs: 3000,
            from: { x: 700, y: 600 },
            to: { x: 800, y: 600 },
            easing: 'linear',
          },
          {
            id: EXTRA.evtStraddle,
            type: 'opacity',
            layerId: IDS.layerAsset,
            startMs: 1500,
            endMs: 3000,
            from: 1,
            to: 0.5,
            easing: 'linear',
          },
        ],
        layers: shot.layers.map((layer) =>
          layer.id !== IDS.layerAsset
            ? layer
            : {
                ...layer,
                depth: 0,
                shotMotion: {
                  tracks: [
                    {
                      target: { kind: 'layer', layerId: layer.id },
                      property: 'transform.offsetX',
                      keys: [
                        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                        {
                          timeMs: 1000,
                          value: 50,
                          interpolationToNext: 'linear',
                          dialogueAnchorId: EXTRA.anchorMotion,
                        },
                        { timeMs: 3000, value: 120, interpolationToNext: 'linear' },
                      ],
                    },
                  ],
                },
                controllerTracks: [
                  {
                    controllerId: EXTRA.ctrl1,
                    axis: 'x',
                    keys: [
                      { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                      { timeMs: 1500, value: 0.5, interpolationToNext: 'linear' },
                      { timeMs: 3000, value: 1, interpolationToNext: 'linear' },
                    ],
                  },
                ],
                controllerUnboundRanges: [{ controllerId: EXTRA.ctrl1, startMs: 1500, endMs: 2000 }],
              },
        ),
      },
    ],
  });
}

describe('R004 & R005: Unified anchor dedup, collision safety, controller ripple & lossless retention', () => {
  it('R004: extending dialogue moves event, motion, AND camera anchors EXACTLY ONCE, ripples controllers, and protects BGM', () => {
    const project = buildR004R005Project();
    // Extend dialogue from 1000ms -> 1500ms (+500ms)
    const adjusted = rippleAdjustDialogueDuration(project, {
      shotId: IDS.shot,
      dialogueId: EXTRA.dlg1,
      newEndMs: 1500,
      rippleSubsequent: true,
      protectBgm: true,
    });

    const shot = adjusted.project.shots[0]!;
    // 1. Anchored event moved from 1000 -> 1500 (EXACTLY ONCE, NOT 2000!)
    expect(shot.timelineEvents.find((e) => e.id === EXTRA.evtAnchored)!.startMs).toBe(1500);
    // 2. Unanchored later event rippled from 2500 -> 3000
    expect(shot.timelineEvents.find((e) => e.id === EXTRA.evtLater)!.startMs).toBe(3000);
    // 3. Anchored motion key moved from 1000 -> 1500 (EXACTLY ONCE, NOT 2000!)
    const assetLayer = shot.layers.find((l) => l.id === IDS.layerAsset)!;
    const motionTimes = assetLayer.shotMotion!.tracks[0]!.keys.map((k) => k.timeMs);
    expect(motionTimes).toEqual([0, 1500, 3500]);
    // 4. Anchored camera key moved from 1000 -> 1500 (EXACTLY ONCE, NOT 2000!)
    const camTimes = shot.camera!.keys.map((k) => k.timeMs);
    expect(camTimes).toEqual([0, 1500, 3000]);
    // 5. Controller track keys and unbound range rippled cleanly by +500ms
    expect(assetLayer.controllerTracks![0]!.keys.map((k) => k.timeMs)).toEqual([0, 2000, 3500]);
    expect(assetLayer.controllerUnboundRanges![0]).toEqual({
      controllerId: EXTRA.ctrl1,
      startMs: 2000,
      endMs: 2500,
    });
    // 6. Independent BGM stayed untouched at [0, 4000]
    const bgm = shot.audioClips.find((c) => c.id === EXTRA.clipBgm)!;
    expect(bgm.startMs).toBe(0);
    expect(bgm.endMs).toBe(4000);
    expect(adjusted.protectedBgmIds).toContain(EXTRA.clipBgm);
  });

  it('R004: rejects keyframe timestamp collisions explicitly instead of silently dropping keys', () => {
    const project = buildR004R005Project();
    // Place keys at 1000ms and 1500ms; deleting [1000, 1500] shifts 1500 -> 1000 colliding with existing 1000ms?
    // Delete [500, 1000] keeps 1000? Let's delete [1000, 1500] -> wait, 1000 is inside [1000, 1500),
    // so delete [1042, 1542] leaves 1000ms intact while shifting 1500ms? Better: key at 500ms + key at 1000ms, delete [500, 1000] leaves 500? No, [500, 1000) deletes 500!
    // To collide: key at 500ms, key at 1000ms, delete [542, 1042] or key at 1000ms and 3000ms, delete [1042, 3042]?
    // Easiest exact collision: key at 500ms and key at 1000ms, delete [500+42, 1000]? No, startMs=500, key at 500ms < 500 is false.
    // Put key at 500ms and key at 1000ms; delete startMs=500+1? Wait: quantizeFrame(1000 - 500) = 500;
    // if key1 is at 500ms and delete range is [501, 1001] -> key1 (500 < 501) stays at 500; key2 at 1000 is inside; key3 at 1042 -> 1042-500=542.
    // Actually if key1 is at 500ms and key2 is at 1000ms, delete [500 + 1, 1000]? No, startMs=501, endMs=1001 -> duration=500.
    // Let's put key1 at 500ms and key2 at 1500ms, delete [500 + 1, 1500 + 1] -> wait: 1500 < 1501 so dropped.
    // Put key1 at 500ms and key2 at 1500ms, delete [501, 1500] (duration 999): key1 (500 < 501) stays at 500ms; key2 (1500 >= 1500) shifts to quantizeFrame(1500 - 999 = 501) = 500ms -> COLLIDES with key1!
    const custom = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => ({
        ...s,
        layers: s.layers.map((l) =>
          l.id !== IDS.layerAsset
            ? l
            : {
                ...l,
                shotMotion: {
                  tracks: [
                    {
                      target: { kind: 'layer', layerId: l.id },
                      property: 'transform.offsetX',
                      keys: [
                        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                        { timeMs: 500, value: 20, interpolationToNext: 'linear' },
                        { timeMs: 1500, value: 80, interpolationToNext: 'linear' },
                      ],
                    },
                  ],
                },
              },
        ),
      })),
    });

    expect(() =>
      applyRippleRangeEdit(custom, {
        shotId: IDS.shot,
        action: 'delete-range',
        startMs: 501,
        durationMs: 999,
      }),
    ).toThrow(/同帧碰撞/);
  });

  it('R005: non-destructive shorten preserves straddling in-range performance, protects retained assets from deletion, restores cleanly, and reports key restore collisions without dropping keys', () => {
    const project = buildR004R005Project();

    // 1. Shorten from 4000ms -> 2000ms non-destructively (via ShotService formal entry!)
    const shortenedProj = shotService.setDuration(project, IDS.shot, 2000, { nonDestructive: true });
    const shortShot = shortenedProj.shots[0]!;
    expect(shortShot.durationMs).toBe(2000);

    // Straddling event [1500, 3000] MUST stay active in-range [1500, 2000] AND retained full [1500, 3000]!
    const activeStraddle = shortShot.timelineEvents.find((e) => e.id === EXTRA.evtStraddle)!;
    expect(activeStraddle.startMs).toBe(1500);
    expect(activeStraddle.endMs).toBe(2000);
    expect(
      shortShot.retainedBeyondDuration!.timelineEvents.find((e) => e.id === EXTRA.evtStraddle)!.endMs,
    ).toBe(3000);

    // Straddling SFX audio [1500, 3500] stays active [1500, 2000] AND retained full [1500, 3500]!
    expect(shortShot.audioClips.find((c) => c.id === EXTRA.clipSfx)!.endMs).toBe(2000);
    expect(
      shortShot.retainedBeyondDuration!.audioClips.find((c) => c.id === EXTRA.clipSfx)!.endMs,
    ).toBe(3500);

    // Retained-only check: shorten further to 1200ms so SFX [1500, 3500] is ONLY in retainedBeyondDuration!
    const short1200 = resizeShotDurationNonDestructive(shortenedProj, IDS.shot, 1200).project;
    expect(short1200.shots[0]!.audioClips.some((c) => c.id === EXTRA.clipSfx)).toBe(false);
    // R005 Reference scanner MUST STILL PROTECT RetainedSFX from asset deletion!
    const refs = scanAssetReferences(short1200, EXTRA.audioSfx);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs[0]!.path).toContain('retainedBeyondDuration');

    // Controller key at 3000ms was retained
    expect(short1200.shots[0]!.retainedBeyondDuration!.controllerKeys?.length).toBeGreaterThan(0);

    // JSON save/reopen roundtrip preserves retainedBeyondDuration intact
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(short1200)));

    // Simulate user authoring a brand new camera key at 2500ms after extending partially, or at 1000ms:
    // First extend to 3500ms -> inject an active camera key at 2500ms BEFORE extending from 1200ms -> wait,
    // extend 1200 -> 2000 (keeps cam 2500 retained), then extend 2000 -> 4000 restores full SFX [1500, 3500],
    // full straddle event [1500, 3000], motion key 3000, controller key 3000, and camera key 2500!
    const restoredRes = resizeShotDurationNonDestructive(reopened, IDS.shot, 4000);
    const restoredShot = restoredRes.project.shots[0]!;
    expect(restoredShot.audioClips.find((c) => c.id === EXTRA.clipSfx)!.endMs).toBe(3500);
    expect(restoredShot.timelineEvents.find((e) => e.id === EXTRA.evtStraddle)!.endMs).toBe(3000);
    expect(restoredShot.timelineEvents.find((e) => e.id === EXTRA.evtLater)!.endMs).toBe(3000);
    expect(restoredShot.camera!.keys.some((k) => k.timeMs === 2500)).toBe(true);
    const restoredAssetLayer = restoredShot.layers.find((l) => l.id === IDS.layerAsset)!;
    expect(restoredAssetLayer.controllerTracks![0]!.keys.some((k) => k.timeMs === 3000)).toBe(true);
    expect(restoredShot.retainedBeyondDuration).toBeUndefined();

    // Test restore key collision preservation: shorten to 1200ms, manually inject a conflicting camera key at 1200ms?
    // Better: shorten to 2000ms (retains camera key 2500), then extend directly via low-level with a pre-existing key at 2500ms ->
    // verify restoreConflicts reports the conflict AND keeps BOTH the active key AND the retained key!
    const withConflictSetup = ProjectSchema.parse({
      ...short1200,
      shots: short1200.shots.map((s) => ({
        ...s,
        durationMs: 2600,
        camera: {
          ...s.camera!,
          keys: [
            ...s.camera!.keys,
            { timeMs: 2500, centerX: 500, centerY: 500, zoom: 2, rotationDeg: 0, interpolationToNext: 'linear' },
          ],
        },
      })),
    });
    const conflictRes = resizeShotDurationNonDestructive(withConflictSetup, IDS.shot, 4000);
    expect(conflictRes.restoreConflicts.some((c) => c.kind === 'camera-key' && c.timeMs === 2500)).toBe(true);
    // Active new key (zoom 2) kept AND old retained key (zoom 1.4) preserved in retainedBeyondDuration!
    expect(conflictRes.project.shots[0]!.camera!.keys.find((k) => k.timeMs === 2500)!.zoom).toBe(2);
    expect(
      conflictRes.project.shots[0]!.retainedBeyondDuration!.cameraKeys.find((k) => k.timeMs === 2500)!.zoom,
    ).toBe(1.4);
  });
});

it('R009 restores only the hidden tail and respects edits and removal of visible segments', () => {
  const original = buildR004R005Project();
  const short = resizeShotDurationNonDestructive(original, IDS.shot, 2000).project;
  const shot = short.shots[0]!;
  const edited = ProjectSchema.parse({ ...short, shots: [{ ...shot,
    timelineEvents: shot.timelineEvents.filter(event => event.id !== EXTRA.evtStraddle),
    audioClips: shot.audioClips.map(clip => clip.id === EXTRA.clipSfx ? { ...clip, volume: 0.35 } : clip),
  }] });
  const shorter = resizeShotDurationNonDestructive(edited, IDS.shot, 1200).project;
  const restored = resizeShotDurationNonDestructive(ProjectSchema.parse(JSON.parse(JSON.stringify(shorter))), IDS.shot, 4000).project.shots[0]!;
  expect(restored.timelineEvents.some(event => event.id === EXTRA.evtStraddle)).toBe(false);
  expect(restored.audioClips.find(clip => clip.id === EXTRA.clipSfx)).toMatchObject({
    startMs: 1500, endMs: 3500, volume: 0.35,
  });
});

it('R009 keeps the formal interpolation and straddling event within the remaining duration', () => {
  const project = buildR004R005Project();
  const short = resizeShotDurationNonDestructive(project, IDS.shot, 2000).project;
  const time = 1750;
  const initial = evaluateShotAtTime(project.shots[0]!, time, project).layers.find(layer => layer.id === IDS.layerAsset)!;
  const clipped = evaluateShotAtTime(short.shots[0]!, time, short).layers.find(layer => layer.id === IDS.layerAsset)!;
  expect(clipped).toMatchObject({ x: initial.x, y: initial.y, opacity: initial.opacity });
  expect(evaluateManualCamera(short.shots[0]!, time)).toEqual(evaluateManualCamera(project.shots[0]!, time));
});

it('R016 duplicates the retained projection and its owner IDs, and restores only the copy', () => {
  const base = buildR004R005Project();
  const shot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base, shots: [{ ...shot, camera: { ...shot.camera!,
    keys: shot.camera!.keys.map(key => {
      const next = { ...key };
      if (key.timeMs === 2500) next.dialogueAnchorId = EXTRA.anchorCam;
      else delete next.dialogueAnchorId;
      return next;
    }),
  } }] });
  const shortened = resizeShotDurationNonDestructive(project, IDS.shot, 2000).project;
  const source = shortened.shots[0]!;
  const editor = new EditorProjectStore();
  const store = new ShotStore(editor, shotService);
  editor.open('D:/retained-copy.pandastage', shortened);
  const copy = store.duplicate(source.id).shots[1]!;
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  const sourceTail = source.retainedBeyondDuration!;
  const copyTail = copy.retainedBeyondDuration!;
  const originalLayer = source.layers.find(layer => layer.id === IDS.layerAsset)!;
  const copiedLayer = copy.layers.find(layer => layer.name === originalLayer.name)!;
  const oldClip = sourceTail.audioClips.find(clip => clip.id === EXTRA.clipSfx)!;
  const newClip = copyTail.audioClips.find(clip => clip.assetId === oldClip.assetId)!;
  const newEvent = copyTail.timelineEvents.find(event => event.type === 'opacity')!;
  expect(newClip.id).not.toBe(oldClip.id);
  expect(copy.audioClips.find(clip => clip.id === newClip.id)).toMatchObject({ endMs: 2000 });
  expect(newEvent.id).not.toBe(EXTRA.evtStraddle);
  expect(copy.timelineEvents.find(event => event.id === newEvent.id)).toMatchObject({ layerId: copiedLayer.id, endMs: 2000 });
  expect(copyTail.motionKeys).toEqual(expect.arrayContaining([
    expect.objectContaining({ layerId: copiedLayer.id, target: { kind: 'layer', layerId: copiedLayer.id } }),
  ]));
  const cameraAnchorId = copy.dialogueAnchors?.find(anchor => anchor.target.kind === 'camera')?.id;
  expect(cameraAnchorId).toBeDefined();
  expect(cameraAnchorId).not.toBe(EXTRA.anchorCam);
  expect(copyTail.cameraKeys.find(key => key.timeMs === 2500)?.dialogueAnchorId).toBe(cameraAnchorId);
  expect(copyTail.controllerKeys).toEqual(expect.arrayContaining([expect.objectContaining({
    layerId: copiedLayer.id, controllerId: EXTRA.ctrl1,
  })]));
  const evaluate = (shot: typeof copy, layerId: string) => evaluateShotAtTime(shot, 1750, shortened).layers.find(layer => layer.id === layerId)!;
  expect(evaluate(copy, copiedLayer.id).x).toBeCloseTo(evaluate(source, originalLayer.id).x);
  expect(evaluate(copy, copiedLayer.id).opacity).toBeCloseTo(evaluate(source, originalLayer.id).opacity);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getSnapshot()!.project)));
  const restored = resizeShotDurationNonDestructive(reopened, copy.id, 4000).project;
  expect(restored.shots[1]!.audioClips.find(clip => clip.id === newClip.id)?.endMs).toBe(3500);
  expect(restored.shots[1]!.timelineEvents.find(event => event.id === newEvent.id)?.endMs).toBe(3000);
  expect(restored.shots[0]).toEqual(source);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.shots).toEqual([source]);
  store.dispose();
});

it('R016 keeps the template audio policy and can restore hidden tails after an independent round-trip', () => {
  const short = resizeShotDurationNonDestructive(buildR004R005Project(), IDS.shot, 1200).project;
  let project = shotService.saveShotTemplate(short, IDS.shot, { name: '带音效', includeNonDialogueAudio: true });
  project = shotService.saveShotTemplate(project, IDS.shot, { name: '无音效', includeNonDialogueAudio: false });
  const [withAudio, muted] = project.shotTemplates!;
  expect(muted!.snapshot.retainedBeyondDuration?.audioClips).toEqual([]);
  expect(withAudio!.snapshot.retainedBeyondDuration?.audioClips.map(clip => clip.role).sort()).toEqual(['bgm', 'sfx']);
  const templateOnly = ProjectSchema.parse({ ...project, shots: [] });
  expect(scanAssetReferences(templateOnly, EXTRA.audioSfx).some(ref => ref.path.includes('retainedBeyondDuration'))).toBe(true);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(templateOnly)));
  const fromTemplate = shotService.createShotFromTemplate(reopened, withAudio!.id, { durationMs: 4000 }).shots[0]!;
  const restored = fromTemplate.audioClips.find(clip => clip.assetId === EXTRA.audioSfx)!;
  expect(restored).toMatchObject({ startMs: 1500, endMs: 3500 });
  expect(restored.id).not.toBe(withAudio!.snapshot.retainedBeyondDuration!.audioClips.find(clip => clip.assetId === EXTRA.audioSfx)!.id);
  expect(fromTemplate.dialogues).toEqual([]);
});
