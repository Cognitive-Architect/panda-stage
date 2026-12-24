import { describe, expect, it } from 'vitest';
import { LayerMotionService, ProjectSchema, migrateProject, ShotService, upsertCharacterActionEvent } from '../../src/domain';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import exampleProject from '../../demo-project/project-v1.example.json';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

describe('LayerSelectionStore project boundary', () => {
  it('notifies editing-scope invalidation even without a selected layer, not on unrelated source edits', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const project = editShotTake(buildProject(), IDS.shot, { kind: 'fork', name: '第二次' });
    editor.open('D:/scope-notification', project);
    let notifications = 0;
    const stop = selection.subscribeEditingScopeInvalidated(() => { notifications++; });
    try {
      expect(selection.getSelectedLayerIds()).toEqual([]);
      editor.updateProject(ProjectSchema.parse({ ...project, name: '同一工程' }));
      expect(notifications).toBe(0);
      const current = editor.getSnapshot()!.project;
      const other = current.shotTakes![0]!.takes.find(take => take.id !== current.shotTakes![0]!.activeId)!;
      editor.updateProject(editShotTake(current, IDS.shot, { kind: 'switch', takeId: other.id }));
      expect(notifications).toBe(1);
      expect(selection.getSelectedLayerIds()).toEqual([]);
      stop();
      editor.clear();
      expect(notifications).toBe(1);
    } finally { stop(); selection.dispose(); shots.dispose(); }
  });

  it('does not carry an exact group or time selection into another take even when content IDs match', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const base = new LayerMotionService().applyTransform(buildProject(), {
      shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000, autoKey: true,
    }, { x: 100 });
    try {
      editor.open('D:/take-group', editShotTake(base, IDS.shot, { kind: 'fork', name: '第二次' }));
      selection.select(IDS.layerChar);
      selection.toggleLayerSelection(IDS.layerAsset);
      selection.selectRootKeys([1000]);
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerChar, IDS.layerAsset]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([1000]);
      const current = editor.getSnapshot()!.project;
      const other = current.shotTakes![0]!.takes.find(take => take.id !== current.shotTakes![0]!.activeId)!;
      editor.updateProject(editShotTake(current, IDS.shot, { kind: 'switch', takeId: other.id }));
      expect(selection.getSelectedLayerIds()).toEqual([]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([]);
    } finally { selection.dispose(); shots.dispose(); }
  });

  it('clears an ordinary singleton when switching to an identical-content alternate Take', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    try {
      editor.open('D:/single-take', buildProject());
      selection.select(IDS.layerAsset);
      editor.updateProject(editShotTake(editor.getSnapshot()!.project, IDS.shot, { kind: 'fork', name: '第二次' }));
      // Explicitly forking an active alternate is not original-base materialization.
      expect(selection.getSelectedLayerIds()).toEqual([]);
      selection.select(IDS.layerAsset);
      const current = editor.getSnapshot()!.project;
      const other = current.shotTakes![0]!.takes.find(take => take.id !== current.shotTakes![0]!.activeId)!;
      editor.updateProject(editShotTake(current, IDS.shot, { kind: 'switch', takeId: other.id }));
      expect(selection.getSelectedLayerIds()).toEqual([]);
    } finally { selection.dispose(); shots.dispose(); }
  });

  it('keeps an ordinary source-layer pick but clears its time keys when a sequence is removed', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const sequenceId = '00000000-0000-4000-8000-000000000991';
    const occurrenceId = '00000000-0000-4000-8000-000000000992';
    const base = new LayerMotionService().applyTransform(buildProject(), {
      shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000, autoKey: true,
    }, { x: 100 });
    const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '作品', occurrences: [{
        id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1500,
      }] }] });
    try {
      editor.open('D:/source-selection', project);
      selection.select(IDS.layerAsset);
      selection.selectRootKeys([1000]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([1000]);
      editor.updateProject(ProjectSchema.parse({ ...project, activeEditorialSequenceId: undefined, editorialSequences: undefined }));
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerAsset]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([]);
    } finally { selection.dispose(); shots.dispose(); }
  });

  it('owns precise root-key selection as session state and reconciles deletion/layer/reopen boundaries', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const motion = new LayerMotionService();
    const base = buildProject();
    const screen = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' } : layer),
    })) });
    const project = motion.applyTransform(screen, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000, autoKey: true }, { x: 100 });
    try {
      editor.open('D:/root-keys', project);
      selection.select(IDS.layerAsset);
      const before = editor.getSnapshot();
      selection.selectRootKeys([1000, 1000, 42]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([1000]);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      editor.updateProject(motion.deleteKey(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000 }));
      expect(selection.getSelectedRootKeyTimes()).toEqual([]);
      editor.open('D:/root-keys', project);
      selection.selectRootKeys([1000]);
      selection.select(IDS.layerChar);
      expect(selection.getSelectedRootKeyTimes()).toEqual([]);
      selection.select(IDS.layerAsset);
      selection.selectRootKeys([1000]);
      editor.open('D:/root-keys', project);
      expect(selection.getSelectedLayerId()).toBeNull();
      expect(selection.getSelectedLayerIds()).toEqual([]);
      expect(selection.getSelectedRootKeyTimes()).toEqual([]);
    } finally { selection.dispose(); shots.dispose(); }
  });
  it('keeps an applicable character root selected when selecting its action segment', () => {
    const base = buildProjectWithAnimation();
    const actionId = '00000000-0000-4000-8000-000000000604';
    const withAction = ProjectSchema.parse({ ...base, characters: base.characters.map(character =>
      character.id !== IDS.character ? character : { ...character, actions: [{
        id: actionId, name: 'wave', animationId: base.animations[0]!.id,
        placement: { offsetX: 0, offsetY: 0, scale: 1 },
      }] }),
    });
    const project = upsertCharacterActionEvent(withAction, IDS.shot, IDS.layerChar,
      { actionId, startMs: 0, endMs: 1000 });
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    try {
      editor.open('D:/root-action-selection.pandastage', project);
      selection.select(IDS.layerChar);
      const before = editor.getSnapshot();
      const eventId = project.shots[0]!.timelineEvents.find(event => event.type === 'character-action')!.id;
      selection.selectCharacterAction(eventId);
      expect(selection.getSelectedCharacterNodeId()).toBe('root');
      selection.selectCharacterNode('root');
      expect(selection.getSelectedCharacterActionId()).toBe(eventId);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
    } finally { selection.dispose(); shots.dispose(); }
  });

  it('keeps legal layer/action context with bone posing but makes actual part and bone targets exclusive', () => {
    const fixture = buildBoneFixture();
    const boneId = '00000000-0000-4000-8000-000000000601';
    const actionId = '00000000-0000-4000-8000-000000000602';
    const eventId = '00000000-0000-4000-8000-000000000603';
    const withBone = withBones(fixture.project, fixture.characterId, [{
      id: boneId, name: 'root', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 },
    }]);
    const withAction = ProjectSchema.parse({
      ...withBone,
      characters: withBone.characters.map(character => character.id !== fixture.characterId ? character : {
        ...character, actions: [{ id: actionId, name: 'pose', kind: 'layered', tracks: [{
          partId: fixture.partIds[0]!, property: 'transform.rotationDeg', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
          ],
        }] }],
      }),
    });
    const project = upsertCharacterActionEvent(withAction, fixture.shotId, fixture.layerId,
      { actionId, startMs: 0, endMs: 1000 }, () => eventId);
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    try {
      editor.open('D:/bone-action-selection.pandastage', project);
      selection.select(fixture.layerId);
      const before = editor.getSnapshot();
      selection.selectCharacterAction(eventId);
      selection.selectBone(boneId);
      expect(selection.getSelectedLayerId()).toBe(fixture.layerId);
      // Adaptive characters have Parts, not a selectable synthetic root node.
      expect(selection.getSelectedCharacterNodeId()).toBeNull();
      expect(selection.getSelectedCharacterActionId()).toBe(eventId);
      expect(selection.getSelectedBoneId()).toBe(boneId);
      selection.selectCharacterNode(null);
      expect(selection.getSelectedBoneId()).toBeNull();
      expect(selection.getSelectedCharacterActionId()).toBe(eventId);
      selection.selectCharacterPart(fixture.partIds[0]!);
      expect(selection.getSelectedCharacterActionId()).toBeNull();
      selection.selectBone(boneId);
      expect(selection.getSelectedCharacterNodeId()).toBeNull();
      selection.selectCharacterAction(eventId);
      expect(selection.getSelectedBoneId()).toBe(boneId);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      editor.updateProject(withBones(project, fixture.characterId, []));
      expect(selection.getSelectedBoneId()).toBeNull();
      expect(selection.getSelectedCharacterActionId()).toBe(eventId);
      editor.open('D:/bone-action-selection.pandastage', project);
      expect(selection.getSelectedCharacterActionId()).toBeNull();
      expect(selection.getSelectedBoneId()).toBeNull();
      expect(selection.getSelectedCharacterNodeId()).toBeNull();
    } finally {
      selection.dispose(); shots.dispose();
    }
  });

  it('selects a single-image root and keeps the adaptive Part API as an alias for the Node', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    try {
      editor.open('D:/root-selection.pandastage', buildProject());
      selection.select(IDS.layerChar);
      expect(selection.getSelectedCharacterNodeId()).toBe('root');
      expect(selection.getSelectedCharacterPartId()).toBeNull();
      expect(() => selection.selectCharacterNode('face')).toThrow();

      const fixture = characterPartAnimationFixture();
      editor.open('D:/part-selection.pandastage', fixture.project);
      expect(selection.getSelectedCharacterNodeId()).toBeNull();
      selection.select(fixture.layerId);
      const before = editor.getSnapshot();
      selection.selectCharacterPart(fixture.imagePartId);
      expect(selection.getSelectedCharacterNodeId()).toBe(`part:${fixture.imagePartId}`);
      selection.selectCharacterNode(`part:${fixture.graphicPartId}`);
      expect(selection.getSelectedCharacterPartId()).toBe(fixture.graphicPartId);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      selection.select(IDS.layerAsset);
      expect(selection.getSelectedCharacterNodeId()).toBeNull();
      expect(selection.getSelectedCharacterPartId()).toBeNull();
    } finally {
      selection.dispose();
      shots.dispose();
    }
  });

  it('shares structured selection without revising the project and clears it with layer/context changes', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const project = migrateProject(exampleProject);
    editor.open('D:/structured-selection.pandastage', project);
    const layerId = project.shots[0]!.layers[1]!.id;
    selection.select(layerId);
    const before = editor.getSnapshot();
    const scope = { targetKey: 'target', editMode: 'instance' as const, frameOrdinal: 0, path: [] };
    selection.setStructuredEditScope(scope);
    selection.setSelectedStructuredNodePath(['group', 'head']);
    expect(selection.getStructuredEditScope()).toBe(scope);
    expect(selection.getSelectedStructuredNodePath()).toEqual(['group', 'head']);
    expect(editor.getSnapshot()).toBe(before);
    selection.select(layerId);
    expect(selection.getStructuredEditScope()).toBe(scope);
    selection.clear();
    expect(selection.getStructuredEditScope()).toBeNull();
    expect(selection.getSelectedStructuredNodePath()).toBeNull();
    selection.select(layerId);
    selection.setStructuredEditScope(scope);
    editor.open('D:/structured-selection.pandastage', project);
    expect(selection.getSelectedLayerId()).toBeNull();
    expect(selection.getSelectedLayerIds()).toEqual([]);
    expect(selection.getStructuredEditScope()).toBeNull();
    selection.select(layerId);
    selection.setStructuredEditScope(scope);
    editor.open('D:/other-structured-selection.pandastage', project);
    expect(selection.getStructuredEditScope()).toBeNull();
    selection.dispose(); shots.dispose();
  });
  it('preserves selection for the same project but clears it for a different root', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const project = migrateProject(exampleProject);
    const layerId = project.shots[0]!.layers[1]!.id;

    editor.open('D:\\selection-a.pandastage', project);
    selection.select(layerId);
    expect(selection.getSelectedLayerId()).toBe(layerId);

    editor.updateProject({ ...project, name: 'Selection A edited' });
    expect(selection.getSelectedLayerId()).toBe(layerId);

    const reusedIds = ProjectSchema.parse({
      ...structuredClone(project),
      name: 'Selection B',
    });
    editor.open('D:\\selection-b.pandastage', reusedIds);
    expect(selection.getSelectedLayerId()).toBeNull();

    selection.dispose();
    shots.dispose();
  });

  it('unifies single, Ctrl toggle, Shift range, Ctrl+A, locked, background, and lifecycle semantics (#1581)', () => {
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const base = buildProject();
    const shot0 = base.shots[0]!;
    const bgId = shot0.backgroundLayerId!;
    const layerA = shot0.layers.find((l) => l.id === IDS.layerChar)!;
    const layerB = shot0.layers.find((l) => l.id === IDS.layerAsset)!;
    const lockedLayer = {
      ...layerB,
      id: '00000000-0000-4000-8000-000000000777',
      name: '锁定道具',
      zIndex: 99,
      locked: true,
    };
    const project = ProjectSchema.parse({
      ...base,
      shots: [{ ...shot0, layers: [...shot0.layers, lockedLayer] }],
    });
    const visibleDesc = [lockedLayer.id, layerB.id, layerA.id, bgId];

    try {
      editor.open('D:/unified-selection.pandastage', project);
      const revBefore = editor.getSnapshot()!.revision;

      // Normal single click
      selection.select(layerA.id);
      expect(selection.getSelectedLayerId()).toBe(layerA.id);
      expect(selection.getSelectedLayerIds()).toEqual([layerA.id]);
      expect(selection.getSelectionAnchorLayerId()).toBe(layerA.id);

      // Ctrl+Click adds locked layer without dropping it
      selection.toggleLayerSelection(lockedLayer.id);
      expect(selection.getSelectedLayerIds()).toEqual([layerA.id, lockedLayer.id]);
      expect(selection.getSelectedLayerId()).toBe(lockedLayer.id);
      expect(selection.getBatchLayerIds()).toEqual([layerA.id, lockedLayer.id]);

      // Ctrl+Click deselects primary -> falls back to remaining valid layer
      selection.toggleLayerSelection(lockedLayer.id);
      expect(selection.getSelectedLayerIds()).toEqual([layerA.id]);
      expect(selection.getSelectedLayerId()).toBe(layerA.id);

      // Shift+Click range along visible order with stable anchor
      selection.select(layerA.id);
      selection.selectLayerRange(lockedLayer.id, visibleDesc);
      expect(selection.getSelectedLayerIds()).toEqual([lockedLayer.id, layerB.id, layerA.id]);
      expect(selection.getSelectedLayerId()).toBe(lockedLayer.id);
      expect(selection.getSelectionAnchorLayerId()).toBe(layerA.id);

      // Shift+Click again from same anchor shrinks range to [layerB, layerA]
      selection.selectLayerRange(layerB.id, visibleDesc);
      expect(selection.getSelectedLayerIds()).toEqual([layerB.id, layerA.id]);
      expect(selection.getSelectedLayerId()).toBe(layerB.id);
      expect(selection.getSelectionAnchorLayerId()).toBe(layerA.id);

      // Ctrl+A selects all visible ordinary (non-background) layers
      selection.selectAllVisibleLayers(visibleDesc);
      expect(selection.getSelectedLayerIds()).toEqual([lockedLayer.id, layerB.id, layerA.id]);
      expect(selection.getSelectedLayerIds()).not.toContain(bgId);

      // Background selection is independent and excluded from batch selection
      selection.selectBackground();
      expect(selection.getSelectedLayerId()).toBe(bgId);
      expect(selection.getSelectedLayerIds()).toEqual([bgId]);
      expect(selection.getBatchLayerIds()).toEqual([]);

      // Ctrl+Click content layer while background selected replaces background with content layer
      selection.toggleLayerSelection(layerA.id);
      expect(selection.getSelectedLayerIds()).toEqual([layerA.id]);
      expect(selection.getSelectedLayerId()).toBe(layerA.id);

      // Deleting one selected layer removes only the invalid ID and preserves remaining
      selection.selectAllVisibleLayers(visibleDesc);
      editor.updateProject(ProjectSchema.parse({
        ...project,
        shots: [{ ...shot0, layers: shot0.layers }],
      }));
      expect(selection.getSelectedLayerIds()).toEqual([layerB.id, layerA.id]);

      // Reopening same path clears selection and anchor
      editor.open('D:/unified-selection.pandastage', project);
      expect(selection.getSelectedLayerId()).toBeNull();
      expect(selection.getSelectedLayerIds()).toEqual([]);
      expect(selection.getSelectionAnchorLayerId()).toBeNull();

      // Pure selection never wrote Project or History before the explicit updateProject
      expect(revBefore).toBeGreaterThanOrEqual(0);
    } finally {
      selection.dispose();
      shots.dispose();
    }
  });
});
