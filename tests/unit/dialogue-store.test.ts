import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  DialogueService,
  ShotService,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { DialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { DialogueStore } from '../../src/renderer/stores/dialogueStore';
import { buildProject, IDS } from './domain/testProject';

interface Fixture {
  editor: EditorProjectStore;
  store: DialogueStore;
  dialogueSelection: DialogueSelectionStore;
  timelineState: { currentTimeMs: number };
}

function setup(
  pointTimeMs = 500,
  project = buildProject(),
  service = new DialogueService(),
): Fixture {
  const editor = new EditorProjectStore();
  const shots = new ShotStore(editor, new ShotService());
  const layerSelection = new LayerSelectionStore(editor, shots);
  const dialogueSelection = new DialogueSelectionStore(
    editor,
    shots,
    layerSelection,
  );
  const timelineState = { currentTimeMs: pointTimeMs };
  const timelineUi = { getSnapshot: () => timelineState };
  const store = new DialogueStore(
    editor,
    shots,
    service,
    timelineUi,
    dialogueSelection,
  );
  editor.open('D:\\dialogue-store.pandastage', project);
  shots.select(IDS.shot);
  return { editor, store, dialogueSelection, timelineState };
}

function setupManualAdjacency(): Fixture & { dialogueId: string } {
  const service = new DialogueService();
  let project = service.create(buildProject(), {
    shotId: IDS.shot,
    characterId: IDS.character,
    text: 'A',
    pointTimeMs: 167,
  });
  const firstId = project.shots[0]!.dialogues[0]!.id;
  project = service.setTiming(project, {
    shotId: IDS.shot,
    dialogueId: firstId,
    startMs: 167,
    endMs: 459,
  });
  project = service.create(project, {
    shotId: IDS.shot,
    characterId: IDS.character,
    text: 'B',
    pointTimeMs: 1000,
  });
  const dialogueId = project.shots[0]!.dialogues[1]!.id;
  project = service.setTiming(project, {
    shotId: IDS.shot,
    dialogueId,
    startMs: 1000,
    endMs: 1042,
  });
  return { ...setup(0, project), dialogueId };
}

describe('DialogueStore', () => {
  it('writes the inspector subtitle reveal through the existing history owner', () => {
    const { editor, store } = setup(500);
    const id = store.createNarrator('接住！');
    store.update(id, { subtitleRevealMs: 350 });
    expect(editor.getSnapshot()!.project.shots[0]?.dialogues[0]?.subtitleRevealMs).toBe(350);
    store.update(id, { subtitleRevealMs: null });
    expect(editor.getSnapshot()!.project.shots[0]?.dialogues[0]?.subtitleRevealMs).toBeUndefined();
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]?.dialogues[0]?.subtitleRevealMs).toBe(350);
  });

  it('keeps narrator creation and speaker conversion on the existing Undo/Redo history (#1109)', () => {
    const { editor, store, dialogueSelection } = setup(500);
    const id = store.createNarrator('Narration');
    const narration = editor.getSnapshot()!.project.shots[0]!.dialogues[0]!;
    expect(narration).toMatchObject({ id, speakerType: 'narrator', startMs: 500, endMs: 500 });
    expect(narration.characterId).toBeUndefined();
    expect(narration.voiceProfileId).toBeUndefined();
    expect(dialogueSelection.getSelectedDialogueId()).toBe(id);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(0);
    editor.redo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toEqual(narration);
    store.update(id, { characterId: IDS.character });
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]!.speakerType).toBeUndefined();
    editor.undo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toEqual(narration);
    editor.redo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]!.characterId).toBe(IDS.character);
  });

  it('commits a mixed narrator/character paste as one reversible command (#1109)', () => {
    const { editor, store } = setup(0);
    store.createMany([
      { speakerType: 'narrator', text: 'Opening' },
      { characterId: IDS.character, text: 'Character' },
      { speakerType: 'narrator', text: 'Closing' },
    ]);
    const lines = editor.getSnapshot()!.project.shots[0]!.dialogues;
    expect(lines.map((line) => line.speakerType ?? 'character')).toEqual(['narrator', 'character', 'narrator']);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(0);
    editor.redo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toEqual(lines);
  });

  it('creates a dialogue at the captured playhead time and selects it', () => {
    const { editor, store, dialogueSelection } = setup(800);
    const id = store.create(IDS.character, '你好，世界');
    const shot = editor.getSnapshot()!.project.shots[0]!;
    expect(shot.dialogues).toHaveLength(1);
    const dialogue = shot.dialogues[0]!;
    expect(dialogue.startMs).toBe(800);
    expect(dialogue.endMs).toBe(800);
    expect(dialogue.text).toBe('你好，世界');
    expect(dialogue.audioClipId).toBeUndefined();
    expect(dialogueSelection.getSelectedDialogueId()).toBe(id);
    expect(editor.getSnapshot()!.dirty).toBe(true);
  });

  it('clamps an out-of-range playhead into the shot window', () => {
    const { editor, store } = setup(99_999);
    store.create(IDS.character, '越过终点');
    expect(
      editor.getSnapshot()!.project.shots[0]!.dialogues[0]!.startMs,
    ).toBe(3000);
  });

  it('commits a batch as a single History command undoable at once', () => {
    const { editor, store } = setup(0);
    store.createMany(
      Array.from({ length: 8 }, (_, index) => ({
        characterId: IDS.character,
        text: `第 ${index + 1} 句`,
      })),
    );
    const shot = editor.getSnapshot()!.project.shots[0]!;
    expect(shot.dialogues).toHaveLength(8);
    expect(
      shot.dialogues.map((dialogue) => [
        dialogue.startMs,
        dialogue.endMs,
      ]),
    ).toEqual(Array.from({ length: 8 }, () => [0, 0]));
    expect(editor.history.getSnapshot().undoCount).toBe(1);

    editor.undo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(0);
    expect(editor.history.getSnapshot().redoCount).toBe(1);

    editor.redo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(8);
  });

  it('updates text and switches the voice profile when the speaker changes', () => {
    const { editor, store } = setup(100);
    const id = store.create(IDS.character, '原始文本');
    const charSvc = new CharacterService();
    let project: Project = editor.getSnapshot()!.project;
    project = charSvc.create(project, {
      name: '老虎',
      expressions: [{ name: '正常', assetId: IDS.assetChar2 }],
    });
    editor.updateProject(project, 'Add character');
    const tiger = editor.getSnapshot()!.project.characters[1]!;

    store.update(id, { text: '改过的文本', characterId: tiger.id });
    const dialogue = editor.getSnapshot()!.project.shots[0]!.dialogues[0]!;
    expect(dialogue.text).toBe('改过的文本');
    expect(dialogue.characterId).toBe(tiger.id);
    expect(dialogue.voiceProfileId).toBe(tiger.defaultVoiceProfileId);
  });

  it('arranges Untimed Dialogue as one atomic History command', () => {
    const { editor, store } = setup(1200);
    const id = store.create(IDS.character, '安排一帧');
    const before = editor.getSnapshot()!;
    expect(before.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 1200,
      endMs: 1200,
    });
    expect(before.revision).toBe(1);
    expect(editor.history.getSnapshot().undoCount).toBe(1);

    store.arrange(id, 42);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 1200,
      endMs: 1242,
    });
    expect(editor.getSnapshot()!.revision).toBe(2);
    expect(editor.history.getSnapshot().undoCount).toBe(2);

    editor.undo();
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 1200,
      endMs: 1200,
    });
  });

  it('previews and commits an explicit Timeline start without seeking', () => {
    const { editor, store, timelineState } = setup(700);
    const id = store.create(IDS.character, 'dragged subtitle');
    const beforePreview = editor.getSnapshot()!;
    const beforeHistory = editor.history.getSnapshot();

    expect(store.previewArrange(id, 42, 1200)).toEqual({
      ok: true,
      startMs: 1200,
      endMs: 1242,
    });
    expect(editor.getSnapshot()).toBe(beforePreview);
    expect(editor.history.getSnapshot()).toEqual(beforeHistory);
    expect(timelineState.currentTimeMs).toBe(700);

    store.arrange(id, 42, 1200);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 1200,
      endMs: 1242,
    });
    expect(editor.getSnapshot()!.revision).toBe(beforePreview.revision + 1);
    expect(editor.history.getSnapshot().undoCount).toBe(
      beforeHistory.undoCount + 1,
    );
    expect(timelineState.currentTimeMs).toBe(700);
  });

  it('commits one successful move once without seeking the playhead', () => {
    const { editor, store, timelineState } = setup(1000);
    const id = store.create(IDS.character, 'move once');
    store.arrange(id, 42);
    const before = editor.getSnapshot()!;
    const beforeUndo = editor.history.getSnapshot().undoCount;

    store.move(id, 42);

    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 1042,
      endMs: 1084,
    });
    expect(editor.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(editor.history.getSnapshot().undoCount).toBe(beforeUndo + 1);
    expect(timelineState.currentTimeMs).toBe(1000);
  });

  it('keeps a zero-delta resize as a true no-op and commits a real resize once', () => {
    const seedService = new DialogueService({
      now: () => new Date('2026-08-16T12:00:00.000Z'),
    });
    let savedProject = seedService.create(buildProject(), {
      shotId: IDS.shot,
      characterId: IDS.character,
      text: 'resize guard',
      pointTimeMs: 0,
    });
    const id = savedProject.shots[0]!.dialogues[0]!.id;
    savedProject = seedService.arrange(savedProject, {
      shotId: IDS.shot,
      dialogueId: id,
      frameSpanMs: 42,
    });
    const mutationService = new DialogueService({
      now: () => new Date('2026-08-16T12:01:00.000Z'),
    });
    const {
      editor,
      store,
      dialogueSelection,
      timelineState,
    } = setup(700, savedProject, mutationService);
    dialogueSelection.select(id);
    const before = editor.getSnapshot()!;
    const historyBefore = editor.history.getSnapshot();

    store.resize(id, 'end', 42);

    expect(editor.getSnapshot()).toBe(before);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 0,
      endMs: 42,
    });
    expect(editor.getSnapshot()).toMatchObject({ dirty: false, revision: 0 });
    expect(editor.history.getSnapshot()).toEqual(historyBefore);
    expect(dialogueSelection.getSelectedDialogueId()).toBe(id);
    expect(timelineState.currentTimeMs).toBe(700);

    store.resize(id, 'end', 84);

    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 0,
      endMs: 84,
    });
    expect(editor.getSnapshot()).toMatchObject({ dirty: true, revision: 1 });
    expect(editor.history.getSnapshot()).toMatchObject({
      undoCount: 1,
      redoCount: 0,
      nextUndoLabel: 'Resize dialogue',
    });
    expect(dialogueSelection.getSelectedDialogueId()).toBe(id);
    expect(timelineState.currentTimeMs).toBe(700);

    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 0,
      endMs: 42,
    });
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot()).toMatchObject({
      undoCount: 0,
      redoCount: 1,
    });

    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 0,
      endMs: 84,
    });
    expect(editor.getSnapshot()!.dirty).toBe(true);
    expect(editor.history.getSnapshot()).toMatchObject({
      undoCount: 1,
      redoCount: 0,
    });
  });

  it('commits exact manual 459ms adjacency once without frame snapping', () => {
    const { editor, store, dialogueId } = setupManualAdjacency();

    store.setTiming(dialogueId, 459, 833);

    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toMatchObject([
      { startMs: 167, endMs: 459 },
      { startMs: 459, endMs: 833 },
    ]);
    expect(editor.getSnapshot()).toMatchObject({ dirty: true, revision: 1 });
    expect(editor.history.getSnapshot()).toMatchObject({
      undoCount: 1,
      redoCount: 0,
      nextUndoLabel: 'Set dialogue timing',
    });
  });

  it('commits manual 458ms overlap as one undoable timing change', () => {
    const { editor, store, dialogueId } = setupManualAdjacency();
    const before = editor.getSnapshot()!.project;
    store.setTiming(dialogueId, 458, 833);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toMatchObject([
      { startMs: 167, endMs: 459 },
      { startMs: 458, endMs: 833 },
    ]);
    expect(editor.history.getSnapshot()).toMatchObject({ undoCount: 1, redoCount: 0 });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(before);
  });

  it('selection and inspection of saved Untimed Dialogue stay read-only', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const layerSelection = new LayerSelectionStore(editor, shots);
    const dialogueSelection = new DialogueSelectionStore(
      editor,
      shots,
      layerSelection,
    );
    const service = new DialogueService();
    const savedProject = service.create(buildProject(), {
      shotId: IDS.shot,
      characterId: IDS.character,
      text: 'saved untimed',
      pointTimeMs: 700,
    });
    editor.open('D:\\saved-untimed.pandastage', savedProject);
    shots.select(IDS.shot);
    const id = editor.getSnapshot()!.project.shots[0]!.dialogues[0]!.id;

    dialogueSelection.select(id);

    expect(dialogueSelection.getSelectedDialogueId()).toBe(id);
    expect(editor.getSnapshot()).toMatchObject({
      dirty: false,
      revision: 0,
    });
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({
      startMs: 700,
      endMs: 700,
    });
  });

  it('removes a dialogue and records one History command', () => {
    const { editor, store } = setup(100);
    const id = store.create(IDS.character, '待删除');
    store.remove(id);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toHaveLength(0);
    expect(editor.history.getSnapshot().undoCount).toBe(2);
  });
});
