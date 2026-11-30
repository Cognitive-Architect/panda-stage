// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSchema,
  ShotService,
  type AudioAsset,
  type Project,
} from '../../src/domain';
import { DialogueAuthoringDraft } from '../../src/renderer/features/dialogue/dialogueAuthoringDraft';
import { DialogueBatchPaste } from '../../src/renderer/features/dialogue/DialogueBatchPaste';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { RightWorkspace } from '../../src/renderer/shell/RightWorkspace';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { dialogueStore } from '../../src/renderer/stores/dialogueStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

function makeAudio(index: number, name: string, durationMs = 1_200): AudioAsset {
  return {
    id: `10000000-0000-4000-8000-${String(900 + index).padStart(12, '0')}`,
    kind: 'audio',
    name,
    relativePath: `assets/${name}.wav`,
    mimeType: 'audio/wav',
    sha256: String(index % 10).repeat(64),
    durationMs,
  };
}

function makeProject(audioAssets: readonly AudioAsset[]): Project {
  const base = buildProject();
  const twoShots = new ShotService().create(base, {
    name: '镜头 2',
    durationMs: 10_000,
  });
  return ProjectSchema.parse({
    ...twoShots,
    assets: [...twoShots.assets, ...audioAssets],
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { pandaStage?: unknown }).pandaStage = {
    assets: {
      readThumbnail: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING', message: 'mock' },
      }),
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  editorProjectStore.clear();
});

function byTestId<T extends HTMLElement>(id: string): T {
  const element = container.querySelector<T>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing ${id}`);
  return element;
}

describe('Issue #1531 A1: subtitle drafts survive navigation', () => {
  it('keeps an uncommitted single draft across right-workspace activity switches and Escape', async () => {
    editorProjectStore.open('D:/issue1531-a1.pandastage', makeProject([]));
    shotStore.select(IDS.shot);

    await act(async () => {
      root.render(
        createElement(PendingDialoguePlacementProvider, {
          desktopWorkbench: true,
          children: createElement(RightWorkspace, {
            autoCameraEnabled: false,
            onAutoCameraChange: () => undefined,
            projectInstanceId: 1,
          }),
        }),
      );
    });

    await act(async () => byTestId('right-activity-rail-subtitles').click());
    let selectableDialogueId = '';
    await act(async () => {
      selectableDialogueId = dialogueStore.create(
        editorProjectStore.getSnapshot()!.project.characters[0]!.id,
        '时间轴字幕',
      );
    });
    const opened = editorProjectStore.getSnapshot()!;
    await act(async () => byTestId('dialogue-pending-queue-create').click());
    const textarea = byTestId<HTMLTextAreaElement>('dialogue-add-text');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!
        .set!.call(textarea, '切换活动也要保留这句草稿');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 字幕 -> 工具 -> 字幕: the surface was not unmounted.
    await act(async () => byTestId('right-activity-rail-tools').click());
    expect(byTestId('right-workspace-subtitles-host').hidden).toBe(true);
    await act(async () => byTestId('right-activity-rail-subtitles').click());
    expect(byTestId<HTMLTextAreaElement>('dialogue-add-text').value).toBe(
      '切换活动也要保留这句草稿',
    );

    // Selecting a timeline dialogue while 字幕 is hidden must not discard the
    // suspended draft; the sheet stays suspended until it is shown again.
    await act(async () => byTestId('right-activity-rail-tools').click());
    await act(async () => dialogueSelectionStore.select(selectableDialogueId));
    await act(async () => byTestId('right-activity-rail-subtitles').click());
    expect(byTestId<HTMLTextAreaElement>('dialogue-add-text').value).toBe(
      '切换活动也要保留这句草稿',
    );

    // Escape while another activity owns the surface closes the surface but
    // must not discard the suspended subtitle draft.
    await act(async () => byTestId('right-activity-rail-tools').click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(byTestId('right-workspace-surface').hidden).toBe(true);
    await act(async () => byTestId('right-activity-rail-subtitles').click());
    expect(byTestId<HTMLTextAreaElement>('dialogue-add-text').value).toBe(
      '切换活动也要保留这句草稿',
    );
    // Draft suspension/restoration is transient UI state: no Project write,
    // revision, dirty flag or History entry.
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(opened.revision);
    expect(after.dirty).toBe(opened.dirty);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    // A same-path project instance change must not carry the old draft into
    // the reopened session.
    await act(async () => {
      root.render(
        createElement(PendingDialoguePlacementProvider, {
          desktopWorkbench: true,
          children: createElement(RightWorkspace, {
            autoCameraEnabled: false,
            onAutoCameraChange: () => undefined,
            projectInstanceId: 2,
          }),
        }),
      );
    });
    expect(
      container.querySelector('[data-testid="dialogue-add-text"]'),
    ).toBeNull();
  });

  it('restores the remaining partially committed batch task after A -> B -> A', async () => {
    const first = makeAudio(1, '1_熊猫');
    const second = makeAudio(2, '2_熊猫');
    const project = makeProject([first]);
    editorProjectStore.open('D:/issue1531-a1-batch.pandastage', project);
    const shotA = project.shots[0]!.id;
    const shotB = project.shots[1]!.id;
    shotStore.select(shotA);

    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot: 'D:/issue1531-a1-batch.pandastage', shotId: shotA });
    draft.setBatchRaw('熊猫：第一句已就绪\n熊猫：第二句缺配音');

    await act(async () => {
      root.render(
        createElement(DialogueBatchPaste, {
          draft,
          onSuccess: () => undefined,
          showDefaultExpression: false,
        }),
      );
    });

    expect(byTestId<HTMLSelectElement>('dialogue-batch-audio-1').value).toBe(first.id);
    await act(async () => byTestId('dialogue-batch-audio-commit').click());
    expect(draft.getSnapshot().batchRaw).toBe('熊猫：第二句缺配音');
    // The remaining line keeps logical ordinal 2, so it does not inherit the
    // already-committed 1_熊猫 audio.
    expect(byTestId<HTMLSelectElement>('dialogue-batch-audio-1').value).toBe('');

    // Leave the task: Shot B starts from its own empty draft.
    await act(async () => {
      shotStore.select(shotB);
      draft.bindIdentity({ projectRoot: 'D:/issue1531-a1-batch.pandastage', shotId: shotB });
    });
    expect(byTestId<HTMLTextAreaElement>('dialogue-batch-input').value).toBe('');

    // Return to Shot A. The remaining task, its stable identity and ordinal
    // survive, so the newly available 2_熊猫 binds to the remaining line.
    await act(async () => {
      const current = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.updateProject({
        ...current,
        assets: [...current.assets, second],
      });
      shotStore.select(shotA);
      draft.bindIdentity({ projectRoot: 'D:/issue1531-a1-batch.pandastage', shotId: shotA });
    });
    expect(byTestId<HTMLTextAreaElement>('dialogue-batch-input').value).toBe(
      '熊猫：第二句缺配音',
    );
    expect(byTestId<HTMLSelectElement>('dialogue-batch-audio-1').value).toBe(second.id);
    // The already committed line is not repeated after the round trip.
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues,
    ).toHaveLength(1);
  });
});
