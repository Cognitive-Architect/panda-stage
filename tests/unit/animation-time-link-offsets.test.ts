// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { resolveLayerAnimationTimeLink, setLayerAnimationTimeLink, signedFrameOffsetMs, stepSignedFrameOffsetMs } from '../../src/domain';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { evaluateExportShotAtTime, evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { IDS } from './domain/testProject';
import { ACTION_EVENT_1, FRAME_ASSET_0, FRAME_ASSET_1, FRAME_ASSET_2, FRAME_ASSET_3, build24FpsOffsetProject, evalAnim, registerRegressionCleanup } from './canvas-temporal-preview-fixtures';

registerRegressionCleanup();

describe("Signed frame offsets and time-linked visibility", () => {
  describe('P2-01 (#1403): signed author-frame offset arithmetic & out-of-bounds visibility', () => {
    it('shifts frame-aligned 42ms +1 frame to exact 83ms (not 84ms), 83ms -1 frame to 42ms, and keeps arbitrary ms offsets unquantized', () => {
      // 42ms (frame 1) + 1 frame (+42ms) => 83ms (frame 2), preserving 23-frame span to 1042ms
      const plus1 = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ flaGraphic: true, event: { startMs: 42, endMs: 1_000 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: stepSignedFrameOffsetMs(0, 1), // +42ms
        },
      );
      const plus1Layer = plus1.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!;
      expect(resolveLayerAnimationTimeLink(plus1.shots[0]!, plus1Layer)).toMatchObject({
        status: 'active',
        offsetMs: 42,
        startMs: 83,
        endMs: 1_042,
        visibleStartMs: 83,
        visibleEndMs: 1_042,
        outOfShotBounds: false,
      });
      // First visible at 83ms (author frame 2), NOT 84ms!
      expect(evalAnim(plus1, 42).visible).toBe(false);
      expect(evalAnim(plus1, 82).visible).toBe(false);
      expect(evalAnim(plus1, 83)).toMatchObject({ visible: true, assetId: FRAME_ASSET_0 });
      expect(evalAnim(plus1, 125)).toMatchObject({ visible: true, assetId: FRAME_ASSET_1 });
      // 60fps formal export at 83ms (frame 5 at 60fps) matches author frame 0
      expect(
        evaluateExportShotAtTime(plus1, plus1.shots[0]!, 66).layers.find((l) => l.id === IDS.animationLayer)!.visible,
      ).toBe(false);
      expect(
        evaluateExportShotAtTime(plus1, plus1.shots[0]!, 83).layers.find((l) => l.id === IDS.animationLayer),
      ).toMatchObject({ visible: true, assetId: FRAME_ASSET_0 });

      // 83ms (frame 2) - 1 frame (-42ms) => 42ms (frame 1), preserving span to 958ms
      const minus1 = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ flaGraphic: true, event: { startMs: 83, endMs: 1_000 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: stepSignedFrameOffsetMs(0, -1), // -42ms
        },
      );
      expect(
        resolveLayerAnimationTimeLink(
          minus1.shots[0]!,
          minus1.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({
        status: 'active',
        startMs: 42,
        endMs: 958,
      });
      expect(evalAnim(minus1, 41).visible).toBe(false);
      expect(evalAnim(minus1, 42)).toMatchObject({ visible: true, assetId: FRAME_ASSET_0 });
      expect(evalAnim(minus1, 83)).toMatchObject({ visible: true, assetId: FRAME_ASSET_1 });

      // Multi-frame +2 (83ms) on 83ms => 167ms (frame 4, not 166ms)
      const plus2 = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ event: { startMs: 83, endMs: 250 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: signedFrameOffsetMs(2), // +83ms
        },
      );
      expect(
        resolveLayerAnimationTimeLink(
          plus2.shots[0]!,
          plus2.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({ startMs: 167, endMs: 333 });

      // Arbitrary non-grid +200ms / -200ms preserves exact millisecond offset and duration
      const plus200 = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ event: { startMs: 1_000, endMs: 1_500 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: 200,
        },
      );
      expect(
        resolveLayerAnimationTimeLink(
          plus200.shots[0]!,
          plus200.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({ startMs: 1_200, endMs: 1_700 });

      const minus200 = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ event: { startMs: 1_000, endMs: 1_500 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: -200,
        },
      );
      expect(
        resolveLayerAnimationTimeLink(
          minus200.shots[0]!,
          minus200.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({ startMs: 800, endMs: 1_300 });
    });

    it('hides completely out-of-bounds links (including startMs === shot.durationMs), preserves cross-zero clock, and keeps explicit graphic-playback priority', () => {
      // Exact shot.durationMs boundary: event [1000, 2000) + 1000ms => [2000, 3000) on durationMs=2000
      const atShotEnd = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ flaGraphic: true, shotDurationMs: 2_000, event: { startMs: 1_000, endMs: 2_000 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: 1_000,
        },
      );
      const endLayer = atShotEnd.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!;
      expect(resolveLayerAnimationTimeLink(atShotEnd.shots[0]!, endLayer)).toMatchObject({
        status: 'active',
        startMs: 2_000,
        endMs: 3_000,
        visibleStartMs: 2_000,
        visibleEndMs: 2_000,
        outOfShotBounds: true,
      });
      // Evaluating right at shot.durationMs (2000ms) MUST be invisible (not erroneously shown!)
      expect(evalAnim(atShotEnd, 0).visible).toBe(false);
      expect(evalAnim(atShotEnd, 1_999).visible).toBe(false);
      expect(evalAnim(atShotEnd, 2_000).visible).toBe(false);
      expect(
        evaluateFormalExportFrame(atShotEnd, atShotEnd.shots[0]!, 2_000, []).evaluatedShot.layers.find(
          (l) => l.id === IDS.animationLayer,
        ),
      ).toBeUndefined();

      // Completely before shot start: [0, 500) - 500ms => [-500, 0)
      const beforeShot = setLayerAnimationTimeLink(
        build24FpsOffsetProject({ flaGraphic: true, shotDurationMs: 2_000, event: { startMs: 0, endMs: 500 } }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: -500,
        },
      );
      expect(evalAnim(beforeShot, 0).visible).toBe(false);
      expect(
        resolveLayerAnimationTimeLink(
          beforeShot.shots[0]!,
          beforeShot.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({ status: 'active', outOfShotBounds: true });

      // Cross-zero frame-aligned window: [42, 1000) - 2 frames (-83ms) => [-42, 917)
      // At t=0: 1 frame already elapsed -> FRAME_ASSET_1 (clock NOT reset to 0!)
      const crossZero = setLayerAnimationTimeLink(
        build24FpsOffsetProject({
          flaGraphic: true,
          event: { startMs: 42, endMs: 1_000 },
          extraEvents: [
            {
              id: randomUUID(),
              layerId: IDS.animationLayer,
              type: 'graphic-playback',
              animationId: IDS.animation,
              startMs: 125,
              endMs: 250,
              playbackStartMs: 125,
              range: { firstFrame: 0, lastFrame: 3 },
              playback: { mode: 'single-frame', endBehavior: 'hold' },
              firstFrame: 3,
            },
          ],
        }),
        IDS.shot,
        IDS.animationLayer,
        {
          kind: 'character-action',
          sourceLayerId: IDS.layerChar,
          eventId: ACTION_EVENT_1,
          offsetMs: signedFrameOffsetMs(-2), // -83ms
        },
      );
      expect(
        resolveLayerAnimationTimeLink(
          crossZero.shots[0]!,
          crossZero.shots[0]!.layers.find((l) => l.id === IDS.animationLayer)!,
        ),
      ).toMatchObject({
        status: 'active',
        startMs: -42,
        endMs: 917,
        visibleStartMs: 0,
        visibleEndMs: 917,
        outOfShotBounds: false,
      });
      expect(evalAnim(crossZero, 0)).toMatchObject({ visible: true, assetId: FRAME_ASSET_1 });
      expect(evalAnim(crossZero, 42)).toMatchObject({ visible: true, assetId: FRAME_ASSET_2 });
      // Explicit graphic-playback event at [125, 250) retains priority with firstFrame=3
      expect(evalAnim(crossZero, 125)).toMatchObject({ visible: true, assetId: FRAME_ASSET_3 });
      // Export preparation collects resources for cross-zero window
      const media = new Set(collectExportPreparationMedia(crossZero).map((m) => m.asset.id));
      expect(media.has(FRAME_ASSET_1)).toBe(true);
      expect(media.has(FRAME_ASSET_3)).toBe(true);
    });
  });
});
