import { parentPort, workerData } from 'node:worker_threads';
import {
  detectForegroundPersons,
  extractForegroundMask,
  recognizeImageSkeleton,
  type ImageSkeletonRecognitionOptions,
  type RgbaImageLike,
} from '../../../domain/autorig-image-analysis';
import {
  splitCharacterImageIntoParts,
  type AutoSplitOptions,
} from '../../../domain/autorig-part-split';
import { recomputePlannedBonesHierarchy } from '../../../domain/services/AutoRigPartPlanService';
import { decodeImageFileToRgba } from './RgbaImageCodec';

/**
 * Real OS Worker Thread for heavy CPU AutoRig pixel workloads (#1718 R020).
 * Keeps Electron's Main event loop responsive during PNG/JPEG decode,
 * foreground segmentation, skeleton silhouette analysis, and occlusion-inpainting
 * part split, and terminates cleanly when a job is cancelled mid-flight.
 */

export type AutoRigWorkerTask =
  | {
      readonly kind: 'decode-and-roi';
      readonly absPath: string;
      readonly options?: ImageSkeletonRecognitionOptions;
    }
  | {
      readonly kind: 'recognize-and-split';
      readonly rgba: RgbaImageLike;
      readonly options?: ImageSkeletonRecognitionOptions & {
        readonly includeSplitPreview?: boolean;
        readonly splitOptions?: AutoSplitOptions;
      };
    };

async function run(): Promise<void> {
  if (!parentPort) return;
  const task = workerData as AutoRigWorkerTask;
  try {
    if (task.kind === 'decode-and-roi') {
      const rgba = await decodeImageFileToRgba(task.absPath);
      const extracted = extractForegroundMask(rgba, task.options);
      const roiPersons = detectForegroundPersons(extracted.mask, rgba.width, rgba.height).persons;
      const targetIdx = Math.max(
        0,
        Math.min(Math.max(0, roiPersons.length - 1), task.options?.personIndex ?? 0),
      );
      const selectedRoiBounds = roiPersons[targetIdx]?.bounds ?? null;
      parentPort.postMessage({ ok: true, rgba, selectedRoiBounds });
      return;
    }

    if (task.kind === 'recognize-and-split') {
      const recognition = recognizeImageSkeleton(task.rgba, task.options);
      const plannedBones = recomputePlannedBonesHierarchy(recognition.bones);
      const splitResult = task.options?.includeSplitPreview
        ? splitCharacterImageIntoParts(
            task.rgba,
            recognition.personMask,
            plannedBones,
            task.options.splitOptions,
          )
        : undefined;
      parentPort.postMessage({
        ok: true,
        recognition,
        plannedBones,
        ...(splitResult ? { splitResult } : {}),
      });
      return;
    }

    parentPort.postMessage({ ok: false, error: 'Unsupported AutoRig worker task.' });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

void run();
