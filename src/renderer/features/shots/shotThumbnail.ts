import {
  buildEditorStageRenderModel,
  resolveCharacterPartVisualSource,
  resolveImageAsset,
  type EvaluatedFlaGraphicVisual,
  type Project,
  type Shot,
} from '../../../domain';
import { buildFlaGraphicSignature } from '../../../shared/stage/fla-graphic-signature';
import { renderFlaGraphicCanvas } from '../canvas/flaGraphicCanvasRenderer';

const SHOT_THUMBNAIL_MAX_EDGE = 256;
export const SHOT_THUMBNAIL_MAX_CONCURRENT_RENDERS = 1;
// Keep a 50-shot episode warm while dropping old revisions after repeated edits.
const MAX_READY_SHOT_THUMBNAILS = 64;

export type ShotThumbnailResult =
  | {
      status: 'empty';
      fingerprint: string;
    }
  | {
      status: 'ready';
      dataUrl: string;
      fingerprint: string;
    }
  | {
      status: 'missing' | 'error';
      fingerprint: string;
      message: string;
    };

export interface ShotThumbnailRequest {
  projectRoot: string;
  project: Project;
  shot: Shot;
}

export interface ShotThumbnailRequestIdentity {
  projectRoot: string;
  fingerprint: string;
}

export function isShotThumbnailRequestCurrent(
  current: ShotThumbnailRequestIdentity | null,
  completed: ShotThumbnailRequestIdentity,
): boolean {
  return (
    current?.projectRoot === completed.projectRoot &&
    current.fingerprint === completed.fingerprint
  );
}

/**
 * Collect only the project object references that can affect a single shot's
 * thumbnail fingerprint. Unrelated shots, dialogues, audio clips, assets, or
 * characters do not invalidate this shot's memoized fingerprint.
 */
export function collectShotThumbnailInputRefs(
  project: Project,
  shot: Shot,
): readonly unknown[] {
  const refs: unknown[] = [project.width, project.height, shot];
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset] as const));
  const charactersById = new Map(
    project.characters.map((character) => [character.id, character] as const),
  );
  const animationsById = new Map(
    project.animations.map((animation) => [animation.id, animation] as const),
  );
  const seenAssets = new Set<string>();
  const seenCharacters = new Set<string>();
  const seenAnimations = new Set<string>();

  const pushAsset = (assetId: string | undefined): void => {
    if (!assetId || seenAssets.has(assetId)) return;
    seenAssets.add(assetId);
    refs.push(assetsById.get(assetId) ?? `missing-asset:${assetId}`);
  };
  const pushAnimation = (animationId: string | undefined): void => {
    if (!animationId || seenAnimations.has(animationId)) return;
    seenAnimations.add(animationId);
    const animation = animationsById.get(animationId);
    refs.push(animation ?? `missing-animation:${animationId}`);
    if (!animation) return;
    for (const frame of animation.frames) {
      pushAsset(frame.assetId);
    }
    if ('structure' in animation && animation.structure) {
      // Structured FLA graphics can reference project bitmap assets inside nested
      // symbol definitions; include the assets collection only for those shots.
      refs.push(project.assets);
    }
  };
  const pushCharacter = (characterId: string): void => {
    if (seenCharacters.has(characterId)) return;
    seenCharacters.add(characterId);
    const character = charactersById.get(characterId);
    refs.push(character ?? `missing-character:${characterId}`);
    if (!character) return;
    if (character.mode !== 'composite' && character.skins?.length) refs.push(project.assets, project.animations);
    if (character.mode === 'adaptive-parts') {
      for (const part of character.parts) {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (visualSource.kind === 'image') pushAsset(visualSource.assetId);
        else pushAnimation(visualSource.animationId);
      }
      for (const expression of character.expressions ?? []) {
        pushAsset(expression.assetId);
        if (expression.visualSource?.kind === 'fla-graphic') {
          pushAnimation(expression.visualSource.animationId);
        }
      }
    } else if (character.mode === 'composite') {
      pushAsset(character.bodyAssetId);
      for (const expression of character.expressions) {
        pushAsset(expression.assetId);
        if (expression.visualSource?.kind === 'fla-graphic') {
          pushAnimation(expression.visualSource.animationId);
        }
      }
    } else {
      pushAsset(character.baseAssetId);
      for (const expression of character.expressions) {
        pushAsset(expression.assetId);
        if (expression.visualSource?.kind === 'fla-graphic') {
          pushAnimation(expression.visualSource.animationId);
        }
      }
    }
  };

  for (const layer of shot.layers) {
    if (layer.source.kind === 'asset' || layer.source.kind === 'video') {
      pushAsset(layer.source.assetId);
    } else if (layer.source.kind === 'animation') {
      pushAnimation(layer.source.animationId);
    } else if (layer.source.kind === 'character') {
      pushCharacter(layer.source.characterId);
      if (layer.characterAppearance) refs.push(project.assets, project.animations);
      if (layer.characterPartOverrides) {
        for (const override of Object.values(layer.characterPartOverrides)) {
          const source = override?.visual?.source;
          if (source?.kind === 'image') pushAsset(source.assetId);
          else if (source?.kind === 'fla-graphic') pushAnimation(source.animationId);
        }
      }
    } else if (layer.source.kind === 'composition') {
      refs.push(project.compositions, project.assets, project.characters, project.animations);
    }
  }
  return refs;
}

export function areShotThumbnailInputRefsEqual(
  previous: readonly unknown[] | null,
  next: readonly unknown[] | null,
): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    if (!Object.is(previous[i], next[i])) return false;
  }
  return true;
}

function assetContentFingerprint(project: Project, assetId: string) {
  const asset = resolveImageAsset(project, assetId);
  if (!asset) return { id: assetId, missing: true };
  return {
    id: asset.id,
    sha256: asset.sha256 ?? null,
    // Assets without a content hash cannot safely reuse a path-independent key.
    ...(asset.sha256 ? {} : { relativePath: asset.relativePath }),
  };
}

function unresolvedFingerprint(project: Project, shot: Shot): string {
  return JSON.stringify({
    version: 3,
    state: 'unresolved-visual',
    stage: { width: project.width, height: project.height },
    backgroundLayerId: shot.backgroundLayerId,
    layers: shot.layers.map((layer) => {
      const characterSource =
        layer.source.kind === 'character' ? layer.source : null;
      const character = characterSource
        ? project.characters.find(
            (candidate) => candidate.id === characterSource.characterId,
          )
        : undefined;
      const expressionCharacter =
        character && character.mode !== 'adaptive-parts' ? character : undefined;
      const expression = characterSource
        ? expressionCharacter?.expressions.find(
            (candidate) => candidate.id === characterSource.expressionId,
          ) ??
          expressionCharacter?.expressions.find(
            (candidate) => candidate.id === expressionCharacter.defaultExpressionId,
          )
        : undefined;
      const assetIds =
        layer.source.kind === 'asset'
          ? [layer.source.assetId]
          : character?.mode === 'adaptive-parts'
            ? [
                ...character.parts.flatMap((part) => {
                  const visualSource = resolveCharacterPartVisualSource(part);
                  return visualSource.kind === 'image'
                    ? [visualSource.assetId]
                    : [];
                }),
                ...(character.expressions ?? []).flatMap((expression) =>
                  expression.assetId ? [expression.assetId] : [],
                ),
              ]
            : character?.mode === 'composite'
            ? [character.bodyAssetId, expression?.assetId].filter(
                (assetId): assetId is string => Boolean(assetId),
              )
            : expression?.assetId
              ? [expression.assetId]
              : [];
      return {
        kind:
          character?.mode === 'adaptive-parts'
            ? 'adaptive-parts-character'
            : character?.mode === 'composite'
            ? 'composite-character'
            : character
              ? 'single-image-character'
              : layer.source.kind === 'asset'
                ? 'ordinary-image'
                : 'unresolved-character',
        assets: assetIds.map((assetId) =>
          assetContentFingerprint(project, assetId),
        ),
        facePlacement:
          character?.mode === 'composite' ? character.facePlacement : null,
        adaptiveParts:
          character?.mode === 'adaptive-parts'
            ? {
                sourceRootTransform: character.sourceRootTransform,
                parts: character.parts.map((part) => {
                  const visualSource = resolveCharacterPartVisualSource(part);
                  return {
                    partId: part.partId,
                    visualSource:
                      visualSource.kind === 'image'
                        ? { kind: 'image', assetId: visualSource.assetId }
                        : {
                            kind: 'fla-graphic',
                            animationId: visualSource.animationId,
                            instanceTransformOverrides:
                              visualSource.instanceTransformOverrides ?? null,
                          },
                    restTransform: part.restTransform,
                    imageMapping: part.imageMapping ?? null,
                    drawOrder: part.drawOrder,
                    visible: part.visible,
                  };
                }),
                faceBinding: character.faceBinding ?? null,
                expressions: character.expressions ?? [],
                defaultExpressionId: character.defaultExpressionId ?? null,
              }
            : null,
        owner: {
          anchor: layer.anchor,
          x: layer.x,
          y: layer.y,
          scaleX: layer.scaleX,
          scaleY: layer.scaleY,
          flipX: layer.flipX,
          rotationDeg: layer.rotationDeg,
          opacity: layer.opacity,
          visible: layer.visible,
          zIndex: layer.zIndex,
        },
      };
    }),
  });
}

function graphicFingerprint(project: Project, graphic?: EvaluatedFlaGraphicVisual) {
  if (!graphic) return null;
  return {
    drawing: buildFlaGraphicSignature(graphic) ?? {
      mode: graphic.mode,
      frameOrdinal: graphic.frameOrdinal,
      instanceColor: graphic.instanceColor,
      layers: graphic.layers,
    },
    resources: graphic.resourceAssetIds.map(id => assetContentFingerprint(project, id)),
  };
}

/**
 * The thumbnail key intentionally excludes shot name, duration, dialogue,
 * subtitle, and audio fields. Only inputs that change the base composition
 * participate, so unrelated editor revisions do not rebuild every thumbnail.
 * These keys live only in this renderer. Share immutable FLA source nodes
 * across poses instead of copying their vector paths into every row.
 */
export function shotThumbnailFingerprint(
  project: Project,
  shot: Shot,
): string {
  try {
    const model = buildEditorStageRenderModel(project, shot);
    return JSON.stringify({
      version: 5,
      stage: { width: model.width, height: model.height },
      backgroundLayerId: model.backgroundLayerId,
      layers: model.layers.map(({ evaluated, render, visual }) => ({
        kind: visual.kind,
        background: render.isBackground,
        // Author-level coverage masks (#1454) hide their mask Layer from the
        // thumbnail; the formal clipping itself is applied by Stage/Preview/Export.
        coverageMask: evaluated.coverageMask ?? null,
        owner: visual.ownerTransform,
        facePlacement: visual.facePlacement,
        parts: visual.parts.map((part) => ({
          partId: part.partId,
          slot: part.slot,
          asset: part.assetId ? assetContentFingerprint(project, part.assetId) : null,
          flaGraphic: graphicFingerprint(project, part.flaGraphic),
          localRect: part.localRect,
          imageTransform: part.imageTransform ?? null,
          visible: part.visible ?? true,
          rotationDeg: part.rotationDeg,
          flipX: part.flipX,
          drawOrder: part.drawOrder,
        })),
        flaGraphic: graphicFingerprint(project, visual.flaGraphic),
      })),
    });
  } catch {
    // Keep malformed or temporarily unresolvable project snapshots on the
    // existing placeholder path instead of letting fingerprinting crash React.
    return unresolvedFingerprint(project, shot);
  }
}

class ShotThumbnailSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ShotThumbnailSourceError';
  }
}

type ThumbnailQueueJob = {
  run: () => Promise<void>;
};

const thumbnailQueue: ThumbnailQueueJob[] = [];
let activeThumbnailRenders = 0;

function drainThumbnailQueue(): void {
  while (
    activeThumbnailRenders < SHOT_THUMBNAIL_MAX_CONCURRENT_RENDERS &&
    thumbnailQueue.length > 0
  ) {
    const job = thumbnailQueue.shift()!;
    activeThumbnailRenders += 1;
    void job.run().then(
      () => {
        activeThumbnailRenders -= 1;
        drainThumbnailQueue();
      },
      () => {
        activeThumbnailRenders -= 1;
        drainThumbnailQueue();
      },
    );
  }
}

function enqueueThumbnailRender<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    thumbnailQueue.push({
      run: async () => {
        try {
          resolve(await work());
        } catch (error) {
          reject(error);
        }
      },
    });
    drainThumbnailQueue();
  });
}

const readyThumbnails = new Map<string, string>();
const inFlightThumbnails = new Map<string, Promise<ShotThumbnailResult>>();
const readyAssetDataUrls = new Map<string, string>();
const inFlightAssetDataUrls = new Map<string, Promise<string>>();

function scopedKey(projectRoot: string, value: string): string {
  return `${projectRoot}\u0000${value}`;
}

function safeMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/gu, ' ').trim().slice(0, 300) || fallback;
}

async function readAssetThumbnail(
  projectRoot: string,
  asset: {
    id: string;
    name: string;
    sha256?: string;
  },
  allowCanvasImageFallback = false,
): Promise<string> {
  const key = scopedKey(
    projectRoot,
    `${asset.id}\u0000${asset.sha256 ?? ''}\u0000${allowCanvasImageFallback ? 'canvas-image' : 'thumbnail-only'}`,
  );
  const cached = readyAssetDataUrls.get(key);
  if (cached) return cached;
  const existing = inFlightAssetDataUrls.get(key);
  if (existing) return existing;

  const request = (async () => {
    if (typeof window === 'undefined' || !window.pandaStage?.assets) {
      throw new Error('Panda Stage asset thumbnail API is unavailable.');
    }
    const response = await window.pandaStage.assets.readThumbnail({
      projectRoot,
      assetId: asset.id,
      sha256: asset.sha256,
    });
    if (response.ok && response.status === 'ready') return response.dataUrl;
    if (allowCanvasImageFallback && asset.sha256) {
      const canvasImage = await window.pandaStage.assets.readCanvasImage({
        projectRoot,
        assetId: asset.id,
        sha256: asset.sha256,
      });
      if (canvasImage.ok) {
        const blob = new Blob(
          [canvasImage.bytes.buffer as ArrayBuffer],
          { type: canvasImage.mimeType },
        );
        const reader = new FileReader();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          reader.onload = () => {
            if (typeof reader.result === 'string') resolve(reader.result);
            else reject(new Error('Canvas image data URL could not be created.'));
          };
          reader.onerror = () => reject(reader.error ?? new Error('Canvas image read failed.'));
          reader.readAsDataURL(blob);
        });
        return dataUrl;
      }
    }
    const message = response.ok
      ? `Asset thumbnail is unavailable for “${asset.name}”.`
      : response.error.message;
    throw new ShotThumbnailSourceError(message);
  })();
  const shared = request.then(
    (dataUrl) => {
      readyAssetDataUrls.set(key, dataUrl);
      inFlightAssetDataUrls.delete(key);
      return dataUrl;
    },
    (error: unknown) => {
      inFlightAssetDataUrls.delete(key);
      throw error;
    },
  );
  inFlightAssetDataUrls.set(key, shared);
  return shared;
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    if (typeof window === 'undefined' || typeof window.Image !== 'function') {
      reject(new Error('Browser image loading is unavailable.'));
      return;
    }
    const image = new window.Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Asset thumbnail image failed to load.'));
    image.src = dataUrl;
  });
}

export async function createShotThumbnailDataUrl(input: ShotThumbnailRequest): Promise<string> {
  return (await createShotThumbnailCanvas(input)).toDataURL('image/png');
}

export async function createShotThumbnailCanvas(
  input: ShotThumbnailRequest,
  exactPreview?: { viewport: { width: number; height: number }; load: (assetId: string) => Promise<HTMLImageElement> },
): Promise<HTMLCanvasElement> {
  let model;
  try {
    model = buildEditorStageRenderModel(input.project, input.shot);
  } catch (error) {
    throw new ShotThumbnailSourceError(
      safeMessage(error, 'Shot visual source is unavailable.'),
      { cause: error },
    );
  }
  if (model.layers.length === 0) {
    throw new ShotThumbnailSourceError('Shot has no visual layers.');
  }

  const structuredResourceAssetIds = new Set(
    model.layers.flatMap(({ visual }) => visual.flaGraphic?.resourceAssetIds ?? []),
  );
  const legacyAssetIds = new Set(
    model.layers.flatMap(({ visual }) =>
      visual.flaGraphic
        ? []
        : visual.parts.flatMap((part) => (part.assetId ? [part.assetId] : [])),
    ),
  );
  const assetsById = new Map(
    model.layers.flatMap(({ visual }) =>
      visual.parts.flatMap((part) => {
        if (!part.assetId) return [];
        const asset = resolveImageAsset(input.project, part.assetId);
        if (!asset) {
          throw new ShotThumbnailSourceError(
            `Unable to resolve the thumbnail asset for visual part “${part.partId}”.`,
          );
        }
        return [[asset.id, asset] as const];
      }),
    ),
  );
  const structuredAssetsById = new Map(
    model.layers.flatMap(({ visual }) =>
      [
        ...(visual.flaGraphic?.resourceAssetIds ?? []),
        ...visual.parts.flatMap((part) => part.flaGraphic?.resourceAssetIds ?? []),
      ].flatMap((assetId) => {
        if (assetsById.has(assetId)) return [];
        const asset = resolveImageAsset(input.project, assetId);
        return asset ? [[asset.id, asset] as const] : [];
      }),
    ),
  );
  for (const { visual } of model.layers) {
    if (
      visual.parts.length === 0 ||
      (visual.kind === 'composite-character' &&
        (!visual.parts.some((part) => part.slot === 'body') ||
          !visual.parts.some((part) => part.slot === 'face')))
    ) {
      throw new ShotThumbnailSourceError(
        'Shot visual is incomplete; refusing to render a partial Character.',
      );
    }
  }
  const assets = [...assetsById.values()];
  const exactImages = exactPreview ? await Promise.all(
    [...new Set(model.layers.flatMap(({ visual }) => [
      ...visual.resources.required.map(resource => resource.assetId),
      ...visual.parts.filter(part => part.visible !== false).flatMap(part => [
        ...(part.assetId ? [part.assetId] : []),
        ...(part.flaGraphic?.resourceAssetIds ?? []),
      ]),
    ]))].map(async assetId => [assetId, await exactPreview.load(assetId)] as const),
  ) : null;
  const imageEntries = exactImages ?? await Promise.all(
    assets.map(async (asset) => {
      try {
        const dataUrl = await readAssetThumbnail(
          input.projectRoot,
          asset,
          structuredResourceAssetIds.has(asset.id) && !legacyAssetIds.has(asset.id),
        );
        return [asset.id, await loadImage(dataUrl)] as const;
      } catch (error) {
        throw new ShotThumbnailSourceError(
          safeMessage(
            error,
            `Unable to load the thumbnail for “${asset.name}”.`,
          ),
          { cause: error },
        );
      }
    }),
  );
  const structuredImageEntries = exactPreview ? [] : await Promise.all(
    [...structuredAssetsById.values()].map(async (asset) => {
      try {
        const dataUrl = await readAssetThumbnail(input.projectRoot, asset, true);
        return [asset.id, await loadImage(dataUrl)] as const;
      } catch {
        // Missing structure resources degrade at their node; the baked frame
        // remains available as the legacy fallback for non-structured frames.
        return null;
      }
    }),
  );

  if (typeof document === 'undefined') {
    throw new Error('Shot thumbnail canvas is unavailable.');
  }
  const canvas = document.createElement('canvas');
  const viewport = exactPreview?.viewport ?? model;
  const scale = Math.min(
    SHOT_THUMBNAIL_MAX_EDGE / viewport.width,
    SHOT_THUMBNAIL_MAX_EDGE / viewport.height,
  );
  canvas.width = Math.max(1, Math.round(viewport.width * scale));
  canvas.height = Math.max(1, Math.round(viewport.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Shot thumbnail canvas context is unavailable.');

  const compositeCanvas = model.layers.some(
    ({ visual }) =>
      visual.kind === 'composite-character' ||
      visual.kind === 'adaptive-parts-character',
  )
    ? document.createElement('canvas')
    : null;
  if (compositeCanvas) {
    compositeCanvas.width = canvas.width;
    compositeCanvas.height = canvas.height;
  }
  const compositeContext = compositeCanvas?.getContext('2d') ?? null;
  if (compositeCanvas && !compositeContext) {
    throw new Error('Shot thumbnail composite canvas context is unavailable.');
  }

  if (!exactPreview) {
    context.fillStyle = '#111914';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  const images = new Map([
    ...imageEntries,
    ...structuredImageEntries.filter(
      (entry): entry is readonly [string, HTMLImageElement] => entry !== null,
    ),
  ]);
  for (const { evaluated, render, visual } of model.layers) {
    if (!render.visible) continue;
    // Author-level mask Layers are authoring-only output (#1454). Thumbnails are
    // a reduced-fidelity base-composition preview (like Camera/Parenting), so the
    // mask art is hidden here; the exact clip ships in the shared Stage renderer.
    if (evaluated.coverageMask?.role === 'mask-layer') continue;
    const structuredCanvas = visual.flaGraphic
      ? renderFlaGraphicCanvas(visual.flaGraphic, images, scale)
      : null;
    const drawOwnerParts = (
      target: CanvasRenderingContext2D,
      opacity: number,
    ) => {
      target.save();
      target.translate(render.x * scale, render.y * scale);
      target.rotate((render.rotationDeg * Math.PI) / 180);
      target.globalAlpha = opacity;
      target.scale(render.scaleX * scale, render.scaleY * scale);
      if (structuredCanvas && visual.flaGraphic) {
        target.drawImage(
          structuredCanvas.canvas,
          structuredCanvas.rect.x,
          structuredCanvas.rect.y,
          structuredCanvas.rect.width,
          structuredCanvas.rect.height,
        );
        target.restore();
        return;
      }
      for (const part of [...visual.parts].sort((left, right) => left.drawOrder - right.drawOrder)) {
        if (part.visible === false) continue;
        const partStructuredCanvas = part.flaGraphic
          ? renderFlaGraphicCanvas(part.flaGraphic, images)
          : null;
        const image = part.assetId ? images.get(part.assetId) : undefined;
        if (part.flaGraphic) {
          if (!partStructuredCanvas && exactPreview) throw new ShotThumbnailSourceError('A required Graphic part could not be composed.');
          if (!partStructuredCanvas) continue;
        } else if (!image) {
          throw new ShotThumbnailSourceError(
            `Unable to resolve the thumbnail for visual part “${part.partId}”.`,
          );
        }
        const { x, y, width, height } = part.localRect;
        target.save();
        target.globalAlpha *= part.opacity ?? 1;
        if (part.imageTransform) {
          const transform = part.imageTransform;
          target.transform(
            transform.a,
            transform.b,
            transform.c,
            transform.d,
            transform.tx,
            transform.ty,
          );
          if (part.flaGraphic && partStructuredCanvas) {
            target.drawImage(
              partStructuredCanvas.canvas,
              partStructuredCanvas.rect.x + part.flaGraphic.canvas.width / 2,
              partStructuredCanvas.rect.y + part.flaGraphic.canvas.height / 2,
              partStructuredCanvas.rect.width,
              partStructuredCanvas.rect.height,
            );
          } else if (image) {
            target.drawImage(image, 0, 0, width, height);
          }
        } else {
          target.translate(x + width / 2, y + height / 2);
          target.rotate((part.rotationDeg * Math.PI) / 180);
          target.scale(part.flipX ? -1 : 1, 1);
          if (part.flaGraphic && partStructuredCanvas) {
            target.drawImage(
              partStructuredCanvas.canvas,
              partStructuredCanvas.rect.x,
              partStructuredCanvas.rect.y,
              partStructuredCanvas.rect.width,
              partStructuredCanvas.rect.height,
            );
          } else if (image) {
            target.drawImage(image, -width / 2, -height / 2, width, height);
          }
        }
        target.restore();
      }
      target.restore();
    };

    const flattenedVisual =
      visual.kind === 'composite-character' ||
      visual.kind === 'adaptive-parts-character';
    if (!flattenedVisual) {
      drawOwnerParts(context, render.opacity);
      continue;
    }

    const target = compositeContext!;
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, canvas.width, canvas.height);
    drawOwnerParts(target, 1);
    context.save();
    context.globalAlpha = render.opacity;
    context.drawImage(compositeCanvas!, 0, 0);
    context.restore();
  }
  return canvas;
}

export function requestShotThumbnail(
  input: ShotThumbnailRequest,
): Promise<ShotThumbnailResult> {
  const fingerprint = shotThumbnailFingerprint(input.project, input.shot);
  if (input.shot.layers.length === 0) {
    return Promise.resolve({ status: 'empty', fingerprint });
  }

  const key = scopedKey(input.projectRoot, fingerprint);
  const cached = readyThumbnails.get(key);
  if (cached) {
    return Promise.resolve({ status: 'ready', dataUrl: cached, fingerprint });
  }
  const existing = inFlightThumbnails.get(key);
  if (existing) return existing;

  const request = enqueueThumbnailRender(() =>
    createShotThumbnailDataUrl(input),
  ).then(
    (dataUrl): ShotThumbnailResult => {
      readyThumbnails.set(key, dataUrl);
      if (readyThumbnails.size > MAX_READY_SHOT_THUMBNAILS) {
        const oldest = readyThumbnails.keys().next().value;
        if (oldest !== undefined) readyThumbnails.delete(oldest);
      }
      inFlightThumbnails.delete(key);
      return { status: 'ready', dataUrl, fingerprint };
    },
    (error: unknown): ShotThumbnailResult => {
      inFlightThumbnails.delete(key);
      return {
        status: error instanceof ShotThumbnailSourceError ? 'missing' : 'error',
        fingerprint,
        message: safeMessage(error, 'Shot thumbnail generation failed.'),
      };
    },
  );
  inFlightThumbnails.set(key, request);
  return request;
}

