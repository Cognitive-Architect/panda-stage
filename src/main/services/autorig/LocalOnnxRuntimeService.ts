import { access } from 'node:fs/promises';
import path from 'node:path';
import type { RgbaImageLike } from '../../../domain/autorig-image-analysis';

/**
 * Local CPU-first ONNX Runtime service (Project AutoRig §5, Q22/Q53/Q60/Q96–Q100).
 *
 * Strictly local — ZERO external APIs, ZERO cloud upload, ZERO Python/CUDA requirement.
 * Loads optional local ONNX model artifacts (e.g. MoveNet / RTMPose / U2NetP) from
 * `resources/models/` or user-imported model cache when present; transparently reports
 * availability and degrades gracefully to the built-in silhouette CV pipeline when an
 * optional model file or native runtime is not installed.
 */

export interface LocalModelStatus {
  readonly onnxRuntimeAvailable: boolean;
  readonly executionProvider: 'cpu' | 'none';
  readonly modelsDir: string;
  readonly poseModelPath: string | null;
  readonly foregroundModelPath: string | null;
  readonly inpaintModelPath: string | null;
}

export interface OnnxPoseKeypoint {
  readonly x: number;
  readonly y: number;
  readonly confidence: number;
}

const COCO17_NAMES = [
  'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear',
  'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
  'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
] as const;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export class LocalOnnxRuntimeService {
  private readonly modelsDir: string;
  private ortModulePromise: Promise<unknown | null> | null = null;

  constructor(modelsDir?: string) {
    const resourceBase = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    this.modelsDir = modelsDir ?? (
      resourceBase
        ? path.join(resourceBase, 'models')
        : path.resolve(process.cwd(), 'resources', 'models')
    );
  }

  private async loadOrt(): Promise<Record<string, unknown> | null> {
    if (!this.ortModulePromise) {
      this.ortModulePromise = (async () => {
        try {
          // Optional dependency: only loaded if installed and ABI-compatible.
          const modName = 'onnxruntime-node';
          return await import(modName);
        } catch {
          return null;
        }
      })();
    }
    return (await this.ortModulePromise) as Record<string, unknown> | null;
  }

  async inspectStatus(): Promise<LocalModelStatus> {
    const ort = await this.loadOrt();
    const poseCandidate = path.join(this.modelsDir, 'pose-lite.onnx');
    const fgCandidate = path.join(this.modelsDir, 'u2netp.onnx');
    const inpaintCandidate = path.join(this.modelsDir, 'inpaint-lite.onnx');
    const [hasPose, hasFg, hasInpaint] = await Promise.all([
      fileExists(poseCandidate),
      fileExists(fgCandidate),
      fileExists(inpaintCandidate),
    ]);
    return {
      onnxRuntimeAvailable: Boolean(ort),
      executionProvider: ort ? 'cpu' : 'none',
      modelsDir: this.modelsDir,
      poseModelPath: hasPose ? poseCandidate : null,
      foregroundModelPath: hasFg ? fgCandidate : null,
      inpaintModelPath: hasInpaint ? inpaintCandidate : null,
    };
  }

  /**
   * Attempts local CPU pose estimation using `pose-lite.onnx` (MoveNet-style 192x192
   * RGB uint8/float32 input -> [1,1,17,3] keypoints) if both runtime and model exist.
   * Returns `null` when unavailable so callers cleanly fall back to silhouette CV.
   */
  async estimatePoseKeypoints(
    image: RgbaImageLike,
  ): Promise<Record<string, OnnxPoseKeypoint> | null> {
    const status = await this.inspectStatus();
    if (!status.onnxRuntimeAvailable || !status.poseModelPath) return null;
    try {
      const ort = (await this.loadOrt()) as {
        InferenceSession: { create(modelPath: string, opts: unknown): Promise<{
          inputNames: string[];
          outputNames: string[];
          run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>>;
        }> };
        Tensor: new (type: string, data: Float32Array | Int32Array, dims: number[]) => unknown;
      };
      const session = await ort.InferenceSession.create(status.poseModelPath, {
        executionProviders: ['cpu'],
      });
      const size = 192;
      const input = new Float32Array(size * size * 3);
      for (let y = 0; y < size; y += 1) {
        const sy = Math.min(image.height - 1, Math.floor((y * image.height) / size));
        for (let x = 0; x < size; x += 1) {
          const sx = Math.min(image.width - 1, Math.floor((x * image.width) / size));
          const si = (sy * image.width + sx) * 4;
          const di = (y * size + x) * 3;
          input[di] = image.data[si]! / 255;
          input[di + 1] = image.data[si + 1]! / 255;
          input[di + 2] = image.data[si + 2]! / 255;
        }
      }
      const inputName = session.inputNames[0]!;
      const tensor = new ort.Tensor('float32', input, [1, size, size, 3]);
      const outputs = await session.run({ [inputName]: tensor });
      const outData = outputs[session.outputNames[0]!]?.data;
      if (!outData || outData.length < 51) return null;
      const result: Record<string, OnnxPoseKeypoint> = {};
      for (let i = 0; i < COCO17_NAMES.length; i += 1) {
        const yNorm = outData[i * 3]!;
        const xNorm = outData[i * 3 + 1]!;
        const conf = outData[i * 3 + 2]!;
        result[COCO17_NAMES[i]!] = {
          x: xNorm * image.width,
          y: yNorm * image.height,
          confidence: conf,
        };
      }
      return result;
    } catch {
      return null;
    }
  }
}
