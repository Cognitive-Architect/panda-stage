import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project, Shot } from '../models';
import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { prepareShot } from '../prepared-shot';
import { detectFrameObservationAnomalies, type ObservationAnomaly } from './observationAnomalies';
import { stableReceiptJson } from '../scene/stable-receipt-json';

export type LocalQaIssueCode =
  | ObservationAnomaly['code']
  | 'background-edge-gap'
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

/**
 * Selects event-driven QA timestamps for a shot (#2711):
 * Automatically anchors on pose swaps (`character-action`), expression changes,
 * camera moves, dialogue starts/ends, and shot boundaries instead of blind uniform polling.
 */
export function selectEventDrivenQaSamples(
  project: Project,
  shot: Shot,
  maxSamplesPerShot = 4,
): EventDrivenQaSample[] {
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

  for (const camKey of shot.camera?.keyframes ?? []) {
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

  // Prioritize high-risk events (pose-swap, expression-change, camera-move, occlusion-or-contact) first.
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

  const ranked = [...reasonsByTime.entries()]
    .sort((a, b) => priorityOf(b[1]) - priorityOf(a[1]) || a[0] - b[0])
    .slice(0, limit)
    .sort((a, b) => a[0] - b[0]);

  const assetHashById = new Map(project.assets.map((a) => [a.id, a.sha256 ?? a.id]));
  const characterHashById = new Map(
    project.characters.map((c) => [
      c.id,
      stableHash({
        id: c.id,
        parts: c.parts?.length ?? 0,
        actions: c.actions?.length ?? 0,
      }),
    ]),
  );

  const prepared = prepareShot(project, shot);
  return ranked.map(([timeMs, reasonSet]) => {
    const evaluated = evaluatePreparedShotAtTime(prepared, timeMs);
    const visualFingerprint = stableHash({
      width: project.width,
      height: project.height,
      shotId: shot.id,
      timeMs,
      camera: shot.camera ?? null,
      layers: evaluated.layers.map((l) => ({
        id: l.id,
        visible: l.visible,
        opacity: Math.round(l.opacity * 1000) / 1000,
        x: Math.round(l.x * 10) / 10,
        y: Math.round(l.y * 10) / 10,
        scaleX: Math.round(l.scaleX * 1000) / 1000,
        scaleY: Math.round(l.scaleY * 1000) / 1000,
        rotation: Math.round(l.rotation * 100) / 100,
        asset: l.assetId ? assetHashById.get(l.assetId) ?? l.assetId : null,
        character: l.character?.characterId ? characterHashById.get(l.character.characterId) ?? l.character.characterId : null,
        partsCount: l.character?.parts.length ?? 0,
      })),
    });
    return {
      shotId: shot.id,
      shotName: shot.name,
      timeMs,
      reasons: [...reasonSet],
      visualFingerprint,
    };
  });
}

/**
 * Fast local static/geometry/timing QA preflight (#2711):
 * Runs purely in-memory in milliseconds before any frame rendering or AI vision call,
 * merging consecutive same-cause anomalies into compact spans.
 */
export function runLocalQaPreflight(
  project: Project,
  options?: {
    readonly shotIds?: readonly string[];
    readonly maxSamplesPerShot?: number;
  },
): LocalQaPreflightReport {
  const start = performance.now();
  const targetSet = options?.shotIds ? new Set(options.shotIds) : null;
  const shots = targetSet
    ? project.shots.filter((s) => targetSet.has(s.id))
    : project.shots;

  const assetIds = new Set(project.assets.map((a) => a.id));
  const rawIssues: Array<{
    shotId: string;
    shotName: string;
    timeMs: number;
    code: LocalQaIssueCode;
    severity: 'warning' | 'info';
    layerIds: readonly string[];
    message: string;
  }> = [];
  const allSamples: EventDrivenQaSample[] = [];

  for (const shot of shots) {
    // 1. Timing / dialogue / audio consistency checks
    const sortedDialogues = [...shot.dialogues].sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < sortedDialogues.length; i += 1) {
      const line = sortedDialogues[i]!;
      if (line.endMs > shot.durationMs) {
        rawIssues.push({
          shotId: shot.id,
          shotName: shot.name,
          timeMs: line.startMs,
          code: 'dialogue-out-of-shot',
          severity: 'warning',
          layerIds: line.speakerLayerId ? [line.speakerLayerId] : [],
          message: `对白 "${line.text.slice(0, 20)}" 结束时间 (${line.endMs}ms) 超出镜头时长 (${shot.durationMs}ms)。`,
        });
      }
      if (i > 0) {
        const prev = sortedDialogues[i - 1]!;
        if (line.startMs < prev.endMs) {
          rawIssues.push({
            shotId: shot.id,
            shotName: shot.name,
            timeMs: line.startMs,
            code: 'dialogue-overlap',
            severity: 'warning',
            layerIds: [],
            message: `对白区间 [${prev.startMs}, ${prev.endMs}] 与 [${line.startMs}, ${line.endMs}] 重叠。`,
          });
        }
      }
    }

    for (const clip of shot.audioClips) {
      if (clip.endMs > shot.durationMs) {
        rawIssues.push({
          shotId: shot.id,
          shotName: shot.name,
          timeMs: clip.startMs,
          code: 'audio-out-of-shot',
          severity: 'warning',
          layerIds: [],
          message: `音频片段 "${clip.name}" 结束时间 (${clip.endMs}ms) 超出镜头时长 (${shot.durationMs}ms)。`,
        });
      }
    }

    // 2. Event-driven frame sampling + formal geometry anomaly checks
    const prepared = prepareShot(project, shot);
    const samples = selectEventDrivenQaSamples(project, shot, options?.maxSamplesPerShot ?? 4);
    allSamples.push(...samples);

    for (const sample of samples) {
      const evaluated = evaluatePreparedShotAtTime(prepared, sample.timeMs);
      const frameAnomalies = detectFrameObservationAnomalies(project, shot, evaluated, null);
      for (const anomaly of frameAnomalies) {
        rawIssues.push({
          shotId: shot.id,
          shotName: shot.name,
          timeMs: sample.timeMs,
          code: anomaly.code,
          severity: anomaly.severity,
          layerIds: anomaly.layerIds,
          message: anomaly.message,
        });
      }

      // Check character parts referencing missing assets
      for (const layer of evaluated.layers) {
        if (!layer.visible || !layer.character) continue;
        for (const part of layer.character.parts) {
          if (part.visible && part.assetId && !assetIds.has(part.assetId)) {
            rawIssues.push({
              shotId: shot.id,
              shotName: shot.name,
              timeMs: sample.timeMs,
              code: 'missing-character-part-asset',
              severity: 'warning',
              layerIds: [layer.id],
              message: `角色部件 "${part.name}" 缺少对应素材 (${part.assetId})。`,
            });
          }
        }
      }

      // Check background edge gap when background layer is scaled smaller than canvas
      if (shot.backgroundLayerId) {
        const bg = evaluated.layers.find((l) => l.id === shot.backgroundLayerId);
        if (bg && bg.visible && bg.assetId) {
          const asset = project.assets.find((a) => a.id === bg.assetId);
          if (asset && asset.kind === 'image' && asset.width && asset.height) {
            const renderedW = Math.abs(asset.width * bg.scaleX);
            const renderedH = Math.abs(asset.height * bg.scaleY);
            if (renderedW < project.width - 2 || renderedH < project.height - 2) {
              rawIssues.push({
                shotId: shot.id,
                shotName: shot.name,
                timeMs: sample.timeMs,
                code: 'background-edge-gap',
                severity: 'warning',
                layerIds: [bg.id],
                message: `背景图层渲染尺寸 (${Math.round(renderedW)}x${Math.round(renderedH)}) 小于画布 (${project.width}x${project.height})，存在穿帮黑边风险。`,
              });
            }
          }
        }
      }
    }
  }

  // 3. Merge consecutive same-cause anomalies within the same shot into compact spans
  const grouped = new Map<string, LocalQaMergedSpan & { sampleTimesMs: number[] }>();
  for (const issue of rawIssues) {
    const causeKey = `${issue.shotId}|${issue.code}|${[...issue.layerIds].sort().join(',')}`;
    const existing = grouped.get(causeKey);
    if (!existing) {
      grouped.set(causeKey, {
        issueId: stableHash(causeKey).slice(0, 16),
        shotId: issue.shotId,
        shotName: issue.shotName,
        code: issue.code,
        severity: issue.severity,
        layerIds: issue.layerIds,
        fromMs: issue.timeMs,
        toMs: issue.timeMs,
        sampleTimesMs: [issue.timeMs],
        message: issue.message,
      });
    } else {
      const nextFrom = Math.min(existing.fromMs, issue.timeMs);
      const nextTo = Math.max(existing.toMs, issue.timeMs);
      if (!existing.sampleTimesMs.includes(issue.timeMs)) {
        existing.sampleTimesMs.push(issue.timeMs);
        existing.sampleTimesMs.sort((a, b) => a - b);
      }
      grouped.set(causeKey, {
        ...existing,
        fromMs: nextFrom,
        toMs: nextTo,
      });
    }
  }

  return {
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    inspectedShotCount: shots.length,
    inspectedSampleCount: allSamples.length,
    rawIssueCount: rawIssues.length,
    spans: [...grouped.values()],
    samples: allSamples,
  };
}
