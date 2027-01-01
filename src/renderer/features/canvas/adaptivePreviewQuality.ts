import type Konva from 'konva';
import { configureKonvaScenePixelRatio } from '../../stage/konva-pixel-ratio';
import { attachProductPreviewDirtyCanvas } from '../../stage/product-preview-dirty-canvas';

export const ADAPTIVE_PREVIEW_TIERS = [1, 0.75, 0.5] as const;

export type AdaptivePreviewScale = (typeof ADAPTIVE_PREVIEW_TIERS)[number];

export interface AdaptivePreviewQualityOptions {
  /** Frame paint duration (ms) above which quality begins stepping down. */
  readonly downgradeThresholdMs?: number;
  /** Consecutive slow frames required before stepping down one tier. */
  readonly downgradeStreak?: number;
  /** Frame paint duration (ms) below which quality begins stepping up. */
  readonly upgradeThresholdMs?: number;
  /** Consecutive fast frames required before stepping up one tier. */
  readonly upgradeStreak?: number;
}

export interface AdaptivePreviewFrameContext {
  /** True while editing, playing or scrubbing the timeline. */
  readonly activeMotion: boolean;
  /** Explicit user light-playback toggle (caps active motion at 0.5x). */
  readonly lightPlayback?: boolean;
}

const DEFAULT_DOWNGRADE_THRESHOLD_MS = 16;
const DEFAULT_DOWNGRADE_STREAK = 2;
const DEFAULT_UPGRADE_THRESHOLD_MS = 8;
const DEFAULT_UPGRADE_STREAK = 6;

/**
 * Pure session-only preview quality governor for interactive editing, playback
 * and scrubbing (#2730). Lowers preview resolution/raster scale smoothly under
 * sustained heavy paint load and immediately restores full clarity (1.0x) on
 * pause or settle. Never mutates Project, History, 24fps timing, or formal export.
 */
export class AdaptivePreviewQualityController {
  private tierIndex = 0;
  private slowStreak = 0;
  private fastStreak = 0;
  private readonly downgradeThresholdMs: number;
  private readonly downgradeStreak: number;
  private readonly upgradeThresholdMs: number;
  private readonly upgradeStreak: number;

  constructor(options: AdaptivePreviewQualityOptions = {}) {
    this.downgradeThresholdMs = options.downgradeThresholdMs ?? DEFAULT_DOWNGRADE_THRESHOLD_MS;
    this.downgradeStreak = Math.max(1, Math.round(options.downgradeStreak ?? DEFAULT_DOWNGRADE_STREAK));
    this.upgradeThresholdMs = options.upgradeThresholdMs ?? DEFAULT_UPGRADE_THRESHOLD_MS;
    this.upgradeStreak = Math.max(1, Math.round(options.upgradeStreak ?? DEFAULT_UPGRADE_STREAK));
  }

  get currentScale(): AdaptivePreviewScale {
    return ADAPTIVE_PREVIEW_TIERS[this.tierIndex]!;
  }

  /** Record one interactive paint duration and return the updated quality scale. */
  recordFrameDuration(durationMs: number, context: AdaptivePreviewFrameContext): AdaptivePreviewScale {
    if (!context.activeMotion) {
      this.settle();
      return 1;
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return this.effectiveScale(context);
    }

    if (durationMs > this.downgradeThresholdMs) {
      this.slowStreak += 1;
      this.fastStreak = 0;
      if (this.slowStreak >= this.downgradeStreak) {
        this.slowStreak = 0;
        if (this.tierIndex < ADAPTIVE_PREVIEW_TIERS.length - 1) {
          this.tierIndex += 1;
        }
      }
    } else if (durationMs < this.upgradeThresholdMs) {
      this.fastStreak += 1;
      this.slowStreak = 0;
      if (this.fastStreak >= this.upgradeStreak) {
        this.fastStreak = 0;
        if (this.tierIndex > 0) {
          this.tierIndex -= 1;
        }
      }
    } else {
      // Hysteresis deadband prevents rapid tier oscillation on borderline frames.
      this.slowStreak = 0;
      this.fastStreak = 0;
    }

    return this.effectiveScale(context);
  }

  /** Immediately restore full clarity (1.0x). Returns true if scale changed. */
  settle(): boolean {
    const changed = this.tierIndex !== 0;
    this.tierIndex = 0;
    this.slowStreak = 0;
    this.fastStreak = 0;
    return changed;
  }

  reset(): void {
    this.settle();
  }

  resolveRasterScale(context: AdaptivePreviewFrameContext): AdaptivePreviewScale {
    return this.effectiveScale(context);
  }

  resolvePixelRatio(basePixelRatio: number, context: AdaptivePreviewFrameContext): number {
    if (!Number.isFinite(basePixelRatio) || basePixelRatio <= 0) return 1;
    const scale = this.effectiveScale(context);
    if (scale >= 1) return basePixelRatio;
    return Math.max(0.25, basePixelRatio * scale);
  }

  private effectiveScale(context: AdaptivePreviewFrameContext): AdaptivePreviewScale {
    if (!context.activeMotion) return 1;
    if (context.lightPlayback) return 0.5;
    return ADAPTIVE_PREVIEW_TIERS[this.tierIndex]!;
  }
}

/** Keep the editable scene mounted. Only its artwork backing store changes,
 * never Konva's hit canvas, the transformer overlay or project coordinates. */
export function attachAdaptiveEditorCanvas(
  layer: Konva.Layer,
  fullPixelRatio: number,
  coalesced: () => boolean,
) {
  const quality = new AdaptivePreviewQualityController();
  const context = { activeMotion: false };
  let started = 0;
  const detach = attachProductPreviewDirtyCanvas(layer, () => 'editor', () => {
    if (context.activeMotion) quality.recordFrameDuration(performance.now() - started, context);
  }, coalesced, () => {
    // Resizing clears the canvas, so do it immediately before a real paint.
    configureKonvaScenePixelRatio(layer, quality.resolvePixelRatio(fullPixelRatio, context), false);
    if (context.activeMotion) started = performance.now();
  });
  return {
    detach,
    setEditing(active: boolean) {
      context.activeMotion = active;
      if (!active) {
        quality.settle();
        if (layer.getCanvas().getPixelRatio() !== fullPixelRatio) layer.batchDraw();
      }
    },
  };
}
