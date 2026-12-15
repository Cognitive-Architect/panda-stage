import { access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { RgbaImageLike } from '../../../domain/autorig-image-analysis';

/**
 * Local CPU-first ONNX Runtime service (Project AutoRig §5, Q22/Q53/Q60/Q96–Q100, #1718 R011).
 *
 * Strictly local — ZERO external APIs, ZERO cloud upload, ZERO Python/CUDA requirement.
 * Runs real CPU ONNX inference via `onnxruntime-node` (MIT) with bundled Apache-2.0
 * MoveNet SinglePose Lightning v4 (`resources/models/pose-lite.onnx`, ~9.0 MB) when
 * present, and degrades gracefully to the built-in silhouette CV pipeline if a model
 * file or native runtime is absent.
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

export interface OnnxPoseCropBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const COCO17_NAMES = [
  'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear',
  'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
  'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
] as const;

interface OrtInputMeta {
  readonly name: string;
  readonly type?: string;
  readonly shape?: readonly (number | string)[];
}

interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly inputMetadata?: readonly OrtInputMeta[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { readonly data: Float32Array | Int32Array | Uint8Array }>>;
}

interface OrtModuleLike {
  readonly InferenceSession: {
    create(modelPath: string, opts: { executionProviders: readonly string[] }): Promise<OrtSessionLike>;
  };
  readonly Tensor: new (type: string, data: Float32Array | Int32Array | Uint8Array, dims: readonly number[]) => unknown;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultModelsDir(): string {
  const candidates: string[] = [];
  const resourceBase = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourceBase) {
    candidates.push(path.join(resourceBase, 'models'));
  }
  candidates.push(path.resolve(process.cwd(), 'resources', 'models'));
  candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'resources', 'models'));

  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'pose-lite.onnx')) || existsSync(dir)) {
      return dir;
    }
  }
  return candidates[0] ?? path.resolve(process.cwd(), 'resources', 'models');
}

function sampleRgbaOnNeutralBg(
  image: RgbaImageLike,
  srcX: number,
  srcY: number,
  bgRgb = 244,
): [number, number, number] {
  if (srcX < 0 || srcY < 0 || srcX > image.width - 1 || srcY > image.height - 1) {
    return [bgRgb, bgRgb, bgRgb];
  }
  const x0 = Math.floor(srcX);
  const y0 = Math.floor(srcY);
  const x1 = Math.min(image.width - 1, x0 + 1);
  const y1 = Math.min(image.height - 1, y0 + 1);
  const fx = srcX - x0;
  const fy = srcY - y0;

  const samplePx = (px: number, py: number): [number, number, number] => {
    const idx = (py * image.width + px) * 4;
    const a = (image.data[idx + 3] ?? 255) / 255;
    const r = (image.data[idx] ?? 0) * a + bgRgb * (1 - a);
    const g = (image.data[idx + 1] ?? 0) * a + bgRgb * (1 - a);
    const b = (image.data[idx + 2] ?? 0) * a + bgRgb * (1 - a);
    return [r, g, b];
  };

  const c00 = samplePx(x0, y0);
  const c10 = samplePx(x1, y0);
  const c01 = samplePx(x0, y1);
  const c11 = samplePx(x1, y1);
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  return [
    c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
    c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
    c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
  ];
}

export class LocalOnnxRuntimeService {
  private readonly modelsDir: string;
  private ortModulePromise: Promise<OrtModuleLike | null> | null = null;
  private readonly sessionCache = new Map<string, Promise<OrtSessionLike>>();

  constructor(modelsDir?: string) {
    this.modelsDir = modelsDir ?? resolveDefaultModelsDir();
  }

  private async loadOrt(): Promise<OrtModuleLike | null> {
    if (!this.ortModulePromise) {
      this.ortModulePromise = (async () => {
        try {
          const modName = 'onnxruntime-node';
          const mod = await import(modName);
          const candidate = (mod?.default ?? mod) as Partial<OrtModuleLike> | undefined;
          if (candidate?.InferenceSession && candidate?.Tensor) {
            return candidate as OrtModuleLike;
          }
          return null;
        } catch {
          return null;
        }
      })();
    }
    return this.ortModulePromise;
  }

  private async getSession(ort: OrtModuleLike, modelPath: string): Promise<OrtSessionLike> {
    let cached = this.sessionCache.get(modelPath);
    if (!cached) {
      cached = ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
      }).catch((err) => {
        this.sessionCache.delete(modelPath);
        throw err;
      });
      this.sessionCache.set(modelPath, cached);
    }
    return cached;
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
   * Runs real local CPU ONNX pose estimation using `pose-lite.onnx` (MoveNet SinglePose
   * Lightning v4: [1, 192, 192, 3] RGB int32/float32 -> [1, 1, 17, 3] COCO-17 keypoints).
   * Uses alpha-composited aspect-preserving square letterboxing (with optional person ROI
   * crop) and maps normalized keypoints back into original full-image pixel coordinates.
   * Returns `null` when unavailable so callers cleanly fall back to silhouette CV.
   */
  async estimatePoseKeypoints(
    image: RgbaImageLike,
    options?: { readonly cropBounds?: OnnxPoseCropBounds },
  ): Promise<Record<string, OnnxPoseKeypoint> | null> {
    const status = await this.inspectStatus();
    if (!status.onnxRuntimeAvailable || !status.poseModelPath) return null;
    try {
      const ort = await this.loadOrt();
      if (!ort) return null;
      const session = await this.getSession(ort, status.poseModelPath);
      const inputName = session.inputNames[0];
      const outputName = session.outputNames[0];
      if (!inputName || !outputName) return null;

      const meta = session.inputMetadata?.[0];
      const inputType = meta?.type === 'float32' ? 'float32' : meta?.type === 'uint8' ? 'uint8' : 'int32';
      const shape = meta?.shape;
      const size =
        typeof shape?.[1] === 'number' && shape[1] >= 64 && shape[1] <= 512
          ? shape[1]
          : 192;

      // Compute square aspect-preserving ROI centered on either optional person cropBounds or full image.
      const roiMinX = options?.cropBounds ? Math.max(0, options.cropBounds.minX) : 0;
      const roiMinY = options?.cropBounds ? Math.max(0, options.cropBounds.minY) : 0;
      const roiMaxX = options?.cropBounds ? Math.min(image.width - 1, options.cropBounds.maxX) : image.width - 1;
      const roiMaxY = options?.cropBounds ? Math.min(image.height - 1, options.cropBounds.maxY) : image.height - 1;
      const roiW = Math.max(1, roiMaxX - roiMinX + 1);
      const roiH = Math.max(1, roiMaxY - roiMinY + 1);
      const margin = options?.cropBounds ? Math.max(roiW, roiH) * 0.12 : 0;
      const boxSize = Math.max(roiW, roiH) + margin * 2;
      const roiCx = (roiMinX + roiMaxX) / 2;
      const roiCy = (roiMinY + roiMaxY) / 2;
      const squareLeft = roiCx - boxSize / 2;
      const squareTop = roiCy - boxSize / 2;

      const pixelCount = size * size * 3;
      const intBuf = inputType === 'int32' ? new Int32Array(pixelCount) : null;
      const uintBuf = inputType === 'uint8' ? new Uint8Array(pixelCount) : null;
      const floatBuf = inputType === 'float32' ? new Float32Array(pixelCount) : null;

      for (let y = 0; y < size; y += 1) {
        const srcY = squareTop + ((y + 0.5) / size) * boxSize;
        for (let x = 0; x < size; x += 1) {
          const srcX = squareLeft + ((x + 0.5) / size) * boxSize;
          const [r, g, b] = sampleRgbaOnNeutralBg(image, srcX, srcY);
          const di = (y * size + x) * 3;
          if (intBuf) {
            intBuf[di] = Math.max(0, Math.min(255, Math.round(r)));
            intBuf[di + 1] = Math.max(0, Math.min(255, Math.round(g)));
            intBuf[di + 2] = Math.max(0, Math.min(255, Math.round(b)));
          } else if (uintBuf) {
            uintBuf[di] = Math.max(0, Math.min(255, Math.round(r)));
            uintBuf[di + 1] = Math.max(0, Math.min(255, Math.round(g)));
            uintBuf[di + 2] = Math.max(0, Math.min(255, Math.round(b)));
          } else if (floatBuf) {
            floatBuf[di] = r / 255;
            floatBuf[di + 1] = g / 255;
            floatBuf[di + 2] = b / 255;
          }
        }
      }

      const tensorData = intBuf ?? uintBuf ?? floatBuf!;
      const tensor = new ort.Tensor(inputType, tensorData, [1, size, size, 3]);
      const outputs = await session.run({ [inputName]: tensor });
      const outData = outputs[outputName]?.data;
      if (!outData || outData.length < 51) return null;

      const result: Record<string, OnnxPoseKeypoint> = {};
      for (let i = 0; i < COCO17_NAMES.length; i += 1) {
        const yNorm = Number(outData[i * 3]!);
        const xNorm = Number(outData[i * 3 + 1]!);
        const conf = Number(outData[i * 3 + 2]!);
        if (!Number.isFinite(xNorm) || !Number.isFinite(yNorm) || !Number.isFinite(conf)) continue;
        const imgX = Math.max(0, Math.min(image.width - 1, squareLeft + xNorm * boxSize));
        const imgY = Math.max(0, Math.min(image.height - 1, squareTop + yNorm * boxSize));
        result[COCO17_NAMES[i]!] = {
          x: imgX,
          y: imgY,
          confidence: conf,
        };
      }
      return Object.keys(result).length > 0 ? result : null;
    } catch {
      return null;
    }
  }
}
