// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSchema,
  dialogueAudioManifestTextHash,
  parseDialogueAudioManifestCsv,
  serializeDialogueAudioManifestCsv,
  ShotService,
  type AudioAsset,
  type Project,
} from '../../src/domain';
import { DialogueAuthoringDraft } from '../../src/renderer/features/dialogue/dialogueAuthoringDraft';
import { DialogueBatchPaste } from '../../src/renderer/features/dialogue/DialogueBatchPaste';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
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


function renderWorkspace(panelVisible = true) {
  return act(async () => {
    root.render(createElement(PendingDialoguePlacementProvider, {
      desktopWorkbench: true,
      children: createElement(RightWorkspace, {
        autoCameraEnabled: false,
        onAutoCameraChange: () => undefined,
        panelVisible,
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
      }),
    }));
  });
}
const click = (id: string) => act(async () => byTestId(id).click());
const batchText = () => byTestId<HTMLTextAreaElement>('dialogue-batch-input').value;
const audio = (line: number) => byTestId<HTMLSelectElement>('dialogue-batch-audio-' + line);
const editState = () => ({
  snapshot: editorProjectStore.getSnapshot(),
  history: editorProjectStore.history.getSnapshot(),
});

async function openBatch() {
  await act(async () => {
    container.querySelector<HTMLButtonElement>(
      '[data-testid="dialogue-authoring-open"], [data-testid="dialogue-pending-queue-create"], [data-testid="subtitle-workspace-empty-action"]',
    )!.click();
  });
  await click('dialogue-authoring-tab-batch');
}

async function setText(id: string, value: string) {
  await act(async () => {
    const field = byTestId<HTMLTextAreaElement>(id);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function setAudio(line: number, value: string) {
  await act(async () => {
    const field = audio(line);
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function csv(project: Project, shotId: string, ...rows: Array<{ text: string; filename?: string }>) {
  return serializeDialogueAudioManifestCsv(rows.map(({ text, filename }, index) => ({
    version: 1,
    projectId: project.id,
    shotId,
    lineKey: 'L' + (index + 1),
    ordinal: index + 1,
    speaker: '熊猫',
    text,
    textHash: dialogueAudioManifestTextHash('熊猫', text),
    ...(filename ? { audioFilename: filename, sourceStartMs: 100, sourceEndMs: 900 } : {}),
  })));
}

function deferredCsv() {
  let resolve!: (text: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((resolveRead, rejectRead) => {
    resolve = resolveRead;
    reject = rejectRead;
  });
  return { promise, resolve, reject };
}

async function chooseCsv(text: Promise<string>) {
  const input = byTestId<HTMLInputElement>('dialogue-batch-manifest-file');
  const file = new File([], 'voice.csv');
  Object.defineProperty(file, 'text', { value: () => text });
  await act(async () => {
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function exportRows() {
  let download: Blob | undefined;
  const capture = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    if (blob instanceof Blob) download = blob;
    return 'blob:dialogue-test';
  });
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    await click('dialogue-batch-manifest-export');
    return parseDialogueAudioManifestCsv(await download!.text()).rows;
  } finally {
    capture.mockRestore();
    anchor.mockRestore();
  }
}

describe('Issue #1537: subtitle tasks in the right workspace', () => {
  it('restores CSV identity, line breaks, and remaining audio after batch unmount and mode switches', async () => {
    const first = makeAudio(1, '1_熊猫');
    const second = makeAudio(2, 'second take');
    const third = makeAudio(3, 'third take');
    const fixture = makeProject([first, second, third]);
    const project = ProjectSchema.parse({
      ...fixture,
      shots: fixture.shots.map((shot) => ({ ...shot, durationMs: 10_000 })),
    });
    const [shotA, shotB] = project.shots;
    editorProjectStore.open('D:/issue1537.pandastage', project);
    shotStore.select(shotA!.id);
    await renderWorkspace();
    await click('right-activity-rail-subtitles');
    await openBatch();

    const before = editState();
    await chooseCsv(Promise.resolve(csv(project, shotA!.id,
      { text: '第一句', filename: '1_熊猫.wav' },
      { text: '第二句\n保留断行' }, { text: '第三句' })));
    expect(editState()).toEqual(before);
    await click('dialogue-batch-audio-commit');
    const partial = editState();
    expect(partial.snapshot!.revision).toBe(before.snapshot!.revision + 1);
    expect(partial.history.undoCount).toBe(before.history.undoCount + 1);
    expect(partial.snapshot!.project.shots[0]!.dialogues).toHaveLength(1);
    expect(audio(1).value).toBe('');
    await setAudio(1, second.id);
    await setAudio(2, third.id);
    const raw = batchText();
    const exported = await exportRows();
    expect(exported.map(({ lineKey, ordinal, text, audioFilename }) =>
      ({ lineKey, ordinal, text, audioFilename }))).toEqual([
      { lineKey: 'L2', ordinal: 2, text: '第二句\n保留断行', audioFilename: 'second take.wav' },
      { lineKey: 'L3', ordinal: 3, text: '第三句', audioFilename: 'third take.wav' },
    ]);

    await act(async () => shotStore.select(shotB!.id));
    expect(container.querySelector('[data-testid="dialogue-batch-input"]')).toBeNull();
    await act(async () => shotStore.select(shotA!.id));
    expect(batchText()).toBe(raw);
    expect(audio(1).value).toBe(second.id);
    expect(audio(2).value).toBe(third.id);
    expect(await exportRows()).toEqual(exported);

    await click('dialogue-authoring-tab-single');
    await setText('dialogue-add-text', '保留单条草稿');
    expect(container.querySelector('[data-testid="dialogue-batch-input"]')).toBeNull();
    await click('dialogue-authoring-tab-batch');
    expect(await exportRows()).toEqual(exported);
    await click('dialogue-authoring-tab-single');
    expect(byTestId<HTMLTextAreaElement>('dialogue-add-text').value).toBe('保留单条草稿');
    await click('dialogue-authoring-tab-batch');
    expect(editState()).toEqual(partial);
    await act(async () => timelineUiStore.seek(1_000, shotA!.durationMs));
    await click('dialogue-batch-audio-commit');
    const final = editState();
    expect(container.querySelector('[data-testid="dialogue-batch-audio-conflict"]')?.textContent).toBeUndefined();
    expect(final.snapshot!.revision).toBe(partial.snapshot!.revision + 1);
    expect(final.history.undoCount).toBe(partial.history.undoCount + 1);
    expect(final.snapshot!.project.shots[0]!.dialogues.map(({ text }) => text)).toEqual([
      '第一句', '第二句\n保留断行', '第三句',
    ]);
    expect(final.snapshot!.project.shots[1]!.dialogues).toEqual([]);
  });

  it('ignores Escape and timeline selection while the properties host is parked', async () => {
    const voice = makeAudio(1, 'manual take');
    const project = makeProject([voice]);
    editorProjectStore.open('D:/issue1537.pandastage', project);
    shotStore.select(project.shots[0]!.id);
    const dialogue = dialogueStore.create(project.characters[0]!.id, '已存在的字幕');
    const before = editState();
    await renderWorkspace();
    await click('right-activity-rail-subtitles');
    await openBatch();
    await setText('dialogue-batch-input', '熊猫：保留配音');
    await setAudio(1, voice.id);
    await click('dialogue-authoring-tab-single');
    await setText('dialogue-add-text', '保留文本');
    await renderWorkspace(false);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      dialogueSelectionStore.select(dialogue);
    });
    await renderWorkspace();
    expect(byTestId<HTMLTextAreaElement>('dialogue-add-text').value).toBe('保留文本');
    await click('dialogue-authoring-tab-batch');
    expect(audio(1).value).toBe(voice.id);
    expect(editState()).toEqual(before);
    await click('dialogue-authoring-back');
    await openBatch();
    expect(batchText()).toBe('');
  });

  it('keeps only the latest CSV read for the active task, including failures', async () => {
    const voice = makeAudio(1, 'manual take');
    const project = makeProject([voice]);
    const projectRoot = 'D:/issue1537.pandastage';
    const [shotA, shotB] = project.shots;
    editorProjectStore.open(projectRoot, project);
    shotStore.select(shotA!.id);
    await renderWorkspace();
    await click('right-activity-rail-subtitles');
    await openBatch();
    const before = editState();
    const oldCsv = csv(project, shotA!.id, { text: '旧内容' });
    const cancelled = deferredCsv();
    await chooseCsv(cancelled.promise);
    await click('dialogue-authoring-back');
    await openBatch();
    await setText('dialogue-batch-input', '熊猫：新任务');
    await setAudio(1, voice.id);
    await act(async () => cancelled.resolve(oldCsv));
    expect(batchText()).toBe('熊猫：新任务');
    expect(audio(1).value).toBe(voice.id);

    const changedShot = deferredCsv();
    await chooseCsv(changedShot.promise);
    await act(async () => shotStore.select(shotB!.id));
    await openBatch();
    await setText('dialogue-batch-input', '熊猫：镜头 B');
    await act(async () => changedShot.resolve(oldCsv));
    expect(batchText()).toBe('熊猫：镜头 B');
    await act(async () => shotStore.select(shotA!.id));
    expect(batchText()).toBe('熊猫：新任务');

    const slow = deferredCsv();
    const fast = deferredCsv();
    await chooseCsv(slow.promise);
    await chooseCsv(fast.promise);
    await act(async () => fast.resolve(csv(project, shotA!.id, {
      text: '最新导入', filename: 'manual take.wav',
    })));
    await act(async () => slow.resolve(oldCsv));
    expect(batchText()).toBe('熊猫：最新导入');
    expect(audio(1).value).toBe(voice.id);
    const olderError = deferredCsv();
    await chooseCsv(olderError.promise);
    await chooseCsv(Promise.resolve(csv(project, shotA!.id, { text: '保留导入反馈' })));
    await act(async () => olderError.reject(new Error('late failure')));
    expect(container.textContent).toContain('已导入 1 条配音清单');
    expect(container.textContent).not.toContain('无法读取配音清单');
    expect(editState()).toEqual(before);

    const oldInstance = deferredCsv();
    await chooseCsv(oldInstance.promise);
    await act(async () => {
      editorProjectStore.open(projectRoot, project);
      shotStore.select(shotA!.id);
    });
    await renderWorkspace();
    await openBatch();
    await setText('dialogue-batch-input', '熊猫：重开的工程');
    const reopened = editState();
    await act(async () => oldInstance.resolve(oldCsv));
    expect(batchText()).toBe('熊猫：重开的工程');
    expect(editState()).toEqual(reopened);
  });
});
