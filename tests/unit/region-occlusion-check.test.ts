import { createHash } from 'node:crypto';
import { readRigidOcclusionContour } from '../../src/main/ipc/desktop-automation-occlusion-contour';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { readEditorialEyeReview, readRehearsalPerformanceReview } from '../../src/main/ipc/desktop-automation-performance-review';
import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { inspectRegionOcclusion } from '../../src/domain/services/RegionOcclusionCheckService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildBagFlightFixture() {
  const base = buildProject();
  const bagAssetId = '10000000-0000-4000-8000-000000007001';
  const bagLayerId = '20000000-0000-4000-8000-000000007001';
  const project = ProjectSchema.parse({
    ...base,
    fps: 24,
    assets: [
      ...base.assets,
      { id: bagAssetId, kind: 'image' as const, usage: 'prop' as const, keywords: [], name: '麻袋', relativePath: 'assets/bag.png', mimeType: 'image/png' as const, width: 200, height: 200, sha256: 'a'.repeat(64) },
    ],
    shots: base.shots.map((s, idx) => idx !== 0 ? s : {
      ...s,
      name: '16 我刚提的新门',
      durationMs: 3208,
      layers: [
        ...s.layers,
        {
          id: bagLayerId,
          name: '麻袋',
          zIndex: 50,
          visible: true,
          locked: false,
          x: 200,
          y: 300,
          scaleX: 1,
          scaleY: 1,
          anchor: 'center' as const,
          flipX: false,
          opacity: 1,
          source: { kind: 'asset' as const, assetId: bagAssetId },
          shotMotion: {
            tracks: [
              {
                target: { kind: 'layer' as const, layerId: bagLayerId },
                property: 'transform.offsetX' as const,
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(10, 24), value: 300, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(20, 24), value: 600, interpolationToNext: 'linear' as const },
                ],
              },
              {
                target: { kind: 'layer' as const, layerId: bagLayerId },
                property: 'transform.offsetY' as const,
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  // Mid-flight at frame 10 crosses eye region (500, 300)
                  { timeMs: frameTimeMs(10, 24), value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(20, 24), value: 300, interpolationToNext: 'linear' as const },
                ],
              },
            ],
          },
        },
      ],
    }),
  });
  return { project, shotId: IDS.shot, bagLayerId, bagAssetId };
}

describe('region occlusion inspection (#2139)', () => {
  it('respects a clear centre inside a moving prop and the actual trial viewpoint (#2569)', () => {
    const f = buildBagFlightFixture();
    const input = { shotId: f.shotId, occluderLayerId: f.bagLayerId,
      eyeRegion: { x: 470, y: 270, width: 60, height: 60 }, firstFrame: 10, lastFrame: 10,
      opaqueBoundsByAssetId: { [f.bagAssetId]: { x: 0, y: 0, width: 1, height: 1 } } };
    const pixels = { width: 200, height: 200, data: new Uint8ClampedArray(200 * 200 * 4) };
    pixels.data[3] = 255;
    pixels.data[pixels.data.length - 1] = 255;
    const alpha = { [f.bagAssetId]: pixels };
    const inspect = (centerX = f.project.width / 2) => inspectRegionOcclusion(f.project, input,
      new Set(), 'static', { alpha, camera: { centerX, centerY: f.project.height / 2, zoom: 1, rotationDeg: 0 } });
    expect(inspect().status).toBe('clear');
    pixels.data[(100 * 200 + 100) * 4 + 3] = 194;
    expect(inspect()).toMatchObject({ status: 'occluded', evidence: 'geometric-suspicion' });
    expect(inspect(f.project.width / 2 + 300).status).toBe('clear');
  });
  it('flags suspicious range, jumps to peak occluded frame, compares across takes, and excludes transparent margins', () => {
    const f = buildBagFlightFixture();
    // Eye region centered at (500, 300)
    const eyeRegion = { x: 470, y: 270, width: 60, height: 60 };

    // Fork a clear trajectory take that keeps the exact same landing point (800, 600) at frame 20
    // but arcs below the eyes (y=550) at frame 10
    let withTakes = editShotTake(f.project, f.shotId, { kind: 'fork', name: '绕眼版' });
    const origTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '原版')!.id;
    const clearTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '绕眼版')!.id;
    withTakes = preserveShotTakes(withTakes, ProjectSchema.parse({
      ...withTakes,
      shots: withTakes.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
          ...l,
          shotMotion: {
            tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetY' ? t : {
              ...t,
              keys: t.keys.map(k => k.timeMs === frameTimeMs(10, 24) ? { ...k, value: 280 } : k),
            }),
          },
        }),
      }),
    }));
    withTakes = editShotTake(withTakes, f.shotId, { kind: 'switch', takeId: origTakeId });

    // 1. Original path occludes eyes around frame 10, candidate take is clear
    const report = inspectRegionOcclusion(withTakes, {
      shotId: f.shotId,
      occluderLayerId: f.bagLayerId,
      eyeRegion,
      firstFrame: 0,
      lastFrame: 20,
      compareTakeId: clearTakeId,
    });
    expect(report.status).toBe('occluded');
    expect(report.blocksWorkflow).toBe(false);
    expect(report.suspiciousRanges.length).toBeGreaterThan(0);
    expect(report.mostObviousFrame).not.toBeNull();
    expect(report.mostObviousFrame!.frame).toBe(10);
    expect(report.mostObviousFrame!.adjacentFrames).toEqual([9, 11]);
    expect(report.comparison).toMatchObject({ takeId: clearTakeId, takeName: '绕眼版', status: 'clear', mostObviousFrame: null });

    // 2. Transparent margin exclusion: if opaque content only sits in bottom 10% (y: 0.9..1.0) of the 200x200 PNG,
    // an eye region touching only the transparent top margin is NOT falsely reported
    const topMarginEye = { x: 470, y: 205, width: 60, height: 30 };
    const withoutOpaqueBounds = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion: topMarginEye, firstFrame: 8, lastFrame: 12,
    });
    expect(withoutOpaqueBounds.status).toBe('occluded');
    const withOpaqueBounds = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion: topMarginEye, firstFrame: 8, lastFrame: 12,
      opaqueBoundsByAssetId: { [f.bagAssetId]: { x: 0.2, y: 0.85, width: 0.6, height: 0.15 } },
    });
    expect(withOpaqueBounds.status).toBe('clear');
  });

  it('does not report a rotated transparent corner or a lower drawing plane, and identifies the selected layers in the digest', () => {
    const f = buildBagFlightFixture();
    const rotated = ProjectSchema.parse({
      ...f.project, shots: f.project.shots.map(shot => ({
        ...shot, layers: shot.layers.map(layer => layer.id === f.bagLayerId
          ? { ...layer, x: 500, y: 300, rotationDeg: 45, shotMotion: undefined } : layer),
      })),
    });
    const input = { shotId: f.shotId, occluderLayerId: f.bagLayerId, firstFrame: 0, lastFrame: 0,
      eyeRegion: { x: 620, y: 420, width: 10, height: 10 } };
    // Within AABB but outside the true transformed quadrilateral.
    expect(inspectRegionOcclusion(rotated, input).status).toBe('clear');
    const crossing = { ...input, eyeRegion: { x: 495, y: 295, width: 10, height: 10 } };
    const hit = inspectRegionOcclusion(rotated, crossing);
    expect(hit.status).toBe('occluded');
    const withSubject = inspectRegionOcclusion(rotated, { ...crossing, subjectLayerId: IDS.layerChar });
    expect(withSubject.checkDigest).not.toBe(hit.checkDigest);
    const behind = ProjectSchema.parse({
      ...rotated, shots: rotated.shots.map(shot => ({
        ...shot, layers: shot.layers.map(layer => layer.id === f.bagLayerId ? { ...layer, zIndex: 1 } :
          layer.id === IDS.layerAsset ? { ...layer, zIndex: 3 } : layer),
      })),
    });
    expect(inspectRegionOcclusion(behind, { ...crossing, subjectLayerId: IDS.layerChar }).status).toBe('clear');
    expect(inspectRegionOcclusion(rotated, crossing, new Set([f.bagAssetId])).status).toBe('unverified');
  });

  it('keeps unmeasured actual replacement asset frames unknown rather than accepting an authored source bound', () => {
    const f = buildBagFlightFixture();
    const alternate = ProjectSchema.parse({
      ...f.project, shots: f.project.shots.map(shot => ({
        ...shot, timelineEvents: [{ id: '70000000-0000-4000-8000-000000000001', type: 'expression', layerId: IDS.layerChar,
          expressionId: IDS.expressionAngry, startMs: frameTimeMs(1, 24), endMs: frameTimeMs(1, 24) }],
      })),
    });
    const result = inspectRegionOcclusion(alternate, {
      shotId: f.shotId, occluderLayerId: IDS.layerChar, firstFrame: 0, lastFrame: 2,
      eyeRegion: { x: 490, y: 590, width: 20, height: 20 },
      opaqueBoundsByAssetId: { [IDS.assetChar]: { x: 0, y: 0, width: 1, height: 1 } },
    }, new Set());
    expect(result.suspiciousFrames.map(row => row.frame)).toEqual([0]);
    expect(result.unverifiedRanges).toEqual([{ firstFrame: 1, lastFrame: 2, reason: expect.stringContaining('透明边界') }]);
  });

  it('checks manual camera projection, bounds out-of-duration frames, supports intentional ignore, and invalidates digest after undoable tweak', () => {
    const f = buildBagFlightFixture();
    const eyeRegion = { x: 470, y: 270, width: 60, height: 60 };

    // The same world eye rectangle is projected through the formal manual camera.
    const withCam = ProjectSchema.parse({
      ...f.project,
      shots: f.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 640, centerY: 360, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' as const }] },
      }),
    });
    const camReport = inspectRegionOcclusion(withCam, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion: { x: 756, y: 432, width: 72, height: 72 }, firstFrame: 0, lastFrame: 20,
    });
    expect(camReport.status).toBe('occluded');
    expect(camReport.mostObviousFrame?.frame).toBe(10);
    expect(camReport.evidence).toBe('geometric-suspicion');
    expect(camReport.unverifiedRanges).toEqual([]);
    const long = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 100, lastFrame: Number.MAX_SAFE_INTEGER,
    });
    expect(long.unverifiedRanges).toEqual([{ firstFrame: 100, lastFrame: Number.MAX_SAFE_INTEGER, reason: expect.stringContaining('超出') }]);

    // Intentional occlusion can be ignored without modifying animation
    const baseReport = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
    });
    const ignoredReport = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
      ignoredFrames: baseReport.suspiciousFrames.map(row => row.frame),
    });
    expect(ignoredReport.status).toBe('clear');
    expect(ignoredReport.ignoredFrames).toEqual(baseReport.suspiciousFrames.map(row => row.frame));

    // Tweaking mid-flight frame 10 updates checkDigest and clears occlusion while keeping landing point at frame 20 unchanged; undoable
    editorProjectStore.open('C:/synthetic-occlusion.pandastage', f.project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => ProjectSchema.parse({
        ...project,
        shots: project.shots.map(s => s.id !== f.shotId ? s : {
          ...s,
          layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
            ...l,
            shotMotion: {
              tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetY' ? t : {
                ...t,
                keys: t.keys.map(k => k.timeMs === frameTimeMs(10, 24) ? { ...k, value: 280 } : k),
              }),
            },
          }),
        }),
      }), '微调麻袋途中一帧避开眼部');
      const afterTweak = inspectRegionOcclusion(editorProjectStore.getSnapshot()!.project, {
        shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
      });
      expect(afterTweak.status).toBe('clear');
      expect(afterTweak.checkDigest).not.toBe(baseReport.checkDigest);
      // Landing key at frame 20 untouched
      const yKeys = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === f.bagLayerId)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys;
      expect(yKeys.find(k => k.timeMs === frameTimeMs(20, 24))!.value).toBe(300);
      // Undo restores original trajectory and digest
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.shots);
    } finally {
      editorProjectStore.clear();
    }
  });
});


it('keeps a transparent interior and semi-transparent source as geometric suspicion, never actual eye-cover proof', async () => {
  const f = buildBagFlightFixture();
  const data = new Uint8Array(200 * 200 * 4);
  // Authored opaque bounds include the clear interior; no rectangle can decide
  // whether this ring actually covers the eyes after compositing.
  for (let y = 0; y < 200; y++) for (let x = 0; x < 200; x++) {
    const edge = x < 20 || x >= 180 || y < 20 || y >= 180;
    data[(y * 200 + x) * 4 + 3] = edge ? 128 : 0;
  }
  const png = encodeRgbaPng({ width: 200, height: 200, data });
  const project = ProjectSchema.parse({ ...f.project, assets: f.project.assets.map(asset => asset.id === f.bagAssetId
    ? { ...asset, sha256: createHash('sha256').update(png).digest('hex') } : asset) });
  const lane = { id: f.shotId, version: 1, project, shot: project.shots[0]! };
  const rules = { eyeOcclusion: { occluderLayerId: f.bagLayerId, subjectLayerId: IDS.layerChar,
    eyeRegion: { x: 470, y: 270, width: 60, height: 60 } } };
  const known = await readRehearsalPerformanceReview('test', { getByteLength: async () => png.length,
    read: async () => ({ bytes: png, mimeType: 'image/png' }) }, rules, lane, 8, 12, undefined, 'static');
  expect(known.eye).toMatchObject({ evidence: 'geometric-suspicion', status: 'occluded',
    peak: { frame: 10 }, peakPictureFrames: [10, 9, 11].map(frame => ({ frame, timeMs: frameTimeMs(frame, 24) })) });
  const missing = await readRehearsalPerformanceReview('test', { getByteLength: async () => png.length,
    read: async () => { throw Error('fixture missing'); } }, rules, lane, 8, 12, undefined, 'static');
  expect(missing.eye).toMatchObject({ evidence: 'geometric-suspicion', status: 'unverified' });
  expect(missing.eye?.peakPictureFrames).toBeUndefined();
});

it('binds output eye evidence to the selected repeated appearance and never rounds foreign or off-grid frames', async () => {
  const f = buildBagFlightFixture();
  const png = encodeRgbaPng({ width: 200, height: 200, data: new Uint8Array(200 * 200 * 4).fill(255) });
  const sequenceId = '70000000-0000-4000-8000-000000000010';
  const first = '70000000-0000-4000-8000-000000000011', second = '70000000-0000-4000-8000-000000000012';
  const project = ProjectSchema.parse({ ...f.project, assets: f.project.assets.map(asset => asset.id === f.bagAssetId
    ? { ...asset, sha256: createHash('sha256').update(png).digest('hex') } : asset),
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复出镜', occurrences: [
      { id: first, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 500 },
      { id: second, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000 },
    ] }] });
  const rules = { eyeOcclusion: { occluderLayerId: f.bagLayerId, subjectLayerId: IDS.layerChar,
    eyeRegion: { x: 470, y: 270, width: 60, height: 60 } } };
  const media = { getByteLength: async () => png.length, read: async () => ({ bytes: png, mimeType: 'image/png' }) };
  const lane = { id: first, version: 2, project, shot: project.shots[0]! };
  const result = await readEditorialEyeReview('test', media, rules, lane, [9, 21, 22], sequenceId, second, 'static');
  expect(result.eye).toMatchObject({
    outputScope: { sequenceId, occurrenceId: second, candidateId: first, candidateVersion: 2 },
    peak: { frame: 21, timeMs: 875 },
    checkedRanges: [{ firstFrame: 21, lastFrame: 21 }],
    unverifiedRanges: [{ firstFrame: 9, lastFrame: 9 }, { firstFrame: 22, lastFrame: 22 }],
  });
});

it('checks actual retained pixels against opaque rigid silhouettes, retaining notch, same-color and semitransparent distinctions', async () => {
  const base = buildProject();
  const frontId = '70000000-0000-4000-8000-000000000020';
  const red = [220, 10, 10, 255], blue = [10, 10, 220, 255];
  const back = encodeRgbaPng({ width: 4, height: 4, data: Uint8Array.from(Array.from({ length: 16 }, () => red).flat()) });
  const frontData = Uint8Array.from(Array.from({ length: 16 }, (_, i) => i === 1 ? [0, 0, 0, 0]
    : i === 2 ? red : i === 3 ? [10, 10, 220, 128] : blue).flat());
  const front = encodeRgbaPng({ width: 4, height: 4, data: frontData });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const source = base.assets.find(asset => asset.id === IDS.assetBg)!;
  const project = ProjectSchema.parse({ ...base, assets: [
    ...base.assets.filter(asset => asset.id !== IDS.assetBg), { ...source, width: 4, height: 4, sha256: hash(back) },
    { ...source, id: frontId, relativePath: 'assets/occluder.png', width: 4, height: 4, sha256: hash(front) },
  ], shots: [{ ...base.shots[0]!, backgroundLayerId: null, timelineEvents: [], dialogues: [], layers: [
    { ...base.shots[0]!.layers[0]!, x: 102, y: 102 },
    { ...base.shots[0]!.layers[1]!, x: 102, y: 102, source: { kind: 'asset', assetId: frontId } },
  ] }] });
  const shot = project.shots[0]!;
  const data = new Uint8Array(project.width * project.height * 4);
  for (let y = 100; y < 104; y++) for (let x = 100; x < 104; x++) {
    const i = (y - 100) * 4 + x - 100;
    data.set(i === 1 || i === 2 ? red : i === 3 ? [115, 10, 115, 255] : blue, (y * project.width + x) * 4);
  }
  const output = encodeRgbaPng({ width: project.width, height: project.height, data });
  const media = { getByteLength: async (_root: string, asset: typeof source) => asset.id === frontId ? front.length : back.length,
    read: async (_root: string, _project: typeof project, asset: typeof source) => ({ bytes: asset.id === frontId ? front : back, mimeType: 'image/png' }) };
  const rule = { occluderLayerId: IDS.layerAsset, subjectLayerId: IDS.layerBg, eyeRegion: { x: 100, y: 100, width: 4, height: 4 } };
  const actual = await readRigidOcclusionContour('test', media, project, shot, 0, 0, rule, output, 'static');
  expect(actual).toMatchObject({ coveredPixels: 13, exposedPixels: 1, unknownPixels: 2, pngSha256: hash(output) });
  // A source-matching alpha footprint is not evidence if the composed colors differ.
  data.set(red, (100 * project.width + 100) * 4);
  const changed = encodeRgbaPng({ width: project.width, height: project.height, data });
  expect(await readRigidOcclusionContour('test', media, project, shot, 0, 0, rule, changed, 'static'))
    .toMatchObject({ coveredPixels: 12, exposedPixels: 1, unknownPixels: 3 });
  expect(await readRigidOcclusionContour('test', media, project, { ...shot, layers: [
    ...shot.layers, { ...shot.layers[1]!, id: '70000000-0000-4000-8000-000000000021' },
  ] }, 0, 0, rule, output, 'static')).toBeUndefined();
});
