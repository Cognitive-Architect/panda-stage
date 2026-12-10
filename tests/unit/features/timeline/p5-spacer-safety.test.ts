// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DialogueService, LayerMotionService, ProjectSchema,
  type AudioAsset, type Dialogue, type Project,
} from '../../../../src/domain';
import { TimelineDock, type TimelineDockProps } from '../../../../src/renderer/features/timeline/TimelineDock';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../../../src/renderer/stores/selectionStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProjectWithAnimation, IDS } from '../../domain/testProject';

vi.mock('../../../../src/renderer/shell/productPreviewAudio', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/renderer/shell/productPreviewAudio')>(),
  useProductPreviewAudio: () => ({
    warning: null,
    prepareForPlayback: async () => ({ ready: true, reason: 'ready', waitedMs: 0 }),
    cancelPlaybackImmediately: vi.fn(),
    syncImmediately: vi.fn(),
  }),
}));

const AUDIO = '10000000-0000-4000-8000-000000001636';
const CLIP = '20000000-0000-4000-8000-000000001636';
const LINE = '30000000-0000-4000-8000-000000001636';

function fixture(tailEndMs: number): Project {
  const base = buildProjectWithAnimation();
  const baseShot = base.shots[0]!;
  const audio: AudioAsset = {
    id: AUDIO, name: 'line', kind: 'audio', relativePath: 'assets/line.wav', mimeType: 'audio/wav',
    durationMs: 4_000, usage: 'uncategorized', keywords: [],
  };
  const dialogue: Dialogue = {
    id: LINE, text: '一条有绑定配音的对白',
    characterId: IDS.character, voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle,
    startMs: 2_000, endMs: tailEndMs, audioClipId: CLIP,
  };
  const project = ProjectSchema.parse({
    ...base, assets: [...base.assets, audio],
    shots: [{
      ...baseShot, durationMs: 3_000, dialogues: [dialogue],
      audioClips: [{ id: CLIP, assetId: AUDIO, role: 'dialogue', name: 'line', startMs: 2_000,
        endMs: tailEndMs, offsetMs: 0, volume: 1 }],
      layers: baseShot.layers.map((layer) =>
        layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' } : layer,
      ),
    }],
  });
  return new LayerMotionService().applyKeys(
    project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1_000 },
    { 'transform.offsetX': 400 },
  );
}

let host: HTMLDivElement;
let root: Root;
const node = <T extends HTMLElement>(testId: string): T => host.querySelector<T>(`[data-testid="${testId}"]`)!;
const shot = () => editorProjectStore.getSnapshot()!.project.shots[0]!;
const assetKeyTimes = () => shot().layers.find(({ id }) => id === IDS.layerAsset)!
  .shotMotion!.tracks.find(({ property }) => property === 'transform.offsetX')!.keys.map(({ timeMs }) => timeMs);
const click = (testId: string) => act(() => node<HTMLButtonElement>(testId).click());
const open = (project: Project) => {
  editorProjectStore.open('F:/tmp/panda-spacer-safety', project);
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerAsset);
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(0, 3_000);
  act(() => {
    root.render(createElement(
      PendingDialoguePlacementProvider, null,
      createElement<TimelineDockProps>(TimelineDock, { docked: true, presentation: 'desktop', panelVisible: true }),
    ));
  });
  click('timeline-spacer-toggle');
};
const confirmation = () => node('spacer-extend-confirm').querySelector<HTMLInputElement>('input')!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(700);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  selectionStore.clear();
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P5 Spacer dock safety (#1636)', () => {
  it('never promotes an invalid selected-track scope to whole shot or moves its unselected dialogue lane', () => {
    open(fixture(2_400));
    click('spacer-scope-selected');
    expect(node('spacer-plan-summary').textContent).toContain('顺移 0 条对白');
    expect(node<HTMLButtonElement>('spacer-apply').disabled).toBe(false);

    const original = editorProjectStore.getSnapshot()!;
    act(() => selectionStore.clear());
    expect(node('spacer-error').textContent).toContain('没有可用的指定轨道');
    expect(node<HTMLButtonElement>('spacer-apply').disabled).toBe(true);
    click('spacer-apply');
    expect(editorProjectStore.getSnapshot()).toBe(original);

    act(() => selectionStore.select(IDS.layerAsset));
    click('spacer-scope-current');
    click('spacer-apply');
    expect(assetKeyTimes()).toContain(1_500);
    expect(shot().dialogues[0]?.startMs).toBe(2_000);
    expect(shot().audioClips[0]?.startMs).toBe(2_000);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.undo()).toBe(false);
    });
    expect(assetKeyTimes()).toContain(1_000);
    act(() => { expect(editorProjectStore.redo()).toBe(true); });
    expect(assetKeyTimes()).toContain(1_500);
  });

  it('requires fresh confirmation when the revision changes the plan but the extension length is unchanged', () => {
    open(fixture(3_000));
    expect(node('spacer-extend-confirm').textContent).toContain('3500ms');
    act(() => confirmation().click());
    expect(confirmation().checked).toBe(true);
    expect(node<HTMLButtonElement>('spacer-apply').disabled).toBe(false);

    act(() => {
      editorProjectStore.editProject((project) => new DialogueService().create(project, {
        shotId: IDS.shot, characterId: IDS.character, text: '新出现的对白', pointTimeMs: 1_200,
      }), '另一个编辑');
    });
    const revised = editorProjectStore.getSnapshot()!;
    expect(node('spacer-extend-confirm').textContent).toContain('3500ms');
    expect(confirmation().checked).toBe(false);
    expect(node<HTMLButtonElement>('spacer-apply').disabled).toBe(true);
    click('spacer-apply');
    expect(editorProjectStore.getSnapshot()).toBe(revised);
    expect(shot().durationMs).toBe(3_000);

    act(() => confirmation().click());
    click('spacer-apply');
    expect(shot().durationMs).toBe(3_500);
    expect(shot().dialogues.find(({ id }) => id === LINE)?.startMs).toBe(2_500);
    act(() => { expect(editorProjectStore.undo()).toBe(true); });
    expect(shot()).toEqual(revised.project.shots[0]);
  });

  it('previews a drag on the actual ruler in formal frame increments without seeking or writing', () => {
    open(fixture(2_400));
    const ruler = node('spacer-ruler');
    expect(ruler.parentElement).toBe(node('timeline-ruler'));
    vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 0, 500, 24));
    const rangeWidth = parseFloat(node('timeline-ruler-track').style.width) - parseFloat(ruler.style.left);
    const scale = rangeWidth / 3_000;
    const fire = (type: string, atMs: number) => act(() => {
      ruler.dispatchEvent(new PointerEvent(type, {
        button: 0, bubbles: true, isPrimary: true, pointerId: 77,
        clientX: 120 + atMs * scale, altKey: true,
      }));
    });
    const before = editorProjectStore.getSnapshot()!;
    fire('pointerdown', 250);
    expect(node('spacer-ruler-preview').dataset.atMs).toBe('250');
    for (const [absoluteTime, offset] of [[292, 42], [333, 83], [375, 125]]) {
      fire('pointermove', absoluteTime!);
      expect(node('spacer-ruler-preview').dataset.durationMs).toBe(String(offset));
    }
    fire('pointerup', 375);
    expect(node<HTMLInputElement>('spacer-duration-input').value).toBe('125');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
    click('spacer-apply');
    expect(assetKeyTimes()).toContain(1_125);
    expect(shot().dialogues[0]?.startMs).toBe(2_125);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.undo()).toBe(false);
    });
  });
});
