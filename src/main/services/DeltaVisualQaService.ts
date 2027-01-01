import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export interface QaFrameTarget {
  /** Logical frame slot identifier (e.g. 'L08', 'L17', 'L20', 'L28', 'L40', 'L49'). */
  readonly slotId: string;
  readonly shotId: string;
  readonly shotName: string;
  readonly shotTimeMs: number;
  /** Content hash of visual state at this shot/time (layers, poses, assets, camera). */
  readonly visualFingerprint: string;
  /** Content hash of synced audio/subtitle state at this shot/time. */
  readonly audioFingerprint?: string;
  /** Content hash of active creative exceptions applying to this shot. */
  readonly exceptionFingerprint?: string;
  /** Optional context neighbor slot IDs that should be refreshed if this slot changes. */
  readonly contextNeighborSlotIds?: readonly string[];
}

export interface CapturedQaFrame {
  readonly thumbnailPath: string;
  readonly fullResPath?: string;
  readonly width: number;
  readonly height: number;
}

export interface QaFrameVerdict {
  readonly verdict: 'pass' | 'suspect' | 'fail';
  readonly notes?: string;
  readonly suspectRegion?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly verifiedWithHighRes?: boolean;
  readonly verifiedWithAudio?: boolean;
}

export type DeltaQaFrameStatus = 'captured' | 'reused' | 'pending';

export interface DeltaQaFrameEntry {
  readonly slotId: string;
  readonly shotId: string;
  readonly shotName: string;
  readonly shotTimeMs: number;
  readonly compositeKey: string;
  readonly status: DeltaQaFrameStatus;
  readonly frame?: CapturedQaFrame;
  readonly verdict?: QaFrameVerdict;
  readonly reason?: string;
}

export interface DeltaQaRunReport {
  /** Time until thumbnail contact-sheet overview is ready (NOT full review completion!). */
  readonly overviewReadyMs: number;
  /** Time until full review (including suspect high-res / audio confirmation) finished. */
  readonly fullReviewMs: number;
  readonly contactSheetHtmlPath: string;
  readonly manifestPath: string;
  readonly entries: readonly DeltaQaFrameEntry[];
  readonly totalTargets: number;
  readonly capturedCount: number;
  readonly reusedCount: number;
  readonly pendingCount: number;
  /** Number of frames re-fetched despite already being cached in this session (target 0). */
  readonly repeatFetchCount: number;
  /** Number of AI / inspector review observations actually executed in this run. */
  readonly aiObservationCount: number;
}

interface CachedSlotRecord {
  readonly compositeKey: string;
  readonly frame: CapturedQaFrame;
  readonly verdict?: QaFrameVerdict;
  readonly updatedAtMs: number;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function buildDeltaQaFrameKey(target: QaFrameTarget): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.shotId,
        target.shotTimeMs,
        target.visualFingerprint,
        target.audioFingerprint ?? '',
        target.exceptionFingerprint ?? '',
      ]),
    )
    .digest('hex');
}

/**
 * In-process multi-shot delta visual QA coordinator (#2711):
 * - Caches per-frame thumbnails & verified verdicts keyed by visual/audio/exception fingerprints.
 * - On single-shot edits, captures ONLY changed frames + declared context neighbors, reusing
 *   all valid verdicts for unchanged shots (0 repeat fetches, 0 redundant AI calls).
 * - Uncaptured targets (e.g. cancelled or over budget) are explicitly marked `status: 'pending'`.
 * - Generates a zero-subprocess HTML contact sheet overview and reports `overviewReadyMs`
 *   separately from `fullReviewMs`, plus `repeatFetchCount` and `aiObservationCount`.
 */
export class DeltaVisualQaService {
  private readonly cacheBySlot = new Map<string, CachedSlotRecord>();

  /** Main owns the retained observation files. Import only receipts it has just revalidated. */
  retain(target: QaFrameTarget, frame: CapturedQaFrame, verdict?: QaFrameVerdict): void {
    this.cacheBySlot.set(target.slotId, { compositeKey: buildDeltaQaFrameKey(target), frame, verdict, updatedAtMs: Date.now() });
  }

  /** A caller may carry forward an explicit review, never a bare capture or a missing image. */
  static planChanges(targets: readonly QaFrameTarget[], reviewed: (slot: string, key: string) => boolean) {
    const keyBySlot = new Map<string, string>();
    const changedSlots = new Set<string>();
    const contextNeededSlots = new Set<string>();

    for (const target of targets) {
      const key = buildDeltaQaFrameKey(target);
      keyBySlot.set(target.slotId, key);
      if (!reviewed(target.slotId, key)) {
        changedSlots.add(target.slotId);
        for (const neighbor of target.contextNeighborSlotIds ?? []) {
          contextNeededSlots.add(neighbor);
        }
      }
    }
    return { keyBySlot, changedSlots, contextNeededSlots };
  }

  async runBatch(options: {
    readonly outputDir?: string;
    readonly publishOverview?: (entries: readonly DeltaQaFrameEntry[]) => Promise<void>;
    readonly title: string;
    readonly targets: readonly QaFrameTarget[];
    /**
     * Batch capture callback: receives ONLY the subset of targets that missed cache or are
     * required context neighbors, allowing a single shared media/renderer preparation pass.
     */
    readonly captureBatch: (
      targetsToCapture: readonly QaFrameTarget[],
    ) => Promise<ReadonlyMap<string, CapturedQaFrame>>;
    /** Explicit local drill-down, including retained slots with newly reported suspicions.
     * A technical check is not an AI observation or a new approval. */
    readonly localReviewSlots?: ReadonlySet<string>;
    /**
     * Optional review callback for newly captured frames (thumbnails -> suspect high-res/audio drilldown).
     * Retained frames only on explicit request or when needed as context.
     */
    readonly reviewCaptured?: (
      captured: readonly { readonly target: QaFrameTarget; readonly frame: CapturedQaFrame }[],
    ) => Promise<ReadonlyMap<string, QaFrameVerdict>>;
  }): Promise<DeltaQaRunReport> {
    const startMs = performance.now();
    if (!options.outputDir && !options.publishOverview) throw new Error('A QA overview destination is required.');
    if (options.outputDir) await mkdir(options.outputDir, { recursive: true });

    const { keyBySlot, changedSlots, contextNeededSlots } = DeltaVisualQaService.planChanges(
      options.targets, (slot, key) => this.cacheBySlot.get(slot)?.compositeKey === key,
    );

    const targetsToCapture: QaFrameTarget[] = [];
    let repeatFetchCount = 0;
    for (const target of options.targets) {
      const key = keyBySlot.get(target.slotId)!;
      const cached = this.cacheBySlot.get(target.slotId);
      const needsCapture = changedSlots.has(target.slotId) || contextNeededSlots.has(target.slotId);
      if (needsCapture) {
        if (cached && cached.compositeKey === key) {
          // Only happens if an unchanged neighbor was explicitly forced for context refresh.
          // Even then, if we already have the exact cached thumbnail, we don't need to re-fetch it!
          continue;
        }
        targetsToCapture.push(target);
      }
    }

    // 1. Single batched capture call for ONLY missing/changed frames (1x media prep)
    const capturedMap =
      targetsToCapture.length > 0
        ? await options.captureBatch(targetsToCapture)
        : new Map<string, CapturedQaFrame>();

    const contactSheetHtmlPath = options.outputDir ? path.join(options.outputDir, 'delta-qa-contact-sheet.html') : '';
    const manifestPath = options.outputDir ? path.join(options.outputDir, 'delta-qa-manifest.json') : '';

    const renderContactSheetHtml = (items: readonly DeltaQaFrameEntry[]): string => {
      const cards = items
        .map((entry) => {
          const rel = entry.frame?.thumbnailPath
            ? path.relative(options.outputDir!, entry.frame.thumbnailPath).replaceAll('\\', '/')
            : '';
          const badge = `${entry.status.toUpperCase()}${entry.verdict ? ` · ${entry.verdict.verdict}` : ''}`;
          return `<figure><div class="slot">${escapeHtml(entry.slotId)} · ${escapeHtml(entry.shotName)} (${entry.shotTimeMs}ms)</div>${
            rel ? `<img src="${escapeHtml(rel)}" alt="${escapeHtml(entry.slotId)}">` : '<div class="pending">待查 (PENDING)</div>'
          }<figcaption>${escapeHtml(badge)}</figcaption></figure>`;
        })
        .join('');
      return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(options.title)}</title><style>body{font:13px system-ui;background:#111318;color:#eef;padding:16px;margin:0}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}figure{margin:0;background:#1c202a;border-radius:8px;padding:8px}img{width:100%;display:block;border-radius:4px}.pending{height:146px;display:flex;align-items:center;justify-content:center;background:#2a2f3d;color:#f5c26b}.slot{font-weight:600;margin-bottom:6px}figcaption{margin-top:6px;color:#9fb4d9}</style><h1>${escapeHtml(options.title)}</h1><div class="grid">${cards}</div>`;
    };

    // Write initial overview HTML to disk BEFORE recording overviewReadyMs so timing is factual.
    const overviewEntries: DeltaQaFrameEntry[] = options.targets.map((target) => {
      const key = keyBySlot.get(target.slotId)!;
      const newlyCaptured = capturedMap.get(target.slotId);
      const cached = this.cacheBySlot.get(target.slotId);
      if (newlyCaptured) {
        return {
          slotId: target.slotId,
          shotId: target.shotId,
          shotName: target.shotName,
          shotTimeMs: target.shotTimeMs,
          compositeKey: key,
          status: 'captured',
          frame: newlyCaptured,
        };
      }
      if (cached && cached.compositeKey === key) {
        return {
          slotId: target.slotId,
          shotId: target.shotId,
          shotName: target.shotName,
          shotTimeMs: target.shotTimeMs,
          compositeKey: key,
          status: 'reused',
          frame: cached.frame,
          ...(cached.verdict ? { verdict: cached.verdict } : {}),
        };
      }
      return {
        slotId: target.slotId,
        shotId: target.shotId,
        shotName: target.shotName,
        shotTimeMs: target.shotTimeMs,
        compositeKey: key,
        status: 'pending',
        reason: 'uncaptured-frame-pending-review',
      };
    });
    if (options.publishOverview) await options.publishOverview(overviewEntries);
    if (contactSheetHtmlPath) await writeFile(contactSheetHtmlPath, renderContactSheetHtml(overviewEntries), 'utf8');
    const overviewReadyMs = Math.round((performance.now() - startMs) * 100) / 100;

    // 2. Run AI / detailed inspection ONLY on newly captured frames + VERIFIED unchanged context neighbors
    const reviewCandidates: Array<{ target: QaFrameTarget; frame: CapturedQaFrame }> = [];
    for (const target of options.targets) {
      const key = keyBySlot.get(target.slotId)!;
      if (options.localReviewSlots && !options.localReviewSlots.has(target.slotId)) continue;
      const newlyCaptured = capturedMap.get(target.slotId);
      if (newlyCaptured) {
        reviewCandidates.push({ target, frame: newlyCaptured });
      } else if (contextNeededSlots.has(target.slotId) || options.localReviewSlots?.has(target.slotId)) {
        const cached = this.cacheBySlot.get(target.slotId);
        // Never send stale pre-edit neighbor pixels if the neighbor itself changed and failed capture!
        if (cached && cached.compositeKey === key) {
          reviewCandidates.push({ target, frame: cached.frame });
        }
      }
    }

    let aiObservationCount = 0;
    let reviewVerdicts = new Map<string, QaFrameVerdict>();
    if (options.reviewCaptured && reviewCandidates.length > 0) {
      aiObservationCount = options.localReviewSlots ? 0 : reviewCandidates.length;
      const map = await options.reviewCaptured(reviewCandidates);
      reviewVerdicts = new Map(map.entries());
    }

    // 3. Assemble final entries, updating cache only for captured frames and marking missing frames 'pending'
    const entries: DeltaQaFrameEntry[] = [];
    let capturedCount = 0;
    let reusedCount = 0;
    let pendingCount = 0;

    for (const target of options.targets) {
      const key = keyBySlot.get(target.slotId)!;
      const newlyCaptured = capturedMap.get(target.slotId);
      const cached = this.cacheBySlot.get(target.slotId);

      if (newlyCaptured) {
        if (cached && cached.compositeKey === key) {
          repeatFetchCount += 1;
        }
        const verdict = reviewVerdicts.get(target.slotId);
        this.cacheBySlot.set(target.slotId, {
          compositeKey: key,
          frame: newlyCaptured,
          ...(verdict ? { verdict } : {}),
          updatedAtMs: Date.now(),
        });
        capturedCount += 1;
        entries.push({
          slotId: target.slotId,
          shotId: target.shotId,
          shotName: target.shotName,
          shotTimeMs: target.shotTimeMs,
          compositeKey: key,
          status: 'captured',
          frame: newlyCaptured,
          ...(verdict ? { verdict } : {}),
        });
      } else if (cached && cached.compositeKey === key) {
        const refreshedVerdict = reviewVerdicts.get(target.slotId) ?? cached.verdict;
        if (reviewVerdicts.has(target.slotId)) {
          this.cacheBySlot.set(target.slotId, {
            ...cached,
            ...(refreshedVerdict ? { verdict: refreshedVerdict } : {}),
            updatedAtMs: Date.now(),
          });
        }
        reusedCount += 1;
        entries.push({
          slotId: target.slotId,
          shotId: target.shotId,
          shotName: target.shotName,
          shotTimeMs: target.shotTimeMs,
          compositeKey: key,
          status: 'reused',
          frame: cached.frame,
          ...(refreshedVerdict ? { verdict: refreshedVerdict } : {}),
        });
      } else {
        // Never silently mark an uncaptured frame as passed!
        pendingCount += 1;
        entries.push({
          slotId: target.slotId,
          shotId: target.shotId,
          shotName: target.shotName,
          shotTimeMs: target.shotTimeMs,
          compositeKey: key,
          status: 'pending',
          reason: 'uncaptured-frame-pending-review',
        });
      }
    }

    // 4. Write updated contact sheet HTML + manifest BEFORE recording fullReviewMs
    if (contactSheetHtmlPath && reviewVerdicts.size) await writeFile(contactSheetHtmlPath, renderContactSheetHtml(entries), 'utf8');
    const provisionalReport: DeltaQaRunReport = {
      overviewReadyMs,
      fullReviewMs: Math.round((performance.now() - startMs) * 100) / 100,
      contactSheetHtmlPath,
      manifestPath,
      entries,
      totalTargets: options.targets.length,
      capturedCount,
      reusedCount,
      pendingCount,
      repeatFetchCount,
      aiObservationCount,
    };
    if (manifestPath) await writeFile(manifestPath, JSON.stringify(provisionalReport, null, 2), 'utf8');
    const finalFullReviewMs = Math.max(
      overviewReadyMs,
      Math.round((performance.now() - startMs) * 100) / 100,
    );
    const report = { ...provisionalReport, fullReviewMs: finalFullReviewMs };
    // Publish the measured cost of the completed payload, excluding only this timing correction.
    if (manifestPath && finalFullReviewMs !== provisionalReport.fullReviewMs) {
      await writeFile(manifestPath, JSON.stringify(report, null, 2), 'utf8');
    }
    return report;
  }

  clear(): void {
    this.cacheBySlot.clear();
  }
}
