// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DialogueService,
  ProjectSchema,
  ShotService,
  type AudioAsset,
  type Character,
  type Project,
} from '../../src/domain';
import { DialogueAuthoringDraft } from '../../src/renderer/features/dialogue/dialogueAuthoringDraft';
import { DialogueSheet, type DialogueSheetProps } from '../../src/renderer/features/dialogue/DialogueSheet';
import { DialogueInspector } from '../../src/renderer/features/dialogue/DialogueInspector';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { DialogueBatchPaste } from '../../src/renderer/features/dialogue/DialogueBatchPaste';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { dialogueStore } from '../../src/renderer/stores/dialogueStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const TIGER_ID = '20000000-0000-4000-8000-000000000199';
const TIGER_EXPR_ID = '20000000-0000-4000-8000-000000000198';
const TIGER_VOICE_ID = '30000000-0000-4000-8000-000000000199';

function makeAudio(index: number, name: string, durationMs = 1_200): AudioAsset {
  return {
    id: `10000000-0000-4000-8000-${String(800 + index).padStart(12, '0')}`,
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
  const panda: Character = {
    ...base.characters[0]!,
    name: '熊猫',
  };
  const tiger: Character = {
    id: TIGER_ID,
    name: '老虎',
    mode: 'single-image',
    baseAssetId: IDS.assetChar,
    defaultVoiceProfileId: TIGER_VOICE_ID,
    expressions: [
      { id: TIGER_EXPR_ID, name: '正常', assetId: IDS.assetChar },
    ],
    defaultExpressionId: TIGER_EXPR_ID,
    defaultScale: 1,
    defaultFlipX: false,
  };

  return ProjectSchema.parse({
    ...base,
    assets: [...base.assets, ...audioAssets],
    characters: [panda, tiger],
    voiceProfiles: [
      ...base.voiceProfiles,
      {
        ...base.voiceProfiles[0]!,
        id: TIGER_VOICE_ID,
        characterId: TIGER_ID,
        name: '老虎音色',
      },
    ],
    shots: [
      {
        ...base.shots[0]!,
        durationMs: 20_000,
      },
    ],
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
  timelineUiStore.seek(0, 20_000);
});

function selectByTestId(testId: string): HTMLSelectElement {
  const el = container.querySelector<HTMLSelectElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Missing select ${testId}`);
  return el;
}

function buttonByTestId(testId: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Missing button ${testId}`);
  return el;
}

async function changeSelect(testId: string, value: string): Promise<void> {
  const select = selectByTestId(testId);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value',
    )?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('WF-01 DialogueBatchPaste R1 & R2 UI regressions', () => {
  it('#1663 arranges a recording and an unvoiced line together in one reversible edit', async () => {
    const recorded = makeAudio(1, '1_熊猫', 1000);
    const projectRoot = 'D:/genesis-silent-dialogue.pandastage';
    const project = makeProject([recorded]);
    editorProjectStore.open(projectRoot, project);
    shotStore.select(IDS.shot);
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot, shotId: IDS.shot });
    draft.setBatchRaw('熊猫：第一条有录音。\n旁白：此时下起了雨。');
    const onSuccess = vi.fn();
    await act(async () => { root.render(createElement(DialogueBatchPaste, { draft, onSuccess })); });
    const mixed = [...container.querySelectorAll('label')].find(({ textContent }) =>
      textContent?.includes('同时安排未配音对白'))!.querySelector('input')!;
    await act(async () => { mixed.click(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual([]);
    expect(buttonByTestId('dialogue-batch-audio-commit').textContent).toContain('安排 2 条定时对白');
    await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
    expect(onSuccess).toHaveBeenCalledOnce();
    const after = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(after.dialogues[0]).toMatchObject({ startMs: 0, endMs: 1000, audioClipId: after.audioClips[0]!.id });
    expect(after.dialogues[1]).toMatchObject({ startMs: 1000, speakerType: 'narrator' });
    expect(after.dialogues[1]!.endMs).toBeGreaterThan(1000);
    expect(after.dialogues[1]!.audioClipId).toBeUndefined();
    expect(after.audioClips).toHaveLength(1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual([]);
    await act(async () => { editorProjectStore.redo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual(after.dialogues);
  });

  it.each(['automatic', 'manual'])('F1: retains the second duplicate after a partial commit with %s audio', async (binding) => {
    const first = makeAudio(1, binding === 'manual' ? 'manual_voice' : '1_熊猫');
    const second = makeAudio(2, '2_熊猫');
    const projectRoot = 'D:/wf01-f1.pandastage';
    const project = makeProject([first, second]);
    editorProjectStore.open(projectRoot, {
      ...project,
      assets: project.assets.filter((asset) => asset.id !== second.id),
    });
    shotStore.select(IDS.shot);
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot, shotId: IDS.shot });
    draft.setBatchRaw('熊猫：快跑！\n熊猫：快跑！');
    const onSuccess = vi.fn();
    await act(async () => {
      root.render(createElement(DialogueBatchPaste, { draft, onSuccess }));
    });
    if (binding === 'manual') {
      await changeSelect('dialogue-batch-audio-1', first.id);
    }
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(first.id);
    const secondRow = selectByTestId('dialogue-batch-audio-2').closest('[data-testid="dialogue-batch-line"]');
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe('');

    await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(draft.getSnapshot().batchRaw).toBe('熊猫：快跑！');
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe('');
    expect(selectByTestId('dialogue-batch-audio-1').closest('[data-testid="dialogue-batch-line"]')).toBe(secondRow);

    await act(async () => {
      const current = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.updateProject({
        ...current,
        assets: [...current.assets, second],
      });
      timelineUiStore.seek(2_000, 20_000);
    });
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(second.id);
    await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips.map((clip) => clip.assetId))
      .toEqual([first.id, second.id]);
  });

  it('F1: withdrawing confirmation or a failed commit keeps both duplicates intact', async () => {
    const first = makeAudio(1, '1_熊猫');
    const second = makeAudio(2, '2_熊猫');
    const projectRoot = 'D:/wf01-f1-mapped.pandastage';
    const source = makeProject([first, second]);
    const project = { ...source, shots: [{ ...source.shots[0]!, durationMs: 1_000 }] };
    editorProjectStore.open(projectRoot, project);
    shotStore.select(IDS.shot);
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot, shotId: IDS.shot });
    draft.setBatchRaw('别名：快跑！\n熊猫：快跑！');
    draft.setBatchMapping(1, project.characters[0]!.id);
    const onSuccess = vi.fn();
    await act(async () => {
      root.render(createElement(DialogueBatchPaste, { draft, onSuccess }));
    });
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(first.id);
    await changeSelect('dialogue-batch-audio-1', '');
    const remainingRow = selectByTestId('dialogue-batch-audio-1').closest('[data-testid="dialogue-batch-line"]');
    const before = draft.getSnapshot();
    const projectBefore = editorProjectStore.getSnapshot();
    const extension = container.querySelector<HTMLInputElement>('[data-testid="dialogue-batch-extend-confirm"] input')!;
    await act(async () => extension.click());
    expect(buttonByTestId('dialogue-batch-audio-commit').disabled).toBe(false);
    await act(async () => extension.click());
    expect(buttonByTestId('dialogue-batch-audio-commit').disabled).toBe(true);
    expect(draft.getSnapshot()).toBe(before);
    expect(editorProjectStore.getSnapshot()).toBe(projectBefore);

    await act(async () => extension.click());
    const failure = vi.spyOn(dialogueStore, 'applyAudioBatch').mockImplementationOnce(() => {
      throw new Error('Commit failed');
    });
    try {
      await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
      expect(failure).toHaveBeenCalledOnce();
      expect(draft.getSnapshot()).toBe(before);
      expect(selectByTestId('dialogue-batch-audio-1').value).toBe('');
      expect(selectByTestId('dialogue-batch-audio-2').value).toBe(second.id);
      expect(editorProjectStore.getSnapshot()).toBe(projectBefore);
    } finally {
      failure.mockRestore();
    }

    await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(draft.getSnapshot()).toMatchObject({ batchRaw: '别名：快跑！', batchMapping: before.batchMapping });
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe('');
    expect(selectByTestId('dialogue-batch-audio-1').closest('[data-testid="dialogue-batch-line"]')).toBe(remainingRow);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips.map((clip) => clip.assetId))
      .toEqual([second.id]);
  });

  it('R1: deleting a manually bound 3rd line and adding a new same-character line does not inherit the old manual/confirmed binding; switching shot clears stale overrides', async () => {
    const audio1 = makeAudio(1, '1_熊猫', 1_200);
    const audio2 = makeAudio(2, '2_老虎', 1_400);
    const audioCustom = makeAudio(3, 'custom_voice', 1_100);
    let project = makeProject([audio1, audio2, audioCustom]);
    project = new ShotService().create(project, { name: '镜头 2', durationMs: 10_000 });
    const shot1Id = project.shots[0]!.id;
    const shot2Id = project.shots[1]!.id;

    editorProjectStore.open('D:/wf01-r1.pandastage', project);
    shotStore.select(shot1Id);

    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot: 'D:/wf01-r1.pandastage', shotId: shot1Id });
    draft.setBatchRaw('熊猫：第一句\n老虎：第二句\n熊猫：第三句旧台词');

    const onSuccess = vi.fn();
    await act(async () => {
      root.render(
        createElement(DialogueBatchPaste, {
          draft,
          onSuccess,
          showDefaultExpression: false,
        }),
      );
    });

    // Manually bind line 3 to custom_voice
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(audio1.id);
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe(audio2.id);
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe('');
    await changeSelect('dialogue-batch-audio-3', audioCustom.id);
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe(audioCustom.id);

    // Delete line 3
    await act(async () => {
      draft.setBatchRaw('熊猫：第一句\n老虎：第二句');
    });
    expect(
      container.querySelector('[data-testid="dialogue-batch-audio-3"]'),
    ).toBeNull();

    // Add a new 3rd line for the same character (熊猫) with different text
    await act(async () => {
      draft.setBatchRaw('熊猫：第一句\n老虎：第二句\n熊猫：全新第三句');
    });
    // Must NOT inherit deleted line 3's manual/confirmed binding!
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe('');

    // Manually bind line 3 again, then switch to shot 2 -> the other Shot must
    // not show or inherit this Shot's rows/overrides at all.
    await changeSelect('dialogue-batch-audio-3', audioCustom.id);
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe(audioCustom.id);
    await act(async () => {
      shotStore.select(shot2Id);
      draft.bindIdentity({ projectRoot: 'D:/wf01-r1.pandastage', shotId: shot2Id });
    });
    expect(
      container.querySelector('[data-testid="dialogue-batch-audio-3"]'),
    ).toBeNull();
    expect(draft.getSnapshot().batchRaw).toBe('');

    // Returning to Shot 1 restores its task text, stable row identity and the
    // manually chosen audio binding instead of dropping the remaining work.
    await act(async () => {
      shotStore.select(shot1Id);
      draft.bindIdentity({ projectRoot: 'D:/wf01-r1.pandastage', shotId: shot1Id });
    });
    expect(draft.getSnapshot().batchRaw).toBe('熊猫：第一句\n老虎：第二句\n熊猫：全新第三句');
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(audio1.id);
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe(audio2.id);
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe(audioCustom.id);
  });

  it('R2: preserves original logical ordinals when line 1 is unknown, and keeps post-partial-commit remaining draft lines from matching already-committed audio', async () => {
    const audio1 = makeAudio(1, '1_熊猫', 1_200);
    const audio2 = makeAudio(2, '2_熊猫', 1_500);
    const audio3 = makeAudio(3, '3_老虎', 1_300);
    const project = makeProject([audio1, audio2, audio3]);

    editorProjectStore.open('D:/wf01-r2.pandastage', project);
    shotStore.select(IDS.shot);

    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity({ projectRoot: 'D:/wf01-r2.pandastage', shotId: IDS.shot });
    // Line 1 is an unknown speaker; Line 2 (熊猫) must match 2_熊猫, Line 3 (老虎) must match 3_老虎!
    draft.setBatchRaw('陌生人：开场白\n熊猫：第二句\n老虎：第三句');

    const onSuccess = vi.fn();
    await act(async () => {
      root.render(
        createElement(DialogueBatchPaste, {
          draft,
          onSuccess,
          showDefaultExpression: false,
        }),
      );
    });

    expect(
      container.querySelector('[data-testid="dialogue-batch-audio-1"]'),
    ).toBeNull();
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe(audio2.id);
    expect(selectByTestId('dialogue-batch-audio-3').value).toBe(audio3.id);

    // Now test partial commit: Line 1 matches 1_熊猫 (ready), Line 2 has NO 2_老虎 (stays draft),
    // Line 3 is unknown speaker. After committing Line 1, remaining lines must keep ordinals 2 & 3
    // and NEVER re-number onto already-committed 1_熊猫!
    await act(async () => {
      draft.setBatchRaw('熊猫：第一句已就绪\n老虎：第二句缺配音\n陌生人：第三句待确认');
    });
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe(audio1.id);
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe('');

    // Commit valid subset (Line 1 -> 1_熊猫)
    await act(async () => {
      buttonByTestId('dialogue-batch-audio-commit').click();
    });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(1);

    // Remaining lines compacted to line 1 (老虎：第二句缺配音) and line 2 (陌生人：第三句待确认)
    expect(draft.getSnapshot().batchRaw).toBe('老虎：第二句缺配音\n陌生人：第三句待确认');
    // Line 1 (previously ordinal 2) stays unmatched (no 2_老虎); does NOT match 1_熊猫!
    expect(selectByTestId('dialogue-batch-audio-1').value).toBe('');

    // Map remaining line 2 (陌生人 -> 老虎): previously ordinal 3 -> matches 3_老虎 (NOT 2_老虎 or 1_熊猫)!
    await act(async () => {
      draft.setBatchMapping(2, TIGER_ID);
    });
    expect(selectByTestId('dialogue-batch-audio-2').value).toBe(audio3.id);
  });
});

it('commits only valid new untimed rows and leaves unresolved source intact', async () => {
  const projectRoot = 'D:/p63-plain-partial.pandastage';
  editorProjectStore.open(projectRoot, makeProject([]));
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  draft.setBatchRaw('熊猫：先写这一句\n未知角色：我稍后确认');
  const onSuccess = vi.fn();
  const onPartialSuccess = vi.fn();
  await act(async () => root.render(createElement(DialogueBatchPaste, { draft, onSuccess, onPartialSuccess })));
  expect(buttonByTestId('dialogue-batch-commit').disabled).toBe(false);
  await act(async () => buttonByTestId('dialogue-batch-commit').click());
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues)
    .toMatchObject([{ text: '先写这一句', startMs: 0, endMs: 0 }]);
  expect(draft.getSnapshot().batchRaw).toBe('未知角色：我稍后确认');
  expect(onSuccess).not.toHaveBeenCalled();
  expect(onPartialSuccess).toHaveBeenCalledOnce();
  await act(async () => { editorProjectStore.undo(); });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(0);
});

it('loads a formal line with its stable identity and current binding, not the numbered auto-match', async () => {
  const suggested = makeAudio(1, '1_熊猫');
  const confirmed = makeAudio(2, '导演确认');
  const projectRoot = 'D:/p63-formal-line.pandastage';
  const project = new DialogueService().createManyTimedWithAudio(makeProject([suggested, confirmed]), {
    shotId: IDS.shot,
    lines: [{ text: '沿用我的录音', audioAssetId: confirmed.id, characterId: IDS.character,
      startMs: 2500, endMs: 3200, offsetMs: 200 }],
  }).project;
  editorProjectStore.open(projectRoot, project);
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  await act(async () => root.render(createElement(DialogueBatchPaste, { draft, onSuccess: vi.fn() })));
  const load = [...container.querySelectorAll('button')].find((button) => button.textContent === '载入当前镜头对白');
  await act(async () => load!.click());
  expect(selectByTestId('dialogue-batch-audio-1').value).toBe(confirmed.id);
  expect(buttonByTestId('dialogue-batch-commit').disabled).toBe(true);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  await act(async () => buttonByTestId('dialogue-batch-audio-commit').click());
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.dialogues.map(({ id }) => id)).toEqual(project.shots[0]!.dialogues.map(({ id }) => id));
  expect(shot.audioClips).toMatchObject([{ assetId: confirmed.id, offsetMs: 200 }]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('#1653 opens the selected formal rows only and applies presentation in one Undo', async () => {
  const projectRoot = 'D:/p63-selected-formal.pandastage';
  const audio = makeAudio(2, '确认录音');
  const project = new DialogueService().createManyTimedWithAudio(makeProject([audio]), {
    shotId: IDS.shot,
    lines: [0, 1, 2].map((index) => ({ text: `台词 ${index}`, audioAssetId: audio.id,
      characterId: IDS.character, startMs: index * 1000, endMs: index * 1000 + 500 })),
  }).project;
  const [a, , c] = project.shots[0]!.dialogues;
  editorProjectStore.open(projectRoot, project);
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  await act(async () => root.render(createElement(DialogueBatchPaste, {
    draft, onSuccess: vi.fn(), initialFormalIds: [a!.id, c!.id],
  })));
  expect(draft.getSnapshot().batchRaw).toContain('台词 0');
  expect(draft.getSnapshot().batchRaw).not.toContain('台词 1');
  expect(draft.getSnapshot().batchRaw).toContain('台词 2');
  const caption = container.querySelector<HTMLSelectElement>('select[name="caption"]')!;
  caption.value = 'hide';
  const apply = [...container.querySelectorAll('button')].find(({ textContent }) => textContent === '应用行编辑')!;
  await act(async () => apply.click());
  const changed = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(changed.dialogues.map(({ subtitleHidden }) => subtitleHidden)).toEqual([true, undefined, true]);
  expect(changed.audioClips).toEqual(project.shots[0]!.audioClips);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  await act(async () => { editorProjectStore.undo(); });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
});

it('#1690 creates a subtitle by keyboard inside the current workbench scroll body', async () => {
  const project = makeProject([]);
  editorProjectStore.open('D:/clean-sweep-dialogue.pandastage', project);
  shotStore.select(IDS.shot);
  await act(async () => root.render(createElement<DialogueSheetProps>(DialogueSheet, {
    presentation: 'right-workspace', unifiedTaskTray: true,
  })));

  await act(async () => buttonByTestId('subtitle-workspace-empty-action').click());
  const submit = buttonByTestId('dialogue-add');
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="dialogue-add-text"]')!;
  expect(submit.disabled).toBe(true);
  expect(submit.closest('[data-testid="dialogue-authoring-scroll-body"]')).not.toBeNull();
  expect(input.closest('[data-testid="dialogue-authoring-scroll-body"]')).not.toBeNull();
  await act(async () => submit.click());
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual([]);

  await act(async () => {
    buttonByTestId('dialogue-add-narrator').click();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(input, '收尾字幕');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(submit.disabled).toBe(false);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ctrlKey: true }));
  });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toMatchObject([
    { text: '收尾字幕', speakerType: 'narrator' },
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(container.querySelector('[data-testid="dialogue-add"]')).toBeNull();
});

it('#1653 keeps both daily lists mounted while selecting and opens the separate Inspector only on demand', async () => {
  const service = new DialogueService();
  let project = service.createMany(makeProject([]), {
    shotId: IDS.shot, pointTimeMs: 0,
    lines: [{ characterId: IDS.character, text: '待安排' }, { characterId: IDS.character, text: '已安排' }],
  });
  const [pending, arranged] = project.shots[0]!.dialogues;
  project = service.setTiming(project, { shotId: IDS.shot, dialogueId: arranged!.id, startMs: 500, endMs: 1200 });
  editorProjectStore.open('D:/p63-daily-lists.pandastage', project);
  shotStore.select(IDS.shot);
  const openInspector = vi.fn();
  await act(async () => root.render(createElement<DialogueSheetProps>(DialogueSheet, {
    presentation: 'right-workspace', unifiedTaskTray: true, onOpenDialogueInspector: openInspector,
  })));
  await act(async () => container.querySelector<HTMLButtonElement>('.dialogue-scheduled-row')!.click());
  expect(dialogueSelectionStore.getSelectedDialogueId()).toBe(arranged!.id);
  expect(container.querySelector('.dialogue-pending-tray-list')).not.toBeNull();
  expect(container.querySelector('[data-testid="timeline-subtitle-editor"]')).toBeNull();
  expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
  await act(async () => buttonByTestId('dialogue-untimed-select').click());
  expect(dialogueSelectionStore.getSelectedDialogueId()).toBe(pending!.id);
  expect(container.querySelector('.dialogue-scheduled-row')).not.toBeNull();
  const properties = [...container.querySelectorAll('button')].find(button => button.textContent === '对白属性');
  await act(async () => properties!.click());
  expect(openInspector).toHaveBeenCalledOnce();
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('#1653 edits assigned playback position and both source boundaries from the mounted Inspector', async () => {
  const audio = makeAudio(3, '正式录音', 2000);
  const service = new DialogueService();
  let project = service.createManyTimedWithAudio(makeProject([audio]), {
    shotId: IDS.shot, lines: [{ characterId: IDS.character, text: '保持字幕', audioAssetId: audio.id,
      startMs: 200, endMs: 900, offsetMs: 20 }],
  }).project;
  const line = project.shots[0]!.dialogues[0]!;
  project = service.update(project, { shotId: IDS.shot, dialogueId: line.id,
    audioDurationMode: 'manual', subtitleWindow: { startMs: 400, endMs: 1200 } });
  editorProjectStore.open('D:/p63-assigned-voice.pandastage', project);
  shotStore.select(IDS.shot);
  dialogueSelectionStore.select(line.id);
  await act(async () => root.render(createElement(DialogueInspector, { dialogueId: line.id, presentation: 'properties' })));
  const sourceStart = container.querySelector<HTMLInputElement>('input[name="sourceStart"]')!;
  const form = sourceStart.closest('form')!;
  await act(async () => {
    form.querySelector<HTMLInputElement>('input[name="start"]')!.value = '1.1';
    sourceStart.value = '0.3';
    form.querySelector<HTMLInputElement>('input[name="sourceEnd"]')!.value = '0.75';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.audioClips[0]).toMatchObject({ startMs: 1100, endMs: 1550, offsetMs: 300, assetId: audio.id });
  expect(shot.dialogues[0]).toMatchObject({ startMs: 200, endMs: 900, subtitleWindow: { startMs: 400, endMs: 1200 } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('#1653 F07-R1 rebases formal speaker and voice after consecutive actions without rewriting unchanged fields', async () => {
  const projectRoot = 'D:/p63-continuous-formal.pandastage';
  const originalVoice = makeAudio(1, '原配音', 500);
  const nextVoice = makeAudio(2, '新版配音', 800);
  const project = new DialogueService().createManyTimedWithAudio(makeProject([originalVoice, nextVoice]), {
    shotId: IDS.shot,
    lines: [1000, 2000, 3000].map((startMs) => ({ text: '重复台词', audioAssetId: originalVoice.id,
      characterId: IDS.character, startMs, endMs: startMs + 300, offsetMs: 100 })),
  }).project;
  const originalShot = project.shots[0]!;
  const [a, excluded, b] = originalShot.dialogues;
  editorProjectStore.open(projectRoot, project);
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  await act(async () => root.render(createElement(DialogueBatchPaste, {
    draft, onSuccess: vi.fn(), initialFormalIds: [a!.id, b!.id],
  })));
  const initialRows = [...container.querySelectorAll('[data-testid="dialogue-batch-line"]')];
  const shot = () => editorProjectStore.getSnapshot()!.project.shots[0]!;
  const pick = (name: string, value: string) => { container.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!.value = value; };
  const click = async (label: string) => await act(async () => {
    [...container.querySelectorAll('button')].find(({ textContent }) => textContent === label)!.click();
  });

  pick('speaker', TIGER_ID);
  await click('应用行编辑');
  expect(shot().dialogues.map(({ characterId }) => characterId)).toEqual([TIGER_ID, IDS.character, TIGER_ID]);
  expect(draft.getSnapshot().batchRaw).toBe('老虎：重复台词\n老虎：重复台词');
  expect([...container.querySelectorAll('[data-testid="dialogue-batch-line"]')]).toEqual(initialRows);
  pick('speaker', '');
  pick('style', originalShot.defaultSubtitleStyleId);
  await click('应用行编辑');
  expect(shot().dialogues.map(({ characterId, subtitleStyleInherits }) => [characterId, subtitleStyleInherits]))
    .toEqual([[TIGER_ID, undefined], [IDS.character, true], [TIGER_ID, undefined]]);

  await act(async () => {
    const line = container.querySelector<HTMLInputElement>('input[aria-label="第 1 行对白"]')!;
    line.focus();
    line.value = '老虎：新台词';
    line.blur();
  });
  await changeSelect('dialogue-batch-audio-1', nextVoice.id);
  for (const [index, value] of [150, 650].entries()) {
    await act(async () => {
      const input = container.querySelectorAll<HTMLInputElement>('[data-testid="dialogue-batch-audio-row-1"] input')[index]!;
      input.focus();
      input.value = String(value);
      input.blur();
    });
  }
  await click('应用配音匹配');
  expect(shot().dialogues[0]!.text).toBe(a!.text);
  expect(draft.getSnapshot().batchRaw).toBe('老虎：新台词\n老虎：重复台词');
  const updatedClip = shot().audioClips.find(({ id }) => id === shot().dialogues[0]!.audioClipId);
  expect(updatedClip).toMatchObject({ assetId: nextVoice.id, offsetMs: 150, startMs: 1000, endMs: 1500 });
  expect(selectByTestId('dialogue-batch-audio-1').value).toBe(nextVoice.id);

  pick('style', '');
  pick('caption', 'hide');
  pick('automatic', 'off');
  await click('应用行编辑');
  expect(shot().dialogues).toMatchObject([
    { id: a!.id, characterId: TIGER_ID, text: '新台词', subtitleHidden: true, autoSpeechDisabled: true },
    excluded!,
    { id: b!.id, characterId: TIGER_ID, text: '重复台词', subtitleHidden: true, autoSpeechDisabled: true },
  ]);
  expect(shot().audioClips.find(({ id }) => id === shot().dialogues[0]!.audioClipId)).toEqual(updatedClip);

  pick('speaker', IDS.character);
  await click('应用行编辑');
  expect(shot().dialogues.map(({ characterId }) => characterId)).toEqual([IDS.character, IDS.character, IDS.character]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
  await click('应用行编辑');
  await click('应用配音匹配');
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
  await act(async () => { editorProjectStore.undo(); });
  expect(shot().dialogues.map(({ characterId }) => characterId)).toEqual([TIGER_ID, IDS.character, TIGER_ID]);
  pick('caption', 'show');
  await click('应用行编辑');
  expect(shot().dialogues[0]!.subtitleHidden).toBe(true);
  expect(container.textContent).toContain('已有对白或工程已变化，请重新载入所选对白。');
});

it('#1653 F07-R1 keeps the rejected row draft during partial success and lets it be corrected in place', async () => {
  const projectRoot = 'D:/p63-partial-formal.pandastage';
  const originalVoice = makeAudio(1, '短配音', 500);
  const longVoice = makeAudio(2, '长配音', 1400);
  const project = new DialogueService().createManyTimedWithAudio(makeProject([originalVoice, longVoice]), {
    shotId: IDS.shot,
    lines: [1000, 19_500].map((startMs, index) => ({ text: `台词 ${index}`, audioAssetId: originalVoice.id,
      characterId: IDS.character, startMs, endMs: startMs + 300 })),
  }).project;
  editorProjectStore.open(projectRoot, project);
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  await act(async () => root.render(createElement(DialogueBatchPaste, {
    draft, onSuccess: vi.fn(), initialFormalIds: project.shots[0]!.dialogues.map(({ id }) => id),
  })));
  // Each line uses its own requested recording; only the second placement is out of bounds.
  await changeSelect('dialogue-batch-audio-1', longVoice.id);
  await changeSelect('dialogue-batch-audio-2', longVoice.id);
  const speaker = container.querySelector<HTMLSelectElement>('select[name="speaker"]')!;
  speaker.value = TIGER_ID;
  const apply = [...container.querySelectorAll('button')].find(({ textContent }) => textContent === '应用行编辑')!;
  await act(async () => apply.click());
  const shot = () => editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot().dialogues.map(({ characterId }) => characterId)).toEqual([TIGER_ID, IDS.character]);
  expect(draft.getSnapshot().batchRaw).toBe('老虎：台词 0\n熊猫：台词 1');
  expect(selectByTestId('dialogue-batch-audio-2').value).toBe(longVoice.id);
  expect(shot().audioClips.map(({ assetId }) => assetId)).toEqual([longVoice.id, originalVoice.id]);
  expect(container.textContent).toContain('第 2 行：镜头放不下新配音的完整时长');
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

  await changeSelect('dialogue-batch-audio-2', originalVoice.id);
  await act(async () => apply.click());
  expect(shot().dialogues.map(({ characterId }) => characterId)).toEqual([TIGER_ID, TIGER_ID]);
  expect(shot().audioClips.map(({ assetId }) => assetId)).toEqual([longVoice.id, originalVoice.id]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('#1653 F07-R1 displays the current instance and does not consume a pending instance pick on voice-only apply', async () => {
  const projectRoot = 'D:/p63-formal-instance.pandastage';
  const audio = makeAudio(1, '配音');
  const project = makeProject([audio]);
  const originalShot = project.shots[0]!;
  const duplicateId = '60000000-0000-4000-8000-000000000100';
  originalShot.layers.push({
    ...originalShot.layers.find(({ id }) => id === IDS.layerChar)!,
    id: duplicateId, name: '另一只熊猫', zIndex: 4,
  });
  const seeded = new DialogueService().createManyTimedWithAudio(project, {
    shotId: IDS.shot, lines: [{ text: '保留实例', audioAssetId: audio.id, characterId: IDS.character,
      speakerLayerId: duplicateId, startMs: 1000, endMs: 1500 }],
  }).project;
  const dialogueId = seeded.shots[0]!.dialogues[0]!.id;
  editorProjectStore.open(projectRoot, seeded);
  shotStore.select(IDS.shot);
  const draft = new DialogueAuthoringDraft();
  draft.bindIdentity({ projectRoot, shotId: IDS.shot });
  await act(async () => root.render(createElement(DialogueBatchPaste, {
    draft, onSuccess: vi.fn(), initialFormalIds: [dialogueId],
  })));
  const picker = () => [...container.querySelectorAll('select')].find((select) =>
    [...select.options].some(({ value }) => value === duplicateId),
  )!;
  const binding = () => editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.speakerLayerId;
  const click = async (label: string) => await act(async () => {
    [...container.querySelectorAll('button')].find(({ textContent }) => textContent === label)!.click();
  });
  expect(picker().value).toBe(duplicateId);
  await act(async () => {
    picker().value = IDS.layerChar;
    picker().dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('应用配音匹配');
  expect(binding()).toBe(duplicateId);
  expect(picker().value).toBe(IDS.layerChar);
  await click('应用行编辑');
  expect(binding()).toBe(IDS.layerChar);
  expect(picker().value).toBe(IDS.layerChar);
  container.querySelector<HTMLSelectElement>('select[name="caption"]')!.value = 'hide';
  await click('应用行编辑');
  expect(binding()).toBe(IDS.layerChar);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});
