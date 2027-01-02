import { prepareBackgroundCheck } from '../camera-background-coverage';
import { sha256 } from '@noble/hashes/sha256';
import { resolveLayerVisualParts, type LayerVisualPart } from '../selectors/visualParts';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project, Shot } from '../models';
import { evaluatePreparedShotAtTime, type EvaluatedShot } from '../evaluate-shot-at-time';
import { prepareShot, type PreparedShot } from '../prepared-shot';
import { detectFrameObservationAnomalies, type ObservationAnomaly } from './observationAnomalies';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';

export type LocalQaIssueCode =
  | ObservationAnomaly['code']
  | 'background-edge-gap'
  | 'background-edge-unknown'
  | 'dialogue-overlap'
  | 'dialogue-out-of-shot'
  | 'audio-out-of-shot'
  | 'missing-character-part-asset';

export interface LocalQaMergedSpan {
  readonly issueId: string;
  readonly shotId: string;
  readonly shotName: string;
  readonly code: LocalQaIssueCode;
  readonly severity: 'warning' | 'info';
  readonly layerIds: readonly string[];
  readonly fromMs: number;
  readonly toMs: number;
  readonly sampleTimesMs: readonly number[];
  readonly message: string;
}

export interface EventDrivenQaSample {
  readonly shotId: string;
  readonly shotName: string;
  readonly timeMs: number;
  readonly reasons: readonly string[];
  readonly visualFingerprint: string;
}

export interface LocalQaPreflightReport {
  readonly elapsedMs: number;
  readonly inspectedShotCount: number;
  readonly inspectedSampleCount: number;
  readonly rawIssueCount: number;
  readonly spans: readonly LocalQaMergedSpan[];
  readonly samples: readonly EventDrivenQaSample[];
}

function stableHash(value: unknown): string {
  return bytesToHex(sha256(stableReceiptJson(value)));
}



function computeEvaluatedVisualFingerprint(
  project: Project,
  shot: Shot,
  timeMs: number,
  evaluated: EvaluatedShot,
  assetHashById: ReadonlyMap<string, string>,
  parts: ReadonlyMap<string, readonly LayerVisualPart[]>,
  graphics: ReadonlyMap<string, ReturnType<typeof resolveLayerVisualParts>['flaGraphic']>,
): string {
  const activeDialogues = resolveActiveSubtitleCaptions(
    project.subtitleStyles, buildDialogueSubtitleCues(shot.dialogues), timeMs, shot, project.characters,
  );

  return stableHash({
    v: 2,
    width: project.width,
    height: project.height,
    shotId: shot.id,
    timeMs,
    camera: shot.camera ?? null,
    subtitles: activeDialogues,
    layers: evaluated.layers.map(layer => ({
      state: layer,
      asset: assetHashById.get(layer.assetId),
      graphic: graphics.get(layer.id),
      resources: graphics.get(layer.id)?.resourceAssetIds.map(id => assetHashById.get(id)),
      parts: parts.get(layer.id)?.map(part => ({
        ...part, content: part.assetId && assetHashById.get(part.assetId),
        resources: part.flaGraphic?.resourceAssetIds.map(id => assetHashById.get(id)),
      })),
    })),
  });
}

export function selectRankedQaTimes(shot: Shot, maxSamplesPerShot: number): Array<[number, Set<string>]> {
  const limit = Math.max(1, Math.min(16, Math.floor(maxSamplesPerShot)));
  const maxTime = Math.max(0, shot.durationMs - 1);
  const reasonsByTime = new Map<number, Set<string>>();

  const addTime = (rawMs: number, reason: string): void => {
    const clamped = Math.max(0, Math.min(maxTime, Math.round(rawMs)));
    let set = reasonsByTime.get(clamped);
    if (!set) {
      set = new Set<string>();
      reasonsByTime.set(clamped, set);
    }
    set.add(reason);
  };

  addTime(0, 'shot-opening');
  if (shot.durationMs > 200) {
    addTime(Math.round(shot.durationMs * 0.5), 'shot-midpoint');
  }
  if (shot.durationMs > 100) {
    addTime(maxTime, 'shot-closing');
  }

  for (const event of shot.timelineEvents) {
    if (event.type === 'character-action') {
      addTime(event.startMs, 'pose-swap');
      if (event.endMs > event.startMs) addTime(event.endMs - 1, 'pose-end');
    } else if (event.type === 'expression') {
      addTime(event.startMs, 'expression-change');
    } else if (event.type === 'mouth-pose') {
      addTime(event.startMs, 'mouth-pose');
    }
  }

  for (const camKey of shot.camera?.keys ?? []) {
    addTime(camKey.timeMs, 'camera-move');
  }

  for (const dialogue of shot.dialogues) {
    addTime(dialogue.startMs, 'dialogue-start');
    if (dialogue.endMs > dialogue.startMs) {
      addTime(Math.round((dialogue.startMs + dialogue.endMs) / 2), 'dialogue-mid');
    }
  }

  for (const layer of shot.layers) {
    for (const pass of layer.contactPasses ?? []) {
      addTime(pass.startMs, 'occlusion-or-contact');
    }
  }

  const priorityOf = (reasons: Set<string>): number => {
    if (reasons.has('pose-swap')) return 100;
    if (reasons.has('expression-change')) return 95;
    if (reasons.has('occlusion-or-contact')) return 90;
    if (reasons.has('camera-move')) return 85;
    if (reasons.has('dialogue-mid')) return 70;
    if (reasons.has('shot-midpoint')) return 60;
    if (reasons.has('dialogue-start')) return 55;
    if (reasons.has('shot-opening')) return 40;
    return 20;
  };

  return [...reasonsByTime.entries()]
    .sort((a, b) => priorityOf(b[1]) - priorityOf(a[1]) || a[0] - b[0])
    .slice(0, limit)
    .sort((a, b) => a[0] - b[0]);
}

function evaluateShotQaSamples(
  project: Project,
  shot: Shot,
  prepared: PreparedShot,
  assetHashById: ReadonlyMap<string, string>,
  maxSamplesPerShot: number,
  requestedTimes?: readonly number[],
): Array<{ readonly sample: EventDrivenQaSample; readonly evaluated: EvaluatedShot; readonly parts: Map<string, readonly LayerVisualPart[]> }> {
  const ranked = requestedTimes
    ? [...new Set(requestedTimes)].sort((a, b) => a - b).map(time => [time, new Set(['observation'])] as const)
    : selectRankedQaTimes(shot, maxSamplesPerShot);
  return ranked.map(([timeMs, reasonSet]) => {
    const evaluated = projectShotDialogueVisual(project, shot, evaluatePreparedShotAtTime(prepared, timeMs));
    const parts = new Map<string, readonly LayerVisualPart[]>();
    const graphics = new Map<string, ReturnType<typeof resolveLayerVisualParts>['flaGraphic']>();
    for (const layer of evaluated.layers) {
      if (!layer.visible) continue;
      const resolved = resolveLayerVisualParts(project, shot, layer, timeMs);
      parts.set(layer.id, resolved.parts);
      if (resolved.flaGraphic) graphics.set(layer.id, resolved.flaGraphic);
    }
    const visualFingerprint = computeEvaluatedVisualFingerprint(
      project,
      shot,
      timeMs,
      evaluated,
      assetHashById,
      parts,
      graphics,
    );
    return {
      sample: {
        shotId: shot.id,
        shotName: shot.name,
        timeMs,
        reasons: [...reasonSet],
        visualFingerprint,
      },
      evaluated,
      parts,
    };
  });
}

/**
 * Selects event-driven QA timestamps for a shot (#2711):
 * Anchors on pose swaps (`character-action`), expression changes, camera moves,
 * dialogue starts/ends, and occlusion/contact boundaries, with full evaluated
 * visual fingerprinting across layers, character parts, expressions, mouth poses, and subtitles.
 */
export function selectEventDrivenQaSamples(
  project: Project,
  shot: Shot,
  maxSamplesPerShot = 4,
): EventDrivenQaSample[] {
  const assetHashById = new Map(project.assets.map((a) => [a.id, a.sha256 ?? a.id]));
  const prepared = prepareShot(project, shot);
  return evaluateShotQaSamples(project, shot, prepared, assetHashById, maxSamplesPerShot).map(
    (item) => item.sample,
  );
}

/**
 * Fast local static/geometry/timing QA preflight (#2711):
 * Runs purely in-memory in milliseconds before any frame rendering or AI vision call,
 * evaluating each shot once and merging ONLY consecutive same-cause anomalies into spans.
 */
export function runLocalQaPreflight(
  project: Project,
  options?: {
    readonly shotIds?: readonly string[];
    readonly maxSamplesPerShot?: number;
    readonly framing?: { cameraMode?: 'static' | 'speaker-focus'; output?: Parameters<typeof prepareBackgroundCheck>[3] };
    readonly timesByShot?: ReadonlyMap<string, readonly number[]>;
  },
): LocalQaPreflightReport {
  const start = performance.now();
  const targetSet = options?.shotIds ? new Set(options.shotIds) : null;
  const shots = targetSet
    ? project.shots.filter((s) => targetSet.has(s.id))
    : project.shots;

  const assetIds = new Set(project.assets.map((a) => a.id));
  const assetHashById = new Map(project.assets.map((a) => [a.id, a.sha256 ?? a.id]));
  const allSamples: EventDrivenQaSample[] = [];
  const spans: LocalQaMergedSpan[] = [];
  let rawIssueCount = 0;

  for (const shot of shots) {
    // 1. Timing / dialogue / audio consistency checks (running maxEndMs catches nested overlaps)
    const sortedDialogues = [...shot.dialogues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    let maxEndMs = -1;
    let maxEndStartMs = 0;
    for (const line of sortedDialogues) {
      if (line.endMs > shot.durationMs) {
        rawIssueCount += 1;
        const causeKey = `${shot.id}|dialogue-out-of-shot|${line.id}`;
        spans.push({
          issueId: stableHash(causeKey).slice(0, 16),
          shotId: shot.id,
          shotName: shot.name,
          code: 'dialogue-out-of-shot',
          severity: 'warning',
          layerIds: line.speakerLayerId ? [line.speakerLayerId] : [],
          fromMs: line.startMs,
          toMs: line.endMs,
          sampleTimesMs: [line.startMs],
          message: `对白 "${line.text.slice(0, 20)}" 结束时间 (${line.endMs}ms) 超出镜头时长 (${shot.durationMs}ms)。`,
        });
      }
      if (maxEndMs > line.startMs) {
        rawIssueCount += 1;
        const causeKey = `${shot.id}|dialogue-overlap|${line.id}`;
        spans.push({
          issueId: stableHash(causeKey).slice(0, 16),
          shotId: shot.id,
          shotName: shot.name,
          code: 'dialogue-overlap',
          severity: 'warning',
          layerIds: [],
          fromMs: line.startMs,
          toMs: Math.min(maxEndMs, line.endMs),
          sampleTimesMs: [line.startMs],
          message: `对白区间 [${maxEndStartMs}, ${maxEndMs}] 与 [${line.startMs}, ${line.endMs}] 重叠。`,
        });
      }
      if (line.endMs > maxEndMs) {
        maxEndMs = line.endMs;
        maxEndStartMs = line.startMs;
      }
    }

    for (const clip of shot.audioClips) {
      if (clip.endMs > shot.durationMs) {
        rawIssueCount += 1;
        const causeKey = `${shot.id}|audio-out-of-shot|${clip.id}`;
        spans.push({
          issueId: stableHash(causeKey).slice(0, 16),
          shotId: shot.id,
          shotName: shot.name,
          code: 'audio-out-of-shot',
          severity: 'warning',
          layerIds: [],
          fromMs: clip.startMs,
          toMs: clip.endMs,
          sampleTimesMs: [clip.startMs],
          message: `音频片段 "${clip.name}" 结束时间 (${clip.endMs}ms) 超出镜头时长 (${shot.durationMs}ms)。`,
        });
      }
    }

    // 2. Single-pass event-driven sampling + formal geometry anomaly checks
    const prepared = prepareShot(project, shot);
    const evaluatedSamples = evaluateShotQaSamples(
      project,
      shot,
      prepared,
      assetHashById,
      options?.maxSamplesPerShot ?? 4,
      options?.timesByShot?.get(shot.id),
    );

    // Track currently open spans by causeKey so ONLY consecutive anomalous samples merge!
    const openSpans = new Map<
      string,
      {
        readonly code: LocalQaIssueCode;
        readonly severity: 'warning' | 'info';
        readonly layerIds: readonly string[];
        readonly message: string;
        readonly sampleTimesMs: number[];
      }
    >();

    const flushSpan = (
      causeKey: string,
      span: {
        readonly code: LocalQaIssueCode;
        readonly severity: 'warning' | 'info';
        readonly layerIds: readonly string[];
        readonly message: string;
        readonly sampleTimesMs: number[];
      },
    ): void => {
      const fromMs = span.sampleTimesMs[0]!;
      const toMs = span.sampleTimesMs[span.sampleTimesMs.length - 1]!;
      spans.push({
        issueId: stableHash(`${causeKey}|${fromMs}|${toMs}`).slice(0, 16),
        shotId: shot.id,
        shotName: shot.name,
        code: span.code,
        severity: span.severity,
        layerIds: span.layerIds,
        fromMs,
        toMs,
        sampleTimesMs: span.sampleTimesMs,
        message: span.message,
      });
    };

    const background = shot.backgroundLayerId && options?.framing
      ? prepareBackgroundCheck(project, shot, options.framing.cameraMode, options.framing.output) : undefined;
    for (const { sample, evaluated, parts } of evaluatedSamples) {
      allSamples.push(sample);
      const frameIssues: Array<{
        causeKey: string;
        code: LocalQaIssueCode;
        severity: 'warning' | 'info';
        layerIds: readonly string[];
        message: string;
      }> = [];

      const frameAnomalies = detectFrameObservationAnomalies(project, shot, evaluated, null);
      for (const anomaly of frameAnomalies) {
        frameIssues.push({
          causeKey: `${shot.id}|${anomaly.code}|${[...anomaly.layerIds].sort().join(',')}`,
          code: anomaly.code,
          severity: anomaly.severity,
          layerIds: anomaly.layerIds,
          message: anomaly.message,
        });
      }

      for (const layer of evaluated.layers) {
        if (shot.layers.find(row => row.id === layer.id)?.source.kind !== 'character') continue;
        for (const part of parts.get(layer.id) ?? []) {
          if (part.visible !== false && part.assetId && !assetIds.has(part.assetId)) {
            frameIssues.push({
              causeKey: `${shot.id}|missing-character-part-asset|${layer.id}|${part.partId}`,
              code: 'missing-character-part-asset',
              severity: 'warning',
              layerIds: [layer.id],
              message: `角色部件 "${part.partId}" 缺少对应素材 (${part.assetId})。`,
            });
          }
        }
      }

      if (background && shot.backgroundLayerId) {
        const result = background.inspect(evaluated);
        const gap = !!result.outside?.length;
        if (gap || result.reason || result.translucent) {
          const code = gap ? 'background-edge-gap' : 'background-edge-unknown';
          frameIssues.push({ causeKey: [shot.id, code, shot.backgroundLayerId].join('|'), code,
            severity: gap ? 'warning' : 'info', layerIds: [shot.backgroundLayerId],
            message: gap ? '当前取景超出背景矩形，请核对画面边缘。' : '复杂或不可见背景，需要核对原图边缘。' });
        }
      } else if (shot.backgroundLayerId) {
        const bg = evaluated.layers.find((l) => l.id === shot.backgroundLayerId);
        if (bg && bg.visible && bg.assetId) {
          const asset = project.assets.find((a) => a.id === bg.assetId);
          if (asset && asset.kind === 'image' && asset.width && asset.height) {
            const renderedW = Math.abs(asset.width * bg.scaleX);
            const renderedH = Math.abs(asset.height * bg.scaleY);
            if (renderedW < project.width - 2 || renderedH < project.height - 2) {
              frameIssues.push({
                causeKey: `${shot.id}|background-edge-gap|${bg.id}`,
                code: 'background-edge-gap',
                severity: 'warning',
                layerIds: [bg.id],
                message: `背景图层渲染尺寸 (${Math.round(renderedW)}x${Math.round(renderedH)}) 小于画布 (${project.width}x${project.height})，存在穿帮黑边风险。`,
              });
            }
          }
        }
      }

      rawIssueCount += frameIssues.length;
      const seenThisFrame = new Set<string>();
      for (const issue of frameIssues) {
        seenThisFrame.add(issue.causeKey);
        const existing = openSpans.get(issue.causeKey);
        if (existing) {
          if (!existing.sampleTimesMs.includes(sample.timeMs)) {
            existing.sampleTimesMs.push(sample.timeMs);
          }
        } else {
          openSpans.set(issue.causeKey, {
            code: issue.code,
            severity: issue.severity,
            layerIds: issue.layerIds,
            message: issue.message,
            sampleTimesMs: [sample.timeMs],
          });
        }
      }

      // Close any previously open span that did NOT occur in this sample (prevents non-consecutive merging!).
      for (const [key, openSpan] of [...openSpans.entries()]) {
        if (!seenThisFrame.has(key)) {
          flushSpan(key, openSpan);
          openSpans.delete(key);
        }
      }
    }

    for (const [key, openSpan] of openSpans.entries()) {
      flushSpan(key, openSpan);
    }
  }

  return {
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    inspectedShotCount: shots.length,
    inspectedSampleCount: allSamples.length,
    rawIssueCount,
    spans,
    samples: allSamples,
  };
}
