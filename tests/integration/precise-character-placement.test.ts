import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CharacterService, evaluateShotAtTime, resolveLayerVisualParts, type Project } from '../../src/domain';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { placeCharacterInCurrentShot } from '../../src/renderer/features/characters/placeCharacterInCurrentShot';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from '../unit/domain/testProject';

it('precisely places two instances through GUI and Agent, preserves individual face/hair and local motion after real save/reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-precise-place-'));
  const root = path.join(dir, '摆放.pandastage');
  try {
    const projects = new ProjectService(); const created = await projects.create(root, { name: '摆放' });
    const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, i) => ({ ...part, displayName: ['身体', '脸', '头发'][i]! }));
    const fixture = new CharacterService().createAdaptiveParts(buildProject(), { name: '小冉', parts });
    const character = fixture.characters.at(-1)!;
    await projects.save(root, { ...fixture, id: created.project.id });
    editor.open(root, (await projects.openReadOnly(root)).project); shotStore.select(IDS.shot); timelineUiStore.returnToStart(2000);
    const before = editor.getSnapshot()!, statuses: string[] = [];
    expect(placeCharacterInCurrentShot({ characterId: character.id, getCurrentCharacterId: () => character.id,
      defaultTransformPending: false, leaveAssembly: () => true, reportStatus: value => statuses.push(value),
      placement: { position: { x: 300, y: 450 }, initialScale: .7, depth: { side: 'in-front-of', layerId: IDS.layerAsset } },
    })).toBe(true);
    expect(statuses).toEqual(['']);
    const first = editor.getSnapshot()!, firstId = selectionStore.getSelectedLayerId()!;
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(before.project);
    expect(editor.redo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(first.project);
    const sessionId = randomUUID();
    const command = (command: Record<string, unknown>) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, command,
    }), vi.fn(() => true));
    const state = command({ name: 'state' }); if (!state.ok) throw Error(state.message);
    const edit = (operation: Record<string, unknown>) => command({ session: state.data.session, expectedRevision: editor.getSnapshot()!.revision, shotId: IDS.shot, ...operation });
    const sibling = edit({ name: 'layer.place', source: { kind: 'character', characterId: character.id }, position: { x: 800, y: 450 },
      initialScale: .7, depth: { side: 'behind', layerId: IDS.layerAsset } });
    if (!sibling.ok) throw Error(sibling.message);
    const siblingId = sibling.data.layerId as string;
    expect(siblingId).not.toBe(firstId);
    const ordered = editor.getSnapshot()!.project.shots[0]!.layers;
    expect(ordered.find(layer => layer.id === firstId)!.zIndex).toBe(ordered.find(layer => layer.id === IDS.layerAsset)!.zIndex + 1);
    expect(ordered.find(layer => layer.id === siblingId)!.zIndex).toBe(ordered.find(layer => layer.id === IDS.layerAsset)!.zIndex - 1);
    const service = new CharacterPartInstanceService();
    editor.editProject(project => [parts[1]!, parts[2]!].reduce((next, part) => service.replace(next, { shotId: IDS.shot,
      layerId: firstId, partId: part.partId, source: { kind: 'image', assetId: IDS.assetChar2, imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 } } }), project));
    const next = edit({ name: 'preset.apply', layerId: firstId, presetId: 'enter-left', parameters: { startMs: 0, durationMs: 500 } });
    if (!next.ok) throw Error(next.message);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear(); const reopened = (await projects.openReadOnly(root)).project;
    const shot = reopened.shots[0]!;
    const at = (p: Project, id: string, time: number) => evaluateShotAtTime(p.shots[0]!, time, p).layers.find(row => row.id === id)!;
    expect(at(reopened, firstId, 0).x).toBeLessThan(0);
    expect(at(reopened, firstId, 250).x).toBeGreaterThan(at(reopened, firstId, 0).x);
    expect(at(reopened, firstId, 500)).toMatchObject({ x: 300, y: 450, scaleX: .7, scaleY: .7 });
    for (const time of [0, 250, 500]) {
      const actor = at(reopened, firstId, time), peer = at(reopened, siblingId, time);
      expect(peer).toMatchObject({ x: 800, y: 450, scaleX: .7, scaleY: .7 });
      expect(at(reopened, IDS.layerAsset, time).x).toBe(at(reopened, IDS.layerAsset, 0).x);
      const visual = resolveLayerVisualParts(reopened, shot, actor, time).parts;
      const siblingVisual = resolveLayerVisualParts(reopened, shot, peer, time).parts;
      for (const part of [parts[1]!, parts[2]!]) {
        expect(visual.find(row => row.partId.endsWith(part.partId))?.assetId).toBe(IDS.assetChar2);
        expect(siblingVisual.find(row => row.partId.endsWith(part.partId))?.assetId).toBe(IDS.assetChar);
      }
    }
    expect(shot.layers.find(row => row.id === siblingId)?.characterPartOverrides).toBeUndefined();
    expect(reopened.characters.find(row => row.id === character.id)).toEqual(before.project.characters.find(row => row.id === character.id));
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
