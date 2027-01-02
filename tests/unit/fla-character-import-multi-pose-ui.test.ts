// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FlaPartPreviewRequest, FlaPartPreviewResponse, FlaPartRefetchResponse } from '../../src/shared/fla-part-preview-api';
import type { FlaRenderableTargetCatalogEntry } from '../../src/shared/fla-static-snapshot-api';
import { FlaCharacterImportFlow } from '../../src/renderer/features/fla-import/FlaCharacterImportFlow';
import { FlaInspectionLifecycle } from '../../src/renderer/fla-import/fla-inspection-lifecycle';
import { CharacterService } from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const PNG_BYTES = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

function pngPayload(shaChar: string) {
  return {
    width: 100,
    height: 100,
    pixelCount: 10_000,
    sha256: shaChar.repeat(64),
    byteLength: PNG_BYTES.byteLength,
    bytes: PNG_BYTES.slice(),
  };
}

function makePoseEntry(index: number, label: string): FlaRenderableTargetCatalogEntry {
  return {
    target: {
      renderTargetId: `fla-render-target-${String(index).padStart(64, '0')}`,
      kind: 'graphic-symbol',
      userLabel: label,
      sourceLibraryItemName: label,
      frameCount: 1,
      selectedFrameIndex: 0,
      compatibility: ['exact'],
    },
    catalogRole: 'graphic-state',
    isBlank: false,
    previewSupported: true,
  };
}

function makePartPreviewResponse(
  request: { requestId: string; sessionId: string; generation: number; target: { renderTargetId: string; selectedFrameIndex: number } },
  label: string,
  planId: string,
  partStatus: 'ready' | 'invalidated' = 'ready',
): FlaPartPreviewResponse {
  const unitA = `part-unit-${label.charCodeAt(0)}-aaaaaaa1`;
  const unitB = `part-unit-${label.charCodeAt(0)}-bbbbbbb2`;
  return {
    ok: true,
    status: 'PREVIEW_READY',
    capability: 'EDITABLE_PARTS_READY',
    requestId: request.requestId,
    sessionId: request.sessionId,
    generation: request.generation,
    planId,
    poseIdentity: 'f'.repeat(64),
    target: {
      renderTargetId: request.target.renderTargetId,
      userLabel: label,
      frameCount: 1,
      selectedFrameIndex: request.target.selectedFrameIndex,
    },
    stage: { width: 100, height: 100, pixelCount: 10_000 },
    nativePreview: pngPayload('1'),
    reassembledPreview: pngPayload('2'),
    partPreviews: [
      {
        unitId: unitA,
        occurrenceId: `occ-${'a'.repeat(24)}`,
        sourceKind: 'graphic-symbol-occurrence',
        sourceSymbolId: `${label}/躯干`,
        sourceAddress: `sym:${label}:body`,
        adapterIdentity: null,
        sourceDefinitionFrameCount: 1,
        layerName: '躯干',
        drawOrder: 0,
        occurrencePath: [label, `${label}/躯干`],
        pivot: { x: 12, y: 24 },
        clipping: { masked: false, maskCount: 0 },
        partStatus: 'ready',
        image: pngPayload('3'),
      },
      {
        unitId: unitB,
        occurrenceId: `occ-${'b'.repeat(24)}`,
        sourceKind: 'graphic-symbol-occurrence',
        sourceSymbolId: `${label}/右手`,
        sourceAddress: `sym:${label}:hand`,
        adapterIdentity: null,
        sourceDefinitionFrameCount: 1,
        layerName: '右手',
        drawOrder: 1,
        occurrencePath: [label, `${label}/手臂`, `${label}/右手`],
        pivot: { x: 48, y: 60 },
        clipping: { masked: true, maskCount: 1 },
        partStatus,
        image: pngPayload('4'),
      },
    ],
    metrics: {
      preparedSourceCacheHit: true,
      sourcePreparationCountForRequest: 0,
      displayListResolveCount: 3,
      rasterCount: 4,
      unitCount: 2,
      totalPngBytes: PNG_BYTES.byteLength * 4,
      elapsedMs: 12,
    },
  };
}

describe('FlaCharacterImportFlow real multi-pose interaction (#1983 / #2032)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    editorProjectStore.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  it.each(['late', 'cancelled at capacity', 'batch'] as const)(
    'keeps pose repairs when duplicate Graphics are selected (%s)', async (scenario) => {
    editorProjectStore.open('fla-scene-and-poses', buildProject());
    const sessionId = randomUUID();
    const scene = {
      target: { ...makePoseEntry(0, '主场景').target, kind: 'scene', sourceTimelineIndex: 0 },
      catalogRole: 'scene',
    };
    const otherPoses = Array.from({ length: 8 }, (_, index) => '备用' + index);
    const poses = ['站立', '转身', '侧身', ...otherPoses].map((label, i) => ({
      target: makePoseEntry(i + 1, label).target, catalogRole: 'scene-referenced-graphic',
    }));
    const catalog = vi.fn(async () => ({
      ok: true, sessionId, omittedCandidateCount: 0,
      entries: [...poses, scene].map(entry => ({ ...entry, unchecked: true, isBlank: false, previewSupported: false })),
    }));
    const cancel = vi.fn(async () => ({ accepted: true }));
    let release: (() => void) | undefined;
    let fullPreviews = 0;
    const partPreview = vi.fn(async (request: FlaPartPreviewRequest) => {
      if (request.target.renderTargetId === poses[1]!.target.renderTargetId) {
        return { ok: false, status: 'ERROR', capability: 'UNSUPPORTED', error: {
          code: 'TARGET_EMPTY', message: '该姿势是空白画格。',
        } };
      }
      if (request.target.renderTargetId === poses[2]!.target.renderTargetId) {
        return { ok: false, status: 'ERROR', capability: 'UNSUPPORTED', error: {
          code: 'UNSUPPORTED_SOURCE', message: 'Shape has no supported path data: fla-shape-internal',
        } };
      }
      const pose = makePartPreviewResponse(request, '站立', randomUUID(), 'invalidated');
      if (request.purpose !== 'graphic-instance') return pose;
      if (!pose.ok || pose.capability !== 'EDITABLE_PARTS_READY') throw new Error('Expected a pose');
      const parts = pose.partPreviews.map(part => ({
        ...part, sourceSymbolId: '站立/右手', graphicInstanceImportable: true, partStatus: 'ready',
      }));
      if (request.deferMultiple) return {
        ok: true, status: 'CHOICES_READY', capability: 'GRAPHIC_CHOICES', requestId: request.requestId,
        sessionId, generation: request.generation,
        choices: parts.map(({ unitId, sourceSymbolId, sourceDefinitionFrameCount }) =>
          ({ unitId, sourceSymbolId, sourceDefinitionFrameCount })),
      };
      if (scenario !== 'late' || ++fullPreviews === 2) {
        await new Promise<void>(resolve => { release = resolve; });
        if (scenario !== 'late') return { ok: false, status: 'CANCELLED', error: { code: 'RENDER_CANCELLED', message: 'Cancelled' } };
      }
      return { ...pose, capability: 'GRAPHIC_INSTANCES_READY', reassembledPreview: null, partPreviews: parts };
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }));
    vi.stubGlobal('pandaStage', { fla: {
      chooseAndInspect: vi.fn(async () => ({ ok: true, sessionId, ir: { source: { basename: 'pose.fla', sha256: 'a'.repeat(64) } } })),
      onInspectionStarted: vi.fn(() => () => undefined), cancel: vi.fn(async () => undefined),
      staticSnapshotCatalog: catalog, partPreview, partPreviewCancel: cancel,
    } });
    const lifecycle = new FlaInspectionLifecycle({
      chooseAndInspect: id => window.pandaStage.fla.chooseAndInspect(id),
      onInspectionStarted: cb => window.pandaStage.fla.onInspectionStarted(cb),
      cancel: id => window.pandaStage.fla.cancel(id),
    });
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const target = (mode: string, label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(`button[data-candidate-mode="${mode}"]`)]
        .find(button => button.textContent?.includes(label))!;
    try {
      await act(async () => root.render(createElement(FlaCharacterImportFlow, {
        snapshot: editorProjectStore.getSnapshot(), attempt: { lifecycle, operation: lifecycle.start() },
        onCreateCharacter: vi.fn(), onCreateCharacterFromGraphic: vi.fn(), onQueryCharacterCreateStatus: vi.fn(),
        onCreatedCharacter: () => true, onClose: vi.fn(),
      })));
      await vi.waitFor(() => expect(catalog).toHaveBeenCalledWith(expect.objectContaining({ deferChecks: true })));
      expect(target('graphic', '右手 · 1')).toBeTruthy();
      const standing = target('png', '站立');
      expect(standing.disabled).toBe(false);
      await act(async () => standing.click());
      expect(standing.textContent).toContain('待补取');
      if (scenario !== 'late') {
        if (scenario === 'cancelled at capacity') {
          // Fill the remaining seven slots. A real cancellation preserves all eight.
          for (const label of otherPoses.slice(0, 7)) await act(async () => target('png', label).click());
          expect(standing.textContent).toContain('待补取');
        }
        await act(async () => target('graphic', '右手 · 1').click());
        if (scenario === 'batch') {
          for (const label of ['站立', '备用7']) {
            await act(async () => document.querySelector<HTMLInputElement>(`[aria-label="勾选姿势 ${label}"]`)!.click());
          }
          await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="fla-batch-prepare-checked"]')!.click());
        } else {
          await act(async () => standing.click());
        }
        await act(async () => release!());
        expect(partPreview.mock.calls.filter(([r]) => r.target.renderTargetId === poses[0]!.target.renderTargetId)).toHaveLength(1);
        expect(standing.textContent).toContain('待补取');
        if (scenario === 'batch') expect(target('png', '备用7').textContent).toContain('待补取');
        return;
      }
      await act(async () => target('graphic', '右手 · 2').click());
      expect(target('graphic', '右手 · 2').getAttribute('aria-pressed')).toBe('true');
      await act(async () => standing.click());
      expect(standing.textContent).toContain('待补取');
      expect(partPreview.mock.calls.filter(([request]) => !request.purpose)).toHaveLength(1);
      const unsupported = target('png', '侧身');
      await act(async () => unsupported.click());
      expect(unsupported.textContent).toContain('图形缺少可用轮廓');
      expect(document.body.textContent).not.toContain('fla-shape-internal');
      const blank = target('png', '转身');
      const check = document.querySelector<HTMLInputElement>('[aria-label="勾选姿势 转身"]')!;
      await act(async () => check.click());
      await act(async () => blank.click());
      expect(blank.disabled).toBe(true);
      expect(blank.textContent).toContain('空白状态');
      expect(check.disabled).toBe(false);
      await act(async () => check.click());
      expect(check.checked).toBe(false);

      const sceneButton = target('png', '主场景');
      await act(async () => sceneButton.click());
      await act(async () => target('graphic', '右手 · 1').click());
      const lateId = partPreview.mock.calls.at(-1)![0].requestId;
      expect(release).toBeTypeOf('function');
      await act(async () => standing.click());
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ requestId: lateId }));
      await act(async () => release!());
      expect(standing.getAttribute('aria-pressed')).toBe('true');
      expect(standing.textContent).toContain('待补取');
      expect(blank.textContent).toContain('空白状态');
      await act(async () => sceneButton.click());
      expect(partPreview.mock.calls.filter(([r]) => !r.purpose && r.target.renderTargetId === scene.target.renderTargetId)).toHaveLength(2);
      expect(catalog).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('checks 4 poses, retains previews & compare mode across switches, localizes/refetches one broken part, guards stale responses, and marks completed poses on reopen', async () => {
    const project = buildProject();
    editorProjectStore.open('fla-multi-pose-ui', project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const sourceSha = 'e'.repeat(64);
    const entries = [
      makePoseEntry(1, '站立'),
      makePoseEntry(2, '转身'),
      makePoseEntry(3, '抬手'),
      makePoseEntry(4, '侧身'),
    ];
    const planIds = new Map(entries.map((entry, idx) => [entry.target.renderTargetId, `00000000-0000-4000-8000-00000000010${idx}`]));
    const labelById = new Map(entries.map(entry => [entry.target.renderTargetId, entry.target.userLabel]));

    const deferredByTarget = new Map<string, (resp: FlaPartPreviewResponse) => void>();
    const partPreviewCalls: string[] = [];
    const refetchCalls: Array<{ planId: string; unitId: string }> = [];
    let holdNextForTarget: string | null = null;
    let currentSessionId = randomUUID();
    let startedListener: ((payload: unknown) => void) | undefined;

    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:mock-${randomUUID()}`),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal('pandaStage', {
      fla: {
        chooseAndInspect: vi.fn(async () => ({
          ok: true,
          sessionId: currentSessionId,
          ir: {
            source: { basename: 'actor.fla', sha256: sourceSha, sizeBytes: 100 },
            document: { width: 100, height: 100, fps: 24, frameCount: 1, backgroundColor: '#ffffff' },
            summary: { sceneCount: 1, symbolCount: 4, layerCount: 1, frameCount: 1, elementCount: 4, mediaCount: 0, soundCount: 0, videoCount: 0 },
            media: [],
            compatibility: [],
          },
          diagnostics: [],
        })),
        onInspectionStarted: vi.fn((cb: (payload: unknown) => void) => {
          startedListener = cb;
          return () => {};
        }),
        cancel: vi.fn(async () => ({ cancelled: true })),
        staticSnapshotCatalog: vi.fn(async () => ({
          ok: true,
          entries,
          omittedCandidateCount: 0,
        })),
        staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
        staticSnapshotPreview: vi.fn(async () => ({ ok: false, error: { code: 'RENDER_CANCELLED', message: 'skip' } })),
        partPreviewCancel: vi.fn(async () => ({ accepted: true })),
        partPreview: vi.fn((request: { requestId: string; sessionId: string; generation: number; target: { renderTargetId: string; selectedFrameIndex: number } }) => {
          partPreviewCalls.push(request.target.renderTargetId);
          const label = labelById.get(request.target.renderTargetId)!;
          const resp = makePartPreviewResponse(request, label, planIds.get(request.target.renderTargetId)!, label === '站立' ? 'invalidated' : 'ready');
          if (holdNextForTarget === request.target.renderTargetId) {
            holdNextForTarget = null;
            return new Promise<FlaPartPreviewResponse>((resolve) => {
              deferredByTarget.set(request.target.renderTargetId, resolve);
            });
          }
          return Promise.resolve(resp);
        }),
        partInvalidate: vi.fn(async (req: { planId: string; unitId: string }) => ({
          ok: true,
          planId: req.planId,
          unitId: req.unitId,
        })),
        partRefetch: vi.fn(async (req: { requestId: string; sessionId: string; planId: string; unitId: string; generation: number }): Promise<FlaPartRefetchResponse> => {
          refetchCalls.push({ planId: req.planId, unitId: req.unitId });
          return {
            ok: true,
            requestId: req.requestId,
            sessionId: req.sessionId,
            planId: req.planId,
            unitId: req.unitId,
            generation: req.generation,
            partPreview: {
              unitId: req.unitId,
              occurrenceId: `occ-${'b'.repeat(24)}`,
              sourceKind: 'graphic-symbol-occurrence',
              sourceSymbolId: '站立/右手',
              sourceAddress: 'sym:站立:hand',
              adapterIdentity: null,
              sourceDefinitionFrameCount: 1,
              layerName: '右手',
              drawOrder: 1,
              occurrencePath: ['站立', '站立/手臂', '站立/右手'],
              pivot: { x: 48, y: 60 },
              clipping: { masked: true, maskCount: 1 },
              partStatus: 'ready',
              image: pngPayload('5'),
            },
            reassembledPreview: pngPayload('6'),
            rasterCount: 2,
            refetchedUnitIds: [req.unitId],
          };
        }),
      },
    });
    void startedListener;

    const makeAttempt = () => {
      const lifecycle = new FlaInspectionLifecycle({
        chooseAndInspect: (reqId) => window.pandaStage.fla.chooseAndInspect(reqId),
        onInspectionStarted: (cb) => window.pandaStage.fla.onInspectionStarted(cb),
        cancel: (sid) => window.pandaStage.fla.cancel(sid),
      });
      return { lifecycle, operation: lifecycle.start() };
    };

    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const createdCharacters: string[] = [];
    const renderFlow = (attempt: ReturnType<typeof makeAttempt>) => act(async () => {
      root.render(createElement(FlaCharacterImportFlow, {
        snapshot,
        attempt,
        onCreateCharacter: async (_preview, name) => {
          const characterId = randomUUID();
          createdCharacters.push(name);
          return { characterId } as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onCreateCharacter']>>;
        },
        onQueryCharacterCreateStatus: async () => ({ ok: false, status: 'NOT_FOUND' }) as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onQueryCharacterCreateStatus']>>,
        onCreatedCharacter: () => true,
        onClose: () => {},
      }));
    });

    try {
      await renderFlow(makeAttempt());
      await vi.waitFor(() => {
        expect(document.body.querySelectorAll('[data-testid="fla-character-import-target"]')).toHaveLength(4);
      });

      // Check all 4 poses without losing selections when switching preview.
      for (const entry of entries) {
        const checkbox = document.body.querySelector<HTMLInputElement>(`[data-testid="fla-pose-check-${entry.target.renderTargetId}:0"]`)!;
        expect(checkbox).not.toBeNull();
        await act(async () => checkbox.click());
      }
      for (const entry of entries) {
        expect(document.body.querySelector<HTMLInputElement>(`[data-testid="fla-pose-check-${entry.target.renderTargetId}:0"]`)!.checked).toBe(true);
      }

      // Click 站立 -> toggle compareMode to 并排对照 -> click 转身 -> verify checks preserved.
      const btnFor = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="fla-character-import-target"]')]
        .find(b => b.textContent?.includes(label))!;
      await act(async () => btnFor('站立').click());
      await vi.waitFor(() => expect(document.body.querySelector('[data-testid="fla-character-import-parts-toggle"]')).not.toBeNull());
      const splitBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '并排对照')!;
      await act(async () => splitBtn.click());
      expect(document.body.querySelector('[data-testid="fla-character-import-source"]')).not.toBeNull();
      expect(document.body.querySelector('[data-testid="fla-character-import-reassembled"]')).not.toBeNull();

      // Switch to 转身 (slow stale response test on 抬手 next!).
      await act(async () => btnFor('转身').click());
      await vi.waitFor(() => expect(partPreviewCalls).toHaveLength(2));

      expect(document.body.querySelector('[data-testid="fla-character-import-status"]')).toBeNull();
      // Back to 站立: must REUSE cached preview (NO third partPreview call!) AND retain 并排对照 mode!
      await act(async () => btnFor('站立').click());
      await vi.waitFor(() => expect(document.body.querySelector('[data-testid="fla-character-import-source"]')).not.toBeNull());
      expect(partPreviewCalls).toHaveLength(2);
      expect(document.body.querySelector('[data-testid="fla-character-import-reassembled"]')).not.toBeNull();

      // Expand parts panel, verify nested symbol / pivot / drawOrder / clipping, and refetch ONLY the broken hand part!
      const toggle = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-parts-toggle"]')!;
      await act(async () => toggle.click());
      const panel = document.body.querySelector('[data-testid="fla-character-import-parts-panel"]')!;
      expect(panel.textContent).toContain('站立/手臂 / 站立/右手');
      expect(panel.textContent).toContain('支点 48, 60');
      expect(panel.textContent).toContain('序 1');
      expect(panel.textContent).toContain('裁切(1)');
      expect(panel.textContent).toContain('待补取');

      const refetchBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-part-refetch-button"]')!;
      const urls = vi.mocked(URL.createObjectURL);
      const beforeRepair = urls.mock.calls.length;
      await act(async () => refetchBtn.click());
      expect(urls.mock.calls.length - beforeRepair).toBe(2); // repaired part + composite
      await vi.waitFor(() => expect(refetchCalls).toHaveLength(1));
      expect(refetchCalls[0]).toEqual({
        planId: planIds.get(entries[0]!.target.renderTargetId)!,
        unitId: `part-unit-${'站'.charCodeAt(0)}-bbbbbbb2`,
      });
      await vi.waitFor(() => {
        const livePanel = document.body.querySelector('[data-testid="fla-character-import-parts-panel"]');
        expect(livePanel).not.toBeNull();
        expect(livePanel!.textContent).not.toContain('待补取');
      });

      // C3 #2120: explicitly invalidate one part via IPC button and confirm UI shows 待补取.
      const invalidateBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-part-invalidate-button"]')!;
      expect(invalidateBtn.textContent?.trim()).toBe('标为失效');
      await act(async () => invalidateBtn.click());
      await vi.waitFor(() => {
        expect(window.pandaStage.fla.partInvalidate).toHaveBeenCalledTimes(1);
        expect(document.body.querySelector('[data-testid="fla-character-import-parts-panel"]')!.textContent).toContain('待补取');
      });
      expect(document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!.disabled).toBe(true);
      // A late repair belongs to its old plan, never to the pose currently displayed.
      const refetch = vi.mocked(window.pandaStage.fla.partRefetch);
      const repair = refetch.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      refetch.mockImplementationOnce(async req => { await gate; return repair(req); });
      await act(async () => refetchBtn.click());
      await act(async () => btnFor('转身').click());
      await act(async () => release());
      expect(btnFor('转身').getAttribute('aria-pressed')).toBe('true');
      await act(async () => btnFor('站立').click());
      expect(btnFor('站立').textContent).not.toContain('待补取');

      // Stale response guard: start 抬手 (deferred), switch to 侧身 (resolves immediately), then resolve stale 抬手.
      holdNextForTarget = entries[2]!.target.renderTargetId;
      const previous = document.querySelector<HTMLImageElement>('[data-testid="fla-character-import-reassembled"]')!.src;
      await act(async () => btnFor('抬手').click());
      expect(document.querySelector<HTMLImageElement>('img[alt="上一个姿势（正在加载新姿势）"]')?.src).toBe(previous);
      expect(document.body.querySelector('[data-testid="fla-character-import-parts-panel"]')).toBeNull();
      await act(async () => btnFor('侧身').click());
      await vi.waitFor(() => {
        expect(btnFor('侧身').getAttribute('aria-pressed')).toBe('true');
        expect(document.body.querySelector('[data-testid="fla-character-import-parts-toggle"]')).not.toBeNull();
      });
      await act(async () => {
        deferredByTarget.get(entries[2]!.target.renderTargetId)?.(
          makePartPreviewResponse({
            requestId: randomUUID(), sessionId: currentSessionId, generation: 99,
            target: { renderTargetId: entries[2]!.target.renderTargetId, selectedFrameIndex: 0 },
          }, '抬手', planIds.get(entries[2]!.target.renderTargetId)!),
        );
      });
      // Active selection AND parts panel must still be 侧身 (stale 抬手 response ignored!).
      expect(btnFor('侧身').getAttribute('aria-pressed')).toBe('true');
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-parts-toggle"]')!.click());
      expect(document.body.querySelector('[data-testid="fla-character-import-parts-panel"]')!.textContent).toContain('侧身');
      expect(document.body.querySelector('[data-testid="fla-character-import-parts-panel"]')!.textContent).not.toContain('抬手');

      // Reopen same FLA with a new sessionId and confirm checks/session handle cleanly.
      await act(async () => root.unmount());
      const host2 = document.body.appendChild(document.createElement('div'));
      const root2 = createRoot(host2);
      currentSessionId = randomUUID();
      try {
        await act(async () => {
          root2.render(createElement(FlaCharacterImportFlow, {
            snapshot,
            attempt: makeAttempt(),
            onCreateCharacter: async (_preview, name) => {
              createdCharacters.push(name);
              return { characterId: randomUUID() } as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onCreateCharacter']>>;
            },
            onQueryCharacterCreateStatus: async () => ({ ok: false, status: 'NOT_FOUND' }) as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onQueryCharacterCreateStatus']>>,
            onCreatedCharacter: () => true,
            onClose: () => {},
          }));
        });
        await vi.waitFor(() => {
          expect(document.body.querySelectorAll('[data-testid="fla-character-import-target"]')).toHaveLength(4);
        });
      } finally {
        await act(async () => root2.unmount());
        host2.remove();
      }
    } finally {
      host.remove();
    }
  });

  it('distinguishes PNG snapshot reuse from created characters (F5) and evicts cached A when 9th plan exceeds 8 plans (F3)', async () => {
    const sourceSha = 'f'.repeat(64);
    const entries = Array.from({ length: 9 }, (_, i) => makePoseEntry(i + 1, `姿势${i + 1}`));
    const base = buildProject();
    const firstAsset = base.assets.find(a => a.kind === 'image')!;
    const projectWithSnapshot = {
      ...base,
      assets: [
        ...base.assets,
        {
          ...firstAsset,
          id: randomUUID(),
          name: '静态快照',
          relativePath: 'assets/snap.png',
          flaSnapshot: {
            sourceBasename: 'actor.fla',
            sourceSha256: sourceSha,
            targetName: entries[0]!.target.userLabel,
            renderTargetId: entries[0]!.target.renderTargetId,
            selectedFrameIndex: 0,
            previewSha256: '1'.repeat(64),
          },
        },
      ],
    };
    editorProjectStore.open('fla-f3-f5-ui', projectWithSnapshot);
    const snapshot = editorProjectStore.getSnapshot()!;
    const partCalls: string[] = [];
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:mock-${randomUUID()}`),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
    vi.stubGlobal('pandaStage', {
      fla: {
        chooseAndInspect: vi.fn(async () => ({
          ok: true,
          sessionId: randomUUID(),
          ir: {
            source: { basename: 'actor.fla', sha256: sourceSha, sizeBytes: 100 },
            document: { width: 100, height: 100, fps: 24, frameCount: 1, backgroundColor: '#ffffff' },
            summary: { sceneCount: 1, symbolCount: 9, layerCount: 1, frameCount: 1, elementCount: 9, mediaCount: 0, soundCount: 0, videoCount: 0 },
            media: [],
            compatibility: [],
          },
          diagnostics: [],
        })),
        onInspectionStarted: vi.fn(() => () => {}),
        cancel: vi.fn(async () => ({ cancelled: true })),
        staticSnapshotCatalog: vi.fn(async () => ({ ok: true, entries, omittedCandidateCount: 0 })),
        staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
        staticSnapshotPreview: vi.fn(async () => ({ ok: false, error: { code: 'RENDER_CANCELLED', message: 'skip' } })),
        partPreviewCancel: vi.fn(async () => ({ accepted: true })),
        partPreview: vi.fn(async (req: { requestId: string; sessionId: string; generation: number; target: { renderTargetId: string; selectedFrameIndex: number } }) => {
          partCalls.push(req.target.renderTargetId);
          return makePartPreviewResponse(req, entries.find(e => e.target.renderTargetId === req.target.renderTargetId)!.target.userLabel, randomUUID());
        }),
      },
    });
    const makeAttempt = () => {
      const lifecycle = new FlaInspectionLifecycle({
        chooseAndInspect: (reqId) => window.pandaStage.fla.chooseAndInspect(reqId),
        onInspectionStarted: (cb) => window.pandaStage.fla.onInspectionStarted(cb),
        cancel: (sid) => window.pandaStage.fla.cancel(sid),
      });
      return { lifecycle, operation: lifecycle.start() };
    };
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(FlaCharacterImportFlow, {
          snapshot,
          attempt: makeAttempt(),
          onCreateCharacter: async () => ({ characterId: randomUUID() }) as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onCreateCharacter']>>,
          onQueryCharacterCreateStatus: async () => ({ ok: false, status: 'NOT_FOUND' }) as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onQueryCharacterCreateStatus']>>,
          onCreatedCharacter: () => true,
          onClose: () => {},
        }));
      });
      await vi.waitFor(() => expect(document.body.querySelectorAll('[data-testid="fla-character-import-target"]')).toHaveLength(9));
      const btns = [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="fla-character-import-target"]')];
      // F5: PNG-only snapshot must show '已存快照', never '已导入'.
      expect(btns[0]!.textContent).toContain('已存快照');
      expect(btns[0]!.textContent).not.toContain('已导入');

      // F3: prepare 1..8, then 9 (evicts 1!), returning to 1 must call partPreview again (total 10 calls).
      for (const btn of btns) {
        await act(async () => btn.click());
        await vi.waitFor(() => expect(btn.getAttribute('aria-pressed')).toBe('true'));
      }
      expect(partCalls).toHaveLength(9);
      await act(async () => btns[0]!.click());
      await vi.waitFor(() => expect(partCalls).toHaveLength(10));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each(['normal', 'same-name', 'pending', 'invalid'])('batch import: %s', async (scenario) => {
    const sourceSha = 'e'.repeat(64);
    const entries = [makePoseEntry(1, '站立'), makePoseEntry(2, scenario === 'same-name' ? '站立' : '转身')];
    if (scenario === 'invalid') entries.push(makePoseEntry(3, '举手'), makePoseEntry(4, '蹲下'));
    const expected = entries.filter((_, i) => scenario !== 'invalid' || i !== 1).map(e => e.target.userLabel);
    if (scenario === 'same-name') expected[1] = '站立 (2)';
    const base = buildProject();
    let repairedPart: unknown;
    const query = vi.fn<() => Promise<unknown>>();
    const baseAsset = base.assets.find(a => a.kind === 'image')!;
    editorProjectStore.open('batch-import-2120', base);
    shotStore.select(base.shots[0]!.id);
    const sessionId = randomUUID();
    const createdNames: string[] = [];
    let lastCreateError = '';
    let startedListener: ((payload: unknown) => void) | undefined;
    const storage = new Map<string, string>();
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:mock-${randomUUID()}`),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((k: string) => storage.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => { storage.set(k, v); }),
      removeItem: vi.fn((k: string) => { storage.delete(k); }),
    });

    vi.stubGlobal('pandaStage', {
      fla: {
        chooseAndInspect: vi.fn(async (reqId: string) => {
          startedListener?.({ requestId: reqId, sessionId });
          return {
            ok: true,
            sessionId,
            ...(scenario === 'pending' && { trace: { originalSourceSha256: sourceSha } }),
            ir: {
              source: { basename: 'batch-actor.fla', sha256: scenario === 'pending' ? 'a'.repeat(64) : sourceSha, sizeBytes: 1024 },
              document: { width: 100, height: 100, fps: 24, frameCount: 1, backgroundColor: '#ffffff' },
              summary: { sceneCount: 1, symbolCount: 2, layerCount: 1, frameCount: 1, elementCount: 2, mediaCount: 0, soundCount: 0, videoCount: 0 },
              media: [],
              compatibility: [],
            },
            diagnostics: [],
          };
        }),
        onInspectionStarted: vi.fn((cb: (payload: unknown) => void) => {
          startedListener = cb;
          return () => {};
        }),
        cancel: vi.fn(async () => ({ cancelled: true })),
        staticSnapshotCatalog: vi.fn(async () => ({ ok: true, entries, omittedCandidateCount: 0 })),
        staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
        staticSnapshotPreview: vi.fn(async () => ({ ok: false, error: { code: 'RENDER_CANCELLED', message: 'skip' } })),
        partPreviewCancel: vi.fn(async () => ({ accepted: true })),
        partPreview: vi.fn(async (req: { requestId: string; sessionId: string; generation: number; target: { renderTargetId: string; selectedFrameIndex: number } }) => {
          const idx = entries.findIndex(e => e.target.renderTargetId === req.target.renderTargetId);
          const baseResp = makePartPreviewResponse(req, entries[idx]!.target.userLabel, randomUUID(), scenario === 'invalid' && idx === 1 ? 'invalidated' : 'ready');
          if (!baseResp.ok || baseResp.status !== 'PREVIEW_READY' || baseResp.capability !== 'EDITABLE_PARTS_READY') return baseResp;
          const tag = 'ace1'.charAt(idx);
          const tag2 = 'bdf2'.charAt(idx);
          if (idx === 1) repairedPart = { ...baseResp.partPreviews[1], occurrenceId: 'occ-' + tag2.repeat(24), partStatus: 'ready' };
          return {
            ...baseResp,
            partPreviews: [
              { ...baseResp.partPreviews[0]!, occurrenceId: `occ-${tag.repeat(24)}` },
              { ...baseResp.partPreviews[1]!, occurrenceId: `occ-${tag2.repeat(24)}` },
            ],
          };
        }),
        partInvalidate: vi.fn(async () => ({ ok: true })),
        partRefetch: vi.fn(async (req) => ({ ...req, ok: true, partPreview: repairedPart })),
      },
    });
    const lifecycle = new FlaInspectionLifecycle({
      chooseAndInspect: (reqId) => window.pandaStage.fla.chooseAndInspect(reqId),
      onInspectionStarted: (cb) => window.pandaStage.fla.onInspectionStarted(cb),
      cancel: (sid) => window.pandaStage.fla.cancel(sid),
    });
    let attempt = { lifecycle, operation: lifecycle.start() };
    const host = document.body.appendChild(document.createElement('div'));
    let root = createRoot(host);
    const renderWithLiveSnap = async () => {
      await act(async () => {
        root.render(createElement(FlaCharacterImportFlow, {
          snapshot: editorProjectStore.getSnapshot()!,
          attempt,
          onCreateCharacter: async (preview, name, operationId) => {
            try {
              createdNames.push(name);
              const snap = editorProjectStore.getSnapshot()!;
              const live = snap.project;
              const nextProject = new CharacterService().createAdaptiveParts(live, {
                name,
                sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                parts: preview.partPreviews.map((p, idx) => ({
                  partId: randomUUID(),
                  assetId: baseAsset.id,
                  source: {
                    kind: 'source-instance' as const,
                    sourceId: `fla:${sourceSha}:${p.occurrenceId}`,
                    sourcePoseFrame: preview.target.selectedFrameIndex,
                    effectiveFrame: preview.target.selectedFrameIndex,
                  },
                  drawOrder: idx,
                  visible: true,
                  imageMapping: {
                    sourceWidth: baseAsset.width,
                    sourceHeight: baseAsset.height,
                    crop: { x: 0, y: 0, width: baseAsset.width, height: baseAsset.height },
                    exportScale: 1,
                  },
                  restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                })),
              });
              const newId = nextProject.characters.at(-1)!.id;
              const delayed = scenario === 'pending' && createdNames.length === 1;
              const receipt = {
                characterId: newId, operationId, projectRoot: snap.projectRoot, projectId: live.id,
                openInstanceId: editorProjectStore.getProjectInstanceId(), baseRevision: snap.revision,
                savedRevision: snap.revision + 1, identity: { planId: preview.planId, poseIdentity: preview.poseIdentity },
              };
              const accept = () => {
                editorProjectStore.updateProject(nextProject, '创建 ' + name);
                return { ...receipt, project: editorProjectStore.getSnapshot()!.project };
              };
              if (delayed) query.mockImplementationOnce(async () => ({ ok: true, status: 'COMMITTED', result: accept() }));
              return (delayed ? receipt : accept()) as unknown as Awaited<ReturnType<Parameters<typeof FlaCharacterImportFlow>[0]['onCreateCharacter']>>;
            } catch (err) {
              lastCreateError = err instanceof Error ? err.message : String(err);
              throw err;
            }
          },
          onQueryCharacterCreateStatus: query as unknown as Parameters<typeof FlaCharacterImportFlow>[0]['onQueryCharacterCreateStatus'],
          onCreatedCharacter: () => true,
          onClose: () => {},
        }));
      });
    };
    const selectAll = async () => {
      await renderWithLiveSnap();
      await vi.waitFor(() => expect(document.body.querySelectorAll('[data-testid="fla-character-import-target"]')).toHaveLength(entries.length));
      for (const entry of entries) {
        const cb = document.body.querySelector<HTMLInputElement>(`[data-testid="fla-pose-check-${entry.target.renderTargetId}:0"]`)!;
        await act(async () => cb.click());
      }
    };
    const reopen = async (project: typeof base) => {
      await act(async () => root.unmount());
      editorProjectStore.open('batch-import-2120', project);
      root = createRoot(host);
      attempt = { lifecycle, operation: lifecycle.start() };
      await selectAll();
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-batch-import-checked"]')!.click());
    };
    try {
      await selectAll();
      const batchImportBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-batch-import-checked"]')!;
      await act(async () => batchImportBtn.click());
      if (scenario === 'pending') {
        expect(createdNames).toEqual(['站立']);
        expect(storage.size).toBeGreaterThan(0);
        const button = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!;
        expect(button.textContent).toContain('查询保存结果');
        await act(async () => button.click());
        expect(query).toHaveBeenCalledOnce();
        expect(createdNames).toEqual(['站立']);
        expect(storage.has('panda-stage:fla-character-create:pending:v1')).toBe(false);
        await reopen(editorProjectStore.getSnapshot()!.project);
        expect(createdNames).toEqual(['站立', '转身']);
        return;
      }
      await vi.waitFor(() => expect(createdNames, lastCreateError || (document.body.querySelector('[role="status"]')?.textContent ?? '')).toEqual(expected));
      expect(document.body.textContent).toContain('新建 ' + expected.length + ' 套');

      if (scenario === 'invalid') expect(document.body.textContent).toContain('待补取 1 套');
      // Repeat imports must skip all persisted targets.
      await renderWithLiveSnap();
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-batch-import-checked"]')!.click());
      await vi.waitFor(() => expect(document.body.textContent).toContain('跳过 ' + expected.length + ' 套已创建角色'));
      expect(createdNames).toEqual(expected);
      const saved = editorProjectStore.getSnapshot()!.project;
      if (scenario === 'normal') {
        const row = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-target"]')!;
        await act(async () => row.click());
        expect(document.body.querySelector('[data-testid="fla-character-import-create"]')!.textContent).toBe('装到新出场');
        const before = editorProjectStore.history.getSnapshot().undoCount;
        const place = document.body.querySelector<HTMLButtonElement>('[data-testid="fla-place-pose"]')!;
        expect(place.textContent).toBe('装到新出场');
        await act(async () => place.click());
        const placed = editorProjectStore.getSnapshot()!.project;
        expect(placed.characters).toEqual(saved.characters);
        expect(placed.shots[0]!.layers).toHaveLength(saved.shots[0]!.layers.length + 1);
        expect(placed.shots[0]!.layers.some(layer => layer.source?.kind === 'character' && layer.source.characterId === saved.characters.at(-2)!.id)).toBe(true);
        expect(editorProjectStore.history.getSnapshot().undoCount).toBe(before + 1);
        await act(async () => { editorProjectStore.undo(); });
        expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(saved.shots);
      }
      if (scenario === 'same-name') {
        const previews = vi.mocked(window.pandaStage.fla.partPreview).mock.calls.length;
        const renamed = saved.characters.map((c, i) => ({ ...c, name: '改名' + i }));
        await reopen({ ...saved, characters: renamed });
        expect(createdNames).toEqual(expected);
        expect(document.body.textContent).toContain('跳过 2 套');
        expect(window.pandaStage.fla.partPreview).toHaveBeenCalledTimes(previews);
        await reopen(new CharacterService().deleteCharacter({ ...saved, characters: renamed }, renamed.at(-1)!.id));
        expect(createdNames).toEqual([...expected, '站立']);
      } else if (scenario === 'invalid') {
        const row = document.body.querySelectorAll<HTMLButtonElement>('.fla-character-import-target-row [data-testid="fla-character-import-target"]')[1]!;
        expect(row.textContent).toContain('待补取');
        await act(async () => row.click());
        await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-parts-toggle"]')?.click());
        await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-part-refetch-button"]')!.click());
        expect(window.pandaStage.fla.partRefetch).toHaveBeenCalledOnce();
        await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="fla-batch-import-checked"]')!.click());
        expect(createdNames).toEqual([...expected, '转身']);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
