import { act } from 'react';
import { type Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { ProjectSchema, migrateProject, type ProjectAnimationDefinition } from '../../src/domain';
import exampleProject from '../../demo-project/project-v1.example.json';

const roots: Root[] = [];

const containers: HTMLDivElement[] = [];

export function registerRegressionCleanup(): void {
  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    for (const container of containers.splice(0)) {
      container.remove();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
}

function makeMultiFrameTextGraphic() {
  const base = migrateProject(exampleProject);
  const img = base.assets.find((a) => a.kind === 'image')!;
  const sha = 'c'.repeat(64);
  const frameDurationMs = 1000 / 12;
  const animId = '70000000-0000-4000-8000-000000000861';
  const project = ProjectSchema.parse({
    ...base,
    assets: base.assets.map((a) => (a.id === img.id ? { ...a, sha256: sha } : a)),
    animations: [
      {
        id: animId,
        kind: 'fla-graphic',
        name: 'Out-of-Canvas Static Text',
        source: {
          basename: 'text.fla',
          sha256: 'd'.repeat(64),
          renderTargetId: 'fla-render-target-text',
          targetKind: 'graphic-symbol',
          targetName: 'TextSym',
          startFrameIndex: 0,
          endFrameIndex: 1,
          sourceFps: 12,
          canvas: { width: 200, height: 100 },
          documentCanvas: { width: 1920, height: 1080 },
          anchor: { x: 0, y: 0 },
        },
        durationMs: 2 * frameDurationMs,
        frames: [0, 1].map((ordinal) => ({
          ordinal,
          sourceFrameIndex: ordinal,
          assetId: img.id,
          sha256: sha,
          sourceViewport: { x: 0, y: 0, width: 200, height: 100 },
          offset: { x: 0, y: 0 },
          startMs: ordinal * frameDurationMs,
          durationMs: frameDurationMs,
          createdBySequenceImport: false,
        })),
        structure: {
          version: 1,
          frames: [
            {
              ordinal: 0,
              layers: [
                {
                  name: 'TextLayer',
                  nodes: [
                    {
                      type: 'opaque',
                      id: 'txt-0',
                      opaqueKind: 'text',
                      drawOrder: 0,
                      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: -30, ty: 10 },
                      fallbackAssetId: img.id,
                      fallbackScope: 'subtree',
                      fallbackViewBox: { x: 0, y: 0, width: 120, height: 40 },
                      editableText: {
                        left: 0,
                        width: 120,
                        height: 40,
                        runs: [
                          {
                            characters: 'Frame0Text',
                            alignment: 'left',
                            size: 24,
                            lineHeight: 28,
                            lineSpacing: 0,
                            letterSpacing: 0,
                            face: 'Arial',
                            fillColor: '#ffffff',
                            alpha: 1,
                            bold: false,
                            italic: false,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
            {
              ordinal: 1,
              layers: [
                {
                  name: 'TextLayer',
                  nodes: [
                    {
                      type: 'opaque',
                      id: 'txt-1',
                      opaqueKind: 'text',
                      drawOrder: 0,
                      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 220, ty: 80 },
                      fallbackAssetId: img.id,
                      fallbackScope: 'subtree',
                      fallbackViewBox: { x: 0, y: 0, width: 140, height: 40 },
                      editableText: {
                        left: 0,
                        width: 140,
                        height: 40,
                        runs: [
                          {
                            characters: 'Frame1Text',
                            alignment: 'left',
                            size: 24,
                            lineHeight: 28,
                            lineSpacing: 0,
                            letterSpacing: 0,
                            face: 'Arial',
                            fillColor: '#ffffff',
                            alpha: 1,
                            bold: false,
                            italic: false,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  return {
    project,
    animation: project.animations[0] as Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  };
}

export { containers, makeMultiFrameTextGraphic, roots };
