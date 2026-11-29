import { describe, expect, it } from 'vitest';
import {
  evaluatePinWarpMesh,
  pinWarpRectForImage,
  seedPinWarpPoints,
  type EvaluatedPinWarpMesh,
  type PinWarpPoint,
} from '../../src/domain';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import type { StageRenderPart } from '../../src/shared/stage/render-model';
import {
  createPinWarpMeshCacheFingerprint,
  createStageCompositeCacheSignature,
} from '../../src/renderer/stage/compositeCacheSignature';
import { resolvePinWarpDrawBounds } from '../../src/renderer/stage/pinWarpCanvas';
import {
  createPinWarpEditSession,
  createPinWarpEditorDraft,
  isPinWarpEditSessionCurrent,
  pinWarpEditorStateKey,
  resolvePinWarpEditorFrame,
  type PinWarpEditOwnership,
  type PinWarpEditSessionDescriptor,
} from '../../src/renderer/features/canvas/pinWarpEditorFrame';
import type { SelectableLayerPinWarp } from '../../src/renderer/features/canvas/SelectableLayer';

/**
 * #1472 F2: while a pin handle is dragged, the draft mesh must drive the same
 * bounds + cache fingerprint the formal Stage/Preview/Export effect cache uses.
 * These tests pin the pure frame resolver the editor bitmap and its live effect
 * cache both read.
 */
const IMAGE_RECT = pinWarpRectForImage(400, 300)!;
const MESH = { columns: 3, rows: 2 };
const PLAIN_BOUNDS = { ...IMAGE_RECT };

/** #1479 G2: ownership captured at drag start and bound to the draft. */
const OWNERSHIP: PinWarpEditOwnership = {
  shotId: 'shot-1',
  layerId: 'layer-1',
  timeMs: 500,
  eligible: true,
};
const SESSION_ID = 7;
const SESSION = createPinWarpEditSession(SESSION_ID, OWNERSHIP)!;

function evaluatedMesh(pins: readonly PinWarpPoint[]): EvaluatedPinWarpMesh {
  const result = evaluatePinWarpMesh({
    restPins: seedPinWarpPoints(IMAGE_RECT),
    pins,
    mesh: MESH,
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('Expected a valid mesh.');
  return result.mesh;
}

function pinWarpFixture(
  committedPins?: readonly PinWarpPoint[],
): SelectableLayerPinWarp {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const pins = committedPins ?? restPins;
  return {
    mesh: MESH,
    restPins,
    pins,
    rect: IMAGE_RECT,
    committed: evaluatedMesh(pins),
  };
}

function withPin(
  restPins: readonly PinWarpPoint[],
  pinIndex: number,
  point: PinWarpPoint,
): PinWarpPoint[] {
  return restPins.map((pin, index) =>
    index === pinIndex ? { x: point.x, y: point.y } : { x: pin.x, y: pin.y },
  );
}

/** One ordinary single-image Stage part, enough for the #1471 signature input. */
function stagePart(): StageRenderPart {
  return {
    id: 'pin-warp-part',
    slot: 'single',
    drawOrder: 0,
    asset: {
      id: 'pin-warp-asset',
      kind: 'image',
      name: 'pin-warp',
      relativePath: 'assets/pin-warp.png',
      mimeType: 'image/png',
      width: IMAGE_RECT.width,
      height: IMAGE_RECT.height,
    },
    sourceUrl: 'blob:pin-warp:v1',
    render: {
      id: 'pin-warp-part',
      assetId: 'pin-warp-asset',
      isBackground: false,
      listening: false,
      x: 0,
      y: 0,
      width: IMAGE_RECT.width,
      height: IMAGE_RECT.height,
      offsetX: IMAGE_RECT.width / 2,
      offsetY: IMAGE_RECT.height / 2,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      visible: true,
      zIndex: 0,
      coverScale: null,
    },
  };
}

/** The #1471 composite/effect signature the editor effect cache mirrors. */
function effectCacheSignature(
  mesh: EvaluatedPinWarpMesh,
  visualBounds: { x: number; y: number; width: number; height: number },
): string {
  const part = stagePart();
  return createStageCompositeCacheSignature({
    ownerLayerId: 'pin-warp-layer',
    composite: false,
    complete: true,
    visualBounds,
    headGroup: null,
    orderedParts: [part],
    images: new Map([[part.id, {}]]),
    layerEffects: {
      effects: { ...defaultLayerVisualEffects, blur: 3, glow: { radius: 6, color: '#fff4ad' } },
      resources: [],
    },
    pinWarp: {
      status: 'valid',
      mesh,
      pins: seedPinWarpPoints(IMAGE_RECT),
      mode: 'exact',
    },
  });
}

describe('pin-warp editor draft frame (#1472 F2)', () => {
  it('starts from the committed mesh and the shared deformed draw bounds', () => {
    const pinWarp = pinWarpFixture();
    const frame = resolvePinWarpEditorFrame({
      pinWarp,
      draft: null,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    expect(frame.previewing).toBe(false);
    expect(frame.pins).toEqual(pinWarp.pins);
    expect(frame.mesh).toBe(pinWarp.committed);
    expect(frame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
  });

  it('makes the draft mesh drive the effect-cache signature and draw bounds, then reverts on clear', () => {
    const pinWarp = pinWarpFixture();
    const committedBounds = resolvePinWarpDrawBounds(
      PLAIN_BOUNDS,
      pinWarp.committed,
    );
    const committedFingerprint = createPinWarpMeshCacheFingerprint(
      pinWarp.committed,
    );
    const committedSignature = effectCacheSignature(
      pinWarp.committed,
      committedBounds,
    );
    const pin = pinWarp.restPins[1]!;

    const firstPoint = { x: pin.x + 30, y: pin.y + 24 };
    const firstDraft = createPinWarpEditorDraft(
      null,
      SESSION_ID,
      pinWarp,
      1,
      firstPoint,
    );
    const firstFrame = resolvePinWarpEditorFrame({
      pinWarp,
      draft: firstDraft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });
    const secondPoint = { x: pin.x - 42, y: pin.y + 66 };
    const secondDraft = createPinWarpEditorDraft(
      firstDraft,
      SESSION_ID,
      pinWarp,
      1,
      secondPoint,
    );
    const secondFrame = resolvePinWarpEditorFrame({
      pinWarp,
      draft: secondDraft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    // Two draft positions paint two different deformed meshes + rects.
    expect(firstFrame.previewing).toBe(true);
    expect(secondFrame.previewing).toBe(true);
    expect(firstFrame.pins[1]).toEqual(firstPoint);
    expect(secondFrame.pins[1]).toEqual(secondPoint);
    const firstFingerprint = createPinWarpMeshCacheFingerprint(firstFrame.mesh);
    const secondFingerprint = createPinWarpMeshCacheFingerprint(
      secondFrame.mesh,
    );
    expect(firstFingerprint).not.toBe(committedFingerprint);
    expect(secondFingerprint).not.toBe(committedFingerprint);
    expect(secondFingerprint).not.toBe(firstFingerprint);
    expect(firstFrame.bounds).not.toEqual(committedBounds);
    expect(secondFrame.bounds).not.toEqual(firstFrame.bounds);
    expect(firstFrame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, firstFrame.mesh),
    );
    expect(secondFrame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, secondFrame.mesh),
    );

    // The formal #1471 signature (the one Preview/Export reuse) also changes,
    // so an existing effect cache cannot stay frozen on the old pose.
    expect(
      effectCacheSignature(firstFrame.mesh, firstFrame.bounds),
    ).not.toBe(committedSignature);
    expect(
      effectCacheSignature(secondFrame.mesh, secondFrame.bounds),
    ).not.toBe(effectCacheSignature(firstFrame.mesh, firstFrame.bounds));

    // Clearing the draft (pointer-up/cancel) restores the exact committed frame,
    // including the effect cache input.
    const cleared = resolvePinWarpEditorFrame({
      pinWarp,
      draft: null,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });
    expect(cleared.previewing).toBe(false);
    expect(cleared.mesh).toBe(pinWarp.committed);
    expect(cleared.bounds).toEqual(committedBounds);
    expect(createPinWarpMeshCacheFingerprint(cleared.mesh)).toBe(
      committedFingerprint,
    );
    expect(effectCacheSignature(cleared.mesh, cleared.bounds)).toBe(
      committedSignature,
    );
  });

  it('ignores a stale draft instead of painting it over new committed pins', () => {
    const pinWarp = pinWarpFixture();
    const draft = createPinWarpEditorDraft(null, SESSION_ID, pinWarp, 1, {
      x: 120,
      y: 90,
    });
    const movedPins = withPin(pinWarp.restPins, 1, { x: 40, y: 60 });
    const moved = pinWarpFixture(movedPins);

    expect(pinWarpEditorStateKey(moved)).not.toBe(
      pinWarpEditorStateKey(pinWarp),
    );
    const frame = resolvePinWarpEditorFrame({
      pinWarp: moved,
      draft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    expect(frame.previewing).toBe(false);
    expect(frame.pins).toEqual(moved.pins);
    expect(frame.mesh).toBe(moved.committed);
    expect(frame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, moved.committed),
    );
  });

  it('keeps the committed mesh when a draft evaluates to an invalid warp', () => {
    const pinWarp = pinWarpFixture();
    // Collapsing every pin onto one point makes the evaluated mesh degenerate;
    // the editor must fall back to the committed pose, not paint a broken mesh.
    const draft = {
      sessionId: SESSION_ID,
      key: pinWarpEditorStateKey(pinWarp),
      pins: pinWarp.restPins.map(() => ({ x: 0, y: 0 })),
    };
    const frame = resolvePinWarpEditorFrame({
      pinWarp,
      draft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    expect(frame.previewing).toBe(true);
    expect(frame.mesh).toBe(pinWarp.committed);
    expect(frame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
  });

  it('keeps a net-zero draft on the committed fingerprint so no cache rebuild is forced', () => {
    const pinWarp = pinWarpFixture();
    const committedFingerprint = createPinWarpMeshCacheFingerprint(
      pinWarp.committed,
    );
    const draft = createPinWarpEditorDraft(null, SESSION_ID, pinWarp, 1, {
      x: pinWarp.pins[1]!.x,
      y: pinWarp.pins[1]!.y,
    });
    const frame = resolvePinWarpEditorFrame({
      pinWarp,
      draft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    expect(frame.previewing).toBe(true);
    expect(createPinWarpMeshCacheFingerprint(frame.mesh)).toBe(
      committedFingerprint,
    );
    expect(frame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
  });
});

describe('pin-warp edit session ownership (#1479 G2)', () => {
  it('captures the normalised frame/layer/shot as the gesture identity', () => {
    expect(createPinWarpEditSession(SESSION_ID, OWNERSHIP)).toEqual({
      sessionId: SESSION_ID,
      shotId: 'shot-1',
      layerId: 'layer-1',
      timeMs: 500,
    });
  });

  it('refuses to open a session when editing is not eligible or ownership is missing', () => {
    expect(
      createPinWarpEditSession(SESSION_ID, { ...OWNERSHIP, eligible: false }),
    ).toBeNull();
    expect(
      createPinWarpEditSession(SESSION_ID, {
        ...OWNERSHIP,
        shotId: null,
        layerId: null,
        timeMs: null,
      }),
    ).toBeNull();
  });

  it('stays current only for the exact shot, Layer and frame it started on', () => {
    expect(isPinWarpEditSessionCurrent(SESSION, OWNERSHIP)).toBe(true);
    // Same visual pose, different frame: a seek must invalidate, not commit.
    expect(
      isPinWarpEditSessionCurrent(SESSION, { ...OWNERSHIP, timeMs: 1_000 }),
    ).toBe(false);
    expect(
      isPinWarpEditSessionCurrent(SESSION, {
        ...OWNERSHIP,
        layerId: 'layer-2',
      }),
    ).toBe(false);
    expect(
      isPinWarpEditSessionCurrent(SESSION, { ...OWNERSHIP, shotId: 'shot-2' }),
    ).toBe(false);
    expect(
      isPinWarpEditSessionCurrent(SESSION, { ...OWNERSHIP, eligible: false }),
    ).toBe(false);
    expect(isPinWarpEditSessionCurrent(SESSION, null)).toBe(false);
    expect(isPinWarpEditSessionCurrent(null, OWNERSHIP)).toBe(false);
  });

  it('ignores a draft owned by a different session even at the same committed pose', () => {
    const pinWarp = pinWarpFixture();
    const draft = createPinWarpEditorDraft(null, SESSION_ID, pinWarp, 1, {
      x: pinWarp.pins[1]!.x + 25,
      y: pinWarp.pins[1]!.y + 25,
    });
    const otherSession: PinWarpEditSessionDescriptor = {
      ...SESSION,
      sessionId: SESSION_ID + 1,
      timeMs: 1_000,
    };

    const frame = resolvePinWarpEditorFrame({
      pinWarp,
      draft,
      plainBounds: PLAIN_BOUNDS,
      session: otherSession,
    });
    expect(frame.previewing).toBe(false);
    expect(frame.pins).toEqual(pinWarp.pins);
    expect(frame.mesh).toBe(pinWarp.committed);
    expect(frame.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
  });

  it('shows no draft once the gesture has no session', () => {
    const pinWarp = pinWarpFixture();
    const draft = createPinWarpEditorDraft(null, SESSION_ID, pinWarp, 1, {
      x: pinWarp.pins[1]!.x + 25,
      y: pinWarp.pins[1]!.y + 25,
    });
    const frame = resolvePinWarpEditorFrame({
      pinWarp,
      draft,
      plainBounds: PLAIN_BOUNDS,
      session: null,
    });

    expect(frame.previewing).toBe(false);
    expect(frame.mesh).toBe(pinWarp.committed);
  });
});
