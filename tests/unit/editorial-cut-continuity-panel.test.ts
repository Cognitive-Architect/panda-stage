// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { CameraView, EvaluatedShot } from '../../src/domain';
import { ProjectSchema } from '../../src/domain/models/project';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { EditorialSequencePanel } from '../../src/renderer/features/shots/EditorialSequencePanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const renderedStages: { shotId: string; timeMs: number; camera?: CameraView; layers: readonly { id: string; x: number }[] }[] = [];

vi.mock('../../src/renderer/stage/CanvasStage', () => ({
  CanvasStage: function CanvasStageStub(props: { evaluatedShot: EvaluatedShot; camera?: CameraView }) {
    renderedStages.push({
      shotId: props.evaluatedShot.shotId,
      timeMs: props.evaluatedShot.timeMs,
      camera: props.camera,
      layers: props.evaluatedShot.layers.map(l => ({ id: l.id, x: l.x })),
    });
    return createElement('div', {
      'data-testid': 'cut-continuity-canvas-stub',
      'data-shot-id': props.evaluatedShot.shotId,
      'data-time-ms': String(props.evaluatedShot.timeMs),
    });
  },
}));

function buildGuiFixture() {
  const base = buildProject();
  const doorAssetId = randomUUID();
  const extraAssetId = randomUUID();
  const shot17Id = randomUUID();
  const seqId = randomUUID();
  const occ16 = randomUUID();
  const occ17 = randomUUID();
  const shot16DoorId = randomUUID();
  const shot17DoorId = randomUUID();
  const shot16ExtraId = randomUUID();

  const assets = [
    ...base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })),
    { id: doorAssetId, kind: 'image' as const, name: '新门', relativePath: 'assets/door.png', mimeType: 'image/png' as const, width: 560, height: 860, sha256: 'd'.repeat(64), usage: 'prop' as const, keywords: [] },
    { id: extraAssetId, kind: 'image' as const, name: '砰', relativePath: 'assets/bang.png', mimeType: 'image/png' as const, width: 200, height: 200, sha256: 'f'.repeat(64), usage: 'prop' as const, keywords: [] },
  ];

  const shot16 = {
    ...base.shots[0]!,
    name: '16 我刚提的新门',
    durationMs: 1000,
    camera: {
      mode: 'manual' as const,
      keys: [
        { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
        { timeMs: 958, centerX: 756, centerY: 668, zoom: 1.4, rotationDeg: 0, interpolationToNext: 'linear' as const },
      ],
    },
    layers: [
      base.shots[0]!.layers[0]!,
      { ...base.shots[0]!.layers[1]!, id: shot16DoorId, name: '新门', source: { kind: 'asset' as const, assetId: doorAssetId }, x: 1440, y: 510, zIndex: 1 },
      { ...base.shots[0]!.layers[1]!, id: shot16ExtraId, name: '砰', source: { kind: 'asset' as const, assetId: extraAssetId }, x: 1144, y: 451, zIndex: 2 },
    ],
  };
  const shot17 = {
    ...base.shots[0]!,
    id: shot17Id,
    name: '17 藏了什么',
    durationMs: 1000,
    camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 1240, centerY: 743, zoom: 1.71, rotationDeg: 0, interpolationToNext: 'linear' as const }] },
    layers: [
      { ...base.shots[0]!.layers[0]!, id: randomUUID() },
      { ...base.shots[0]!.layers[1]!, id: shot17DoorId, name: '新门', source: { kind: 'asset' as const, assetId: doorAssetId }, x: 1380, y: 916, scaleX: 0.81, scaleY: 0.81, zIndex: 1 },
    ],
  };
  shot17.backgroundLayerId = shot17.layers[0]!.id;

  const project = ProjectSchema.parse({
    ...base,
    assets,
    shots: [shot16, shot17],
    activeEditorialSequenceId: seqId,
    editorialSequences: [{
      id: seqId,
      name: '第16至17镜',
      occurrences: [
        { id: occ16, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
        { id: occ17, shotId: shot17Id, sourceInMs: 0, sourceOutMs: 1000 },
      ],
    }],
  });
  return { project, seqId, occ16, occ17, shot16Id: IDS.shot, shot17Id, shot16DoorId, shot16ExtraId, doorAssetId };
}

it('renders side-by-side formal frames, jumps read-only, approves intentional jump, preserves on unrelated edit, expires on related edit, and revokes (#2250)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  renderedStages.length = 0;
  const f = buildGuiFixture();
  editorProjectStore.open('cut-continuity-gui.pandastage', f.project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const previewCalls: { shotId: string; startTimeMs?: number }[] = [];
  const renderPanel = async () => {
    const snap = editorProjectStore.getSnapshot()!;
    await act(async () => {
      root.render(createElement(
        GenesisScriptContext.Provider,
        {
          value: {
            plan: () => Promise.reject(new Error('unused')),
            commit: () => Promise.reject(new Error('unused')),
            preview: (_proj, shotId, _range, geometry) => {
              previewCalls.push({ shotId, startTimeMs: geometry?.startTimeMs });
              return true;
            },
          },
        },
        createElement(EditorialSequencePanel, { snapshot: snap, disabled: false }),
      ));
    });
  };

  try {
    await renderPanel();
    const summaries = [...host.querySelectorAll('summary')];
    const continuitySummary = summaries.find(el => el.textContent?.includes('跨切连续性核对'));
    expect(continuitySummary).toBeTruthy();

    // Open the continuity details panel
    const details = continuitySummary!.parentElement as HTMLDetailsElement;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

    // Both left (Shot 16 @ 958ms, zoom 1.4) and right (Shot 17 @ 0ms, zoom 1.71) formal frames render side-by-side
    const canvases = [...host.querySelectorAll('[data-testid="cut-continuity-canvas-stub"]')];
    expect(canvases.length).toBe(2);
    expect(canvases[0]!.getAttribute('data-shot-id')).toBe(f.shot16Id);
    expect(canvases[0]!.getAttribute('data-time-ms')).toBe('958');
    expect(canvases[1]!.getAttribute('data-shot-id')).toBe(f.shot17Id);
    expect(canvases[1]!.getAttribute('data-time-ms')).toBe('0');
    expect(renderedStages.some(s => s.shotId === f.shot16Id && s.camera?.zoom === 1.4)).toBe(true);
    expect(renderedStages.some(s => s.shotId === f.shot17Id && s.camera?.zoom === 1.71)).toBe(true);

    // Preview left cut opens formal ProductPreviewOverlay at exact output clock (958ms for Shot 16 F23)
    const previewLeftBtn = [...details.querySelectorAll('button')].find(b => b.textContent === '预览切前')!;
    expect(previewLeftBtn).toBeTruthy();
    await act(async () => { previewLeftBtn.click(); });
    expect(previewCalls).toEqual([{ shotId: f.shot16Id, startTimeMs: 958 }]);

    // Unmatched layer 砰 is explicitly marked 未知 and has NO approve button
    const doorRow = details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`) as HTMLElement;
    const unknownRow = [...details.querySelectorAll('[data-subject-key]')].find(el => el.textContent?.includes('砰')) as HTMLElement;
    expect(doorRow).toBeTruthy();
    expect(unknownRow).toBeTruthy();
    expect(unknownRow.textContent).toContain('未知');
    expect([...unknownRow.querySelectorAll('button')].some(b => b.textContent?.includes('认可'))).toBe(false);

    // Jump to left door is strictly read-only
    const revBeforeJump = editorProjectStore.getSnapshot()!.revision;
    const jumpLeftBtn = [...doorRow.querySelectorAll('button')].find(b => b.textContent === '定位切前')!;
    await act(async () => { jumpLeftBtn.click(); });
    expect(shotStore.getCurrentShotId()).toBe(f.shot16Id);
    expect(selectionStore.getSelectedLayerId()).toBe(f.shot16DoorId);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(958);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeJump);

    // Approve intentional jump on 新门 via inline input + button
    const reasonInput = doorRow.querySelector('input[type="text"]') as HTMLInputElement;
    const approveBtn = [...doorRow.querySelectorAll('button')].find(b => b.textContent === '认可此次跳切')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(reasonInput, '门板倒地后构图有意重摆');
      reasonInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { approveBtn.click(); });
    await renderPanel();

    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(f.project.shots);
    const doorRowAfter = details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`) as HTMLElement;
    expect(doorRowAfter.textContent).toContain('已认可跳切');
    expect(doorRowAfter.textContent).toContain('门板倒地后构图有意重摆');

    // Unrelated edit on 砰 keeps door approval valid
    editorProjectStore.editProject(model => ProjectSchema.parse({
      ...model,
      shots: model.shots.map(shot => shot.id !== f.shot16Id ? shot : {
        ...shot,
        layers: shot.layers.map(layer => layer.id !== f.shot16ExtraId ? layer : { ...layer, x: layer.x + 40 }),
      }),
    }), '调整无关图层');
    await renderPanel();
    expect(details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`)!.textContent).toContain('已认可跳切');

    // Related edit on 新门 expires door approval to 认可已过期
    editorProjectStore.editProject(model => ProjectSchema.parse({
      ...model,
      shots: model.shots.map(shot => shot.id !== f.shot16Id ? shot : {
        ...shot,
        layers: shot.layers.map(layer => layer.id !== f.shot16DoorId ? layer : { ...layer, x: layer.x + 30 }),
      }),
    }), '调整门板位置');
    await renderPanel();
    const doorRowStale = details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`) as HTMLElement;
    expect(doorRowStale.textContent).toContain('认可已过期');

    // Revoke clears stale approval
    const revokeBtn = [...doorRowStale.querySelectorAll('button')].find(b => b.textContent === '撤回认可')!;
    await act(async () => { revokeBtn.click(); });
    await renderPanel();
    const doorRowRevoked = details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`) as HTMLElement;
    expect(doorRowRevoked.textContent).toContain('存在差异');
    expect(doorRowRevoked.textContent).not.toContain('认可已过期');
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    editorProjectStore.clear();
  }
});

it('renders pinned non-active take overrides on CutFrameCanvas and isolates draft reasons across different cuts (#2250)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  renderedStages.length = 0;
  const f = buildGuiFixture();
  const forked = editShotTake(f.project, f.shot16Id, { kind: 'fork', name: '现用演法' });
  const pinnedTakeId = forked.shotTakes![0]!.takes[0]!.id;
  const movedActive = preserveShotTakes(
    forked,
    ProjectSchema.parse({
      ...forked,
      shots: forked.shots.map(shot => shot.id !== f.shot16Id ? shot : {
        ...shot,
        layers: shot.layers.map(layer => layer.id !== f.shot16DoorId ? layer : { ...layer, x: 1200 }),
      }),
    }),
  );
  const occ18 = randomUUID();
  const withPinnedTakeAndThirdCut = ProjectSchema.parse({
    ...movedActive,
    editorialSequences: movedActive.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: [
        { ...seq.occurrences[0]!, takeId: pinnedTakeId },
        seq.occurrences[1]!,
        { id: occ18, shotId: f.shot16Id, sourceInMs: 0, sourceOutMs: 1000 },
      ],
    })),
  });

  editorProjectStore.open('cut-continuity-pinned.pandastage', withPinnedTakeAndThirdCut);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(EditorialSequencePanel, { snapshot: editorProjectStore.getSnapshot()!, disabled: false }));
    });
    const details = [...host.querySelectorAll('summary')].find(el => el.textContent?.includes('跨切连续性核对'))!.parentElement as HTMLDetailsElement;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

    // Cut 1->2 left frame must render pinnedTake's door x=1440 (NOT activeTake's x=1200)!
    const leftStage = renderedStages.find(s => s.shotId === f.shot16Id && s.timeMs === 958)!;
    expect(leftStage.layers.find(l => l.id === f.shot16DoorId)?.x).toBe(1440);
    expect(details.textContent).toContain('非当前演法');

    // A matching ID in another take must not silently become the editing target.
    shotStore.select(f.shot17Id);
    selectionStore.clear();
    const doorRow = details.querySelector(`[data-subject-key="asset:${f.doorAssetId}"]`)!;
    const jump = [...doorRow.querySelectorAll('button')].find(b => b.textContent === '定位切前')!;
    await act(async () => { jump.click(); });
    expect.soft(shotStore.getCurrentShotId()).toBe(f.shot17Id);
    expect.soft(selectionStore.getSelectedLayerId()).not.toBe(f.shot16DoorId);
    expect.soft(details.textContent).toContain('请先切换');

    // Typing draft reason for camera on Cut 1->2 does NOT leak when switching to Cut 2->3.
    const camRow1 = details.querySelector('[data-subject-key="camera"]') as HTMLElement;
    const input1 = camRow1.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input1.getAttribute('aria-label')).toContain('机位');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input1, '仅属于第一处切点的理由');
      input1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input1.value).toBe('仅属于第一处切点的理由');

    // A different take changes the comparison even when both occurrence IDs survive.
    await act(async () => {
      editorProjectStore.editProject(project => ({
        ...project,
        editorialSequences: project.editorialSequences!.map(seq => ({
          ...seq, occurrences: seq.occurrences.map(occ => occ.id === f.occ16 ? { ...occ, takeId: undefined } : occ),
        })),
      }), '改用当前演法');
      root.render(createElement(EditorialSequencePanel, { snapshot: editorProjectStore.getSnapshot()!, disabled: false }));
    });
    expect((details.querySelector('[data-subject-key="camera"] input') as HTMLInputElement).value).toBe('');

    const cutSelect = details.querySelector('select') as HTMLSelectElement;
    await act(async () => {
      cutSelect.value = `${f.occ17}:${occ18}`;
      cutSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const camRow2 = details.querySelector('[data-subject-key="camera"]') as HTMLElement;
    const input2 = camRow2.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input2.value).toBe('');
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    editorProjectStore.clear();
  }
});
