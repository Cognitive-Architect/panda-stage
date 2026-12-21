import { describe, expect, it } from 'vitest';
import { migrateProject, ShotService, type Project } from '../../src/domain';
import { editShotApproval, approvedShotIds, shotApproval } from '../../src/domain/services/ShotFinalService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { extractSharedSceneFromShot, updateSharedSceneMember } from '../../src/domain/services/SharedSceneService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function open(project: Project = buildProject()) {
  const store = new EditorProjectStore();
  store.open('D:/Animation.pandastage', migrateProject({ ...project, schemaVersion: 63 }));
  const current = () => store.getSnapshot()!;
  store.editProject(p => editShotApproval(p, IDS.shot, 'finalize'));
  return { store, current, read: () => current().project };
}

describe('approved shots', () => {
  it('allows review ink on approved frames but still protects the approved performance', () => {
    const { store, read } = open();
    const draw = (p: Project) => editReviewMarks(p, IDS.shot, { action: 'add', timeMs: 125,
      layerId: IDS.layerAsset, tool: 'arrow', points: [{ x: 50, y: 50 }, { x: 150, y: 170 }] });
    store.editProject(draw);
    expect(read().shots[0]!.reviewMarks).toHaveLength(1);
    expect(shotApproval(read(), IDS.shot)).toMatchObject({ status: 'approved', changed: [] });
    expect(() => store.editProject(p => ({ ...p, shots: draw(p).shots.map(s => ({ ...s,
      layers: s.layers.map(l => l.id === IDS.layerAsset ? { ...l, x: 100 } : l) })) }))).toThrow(/解除定稿/);
    expect(store.undo()).toBe(true);
    expect(read().shots[0]!.reviewMarks).toBeUndefined();
  });

  it('preserves a V64 approval when upgrading to the combined project format', () => {
    const { read } = open();
    const restored = migrateProject({ ...read(), schemaVersion: 64 });
    expect(restored.shotFinals).toEqual(read().shotFinals);
    expect(shotApproval(restored, IDS.shot)?.status).toBe('approved');
  });

  it('protects edits, takes and removal without freezing other shots or adding history for a failed edit', () => {
    const { current, store, read } = open();
    expect(shotApproval(read(), IDS.shot)).toEqual({ status: 'approved', changed: [] });
    const approved = current();
    const rename = (p: Project) => ({ ...p, shots: p.shots.map(s => ({ ...s, name: '改名' })) });
    expect(() => store.editProject(rename)).toThrow(/解除定稿/);
    expect(() => editShotTake(read(), IDS.shot, { kind: 'fork', name: '另一个版本' })).toThrow(/解除定稿/);
    expect(() => new ShotService().remove(read(), IDS.shot)).toThrow(/解除定稿/);
    expect(current()).toBe(approved);
    store.editProject(p => new ShotService().duplicate(p, IDS.shot));
    const copy = read().shots[1]!;
    store.editProject(p => ({ ...p, shots: p.shots.map(s => s.id === copy.id ? { ...s, name: '改副本' } : s) }));
    expect(read().shots[1]!.name).toBe('改副本');
    expect(approvedShotIds(read())).toEqual(new Set([IDS.shot]));
    store.editProject(p => editShotApproval(p, IDS.shot, 'unlock'));
    expect(read().shotFinals).toBeUndefined();
    store.editProject(rename);
    expect(store.undo() && store.undo()).toBe(true);
    expect(shotApproval(read(), IDS.shot)?.status).toBe('approved');
  });

  it('requires review after a shared dependency changes, including after a file round trip', () => {
    const { read, store } = open();
    store.editProject(p => ({ ...p, name: '新片名' }));
    expect(shotApproval(read(), IDS.shot)?.status).toBe('approved');
    const project = structuredClone(read());
    project.assets.find(a => a.id === IDS.assetBg)!.sha256 = 'a'.repeat(64);
    project.characters[0]!.name += ' 新造型';
    store.updateProject(project);
    const restored = migrateProject(JSON.parse(JSON.stringify(read())));
    expect(shotApproval(restored, IDS.shot)).toEqual({ status: 'review', changed: ['assets', 'cast'] });
    expect(approvedShotIds(restored).size).toBe(0);
    expect(() => store.editProject(p => new ShotService().remove(p, IDS.shot))).toThrow(/解除定稿/);
    store.editProject(p => editShotApproval(p, IDS.shot, 'finalize'));
    expect(shotApproval(read(), IDS.shot)?.status).toBe('approved');
    store.undo();
    expect(shotApproval(read(), IDS.shot)?.status).toBe('review');
    store.undo();
    expect(shotApproval(read(), IDS.shot)?.status).toBe('approved');
  });

  it('allows a shared scene to propagate, never a hidden local edit in the same transaction', () => {
    const linked = extractSharedSceneFromShot(buildProject(), IDS.shot, {
      name: '教室', layerIds: [IDS.layerBg, IDS.layerAsset], linkSourceShot: true,
    });
    const { read, store } = open(linked.project);
    const desk = linked.sharedScene.members.find(m => m.role === 'prop')!;
    const change = updateSharedSceneMember(read(), linked.sharedScene.id, desk.memberId, { x: 333 });
    const bad = structuredClone(change.project);
    bad.shots[0]!.name = '顺手改名';
    expect(() => store.updateProject(bad)).toThrow(/解除定稿/);
    store.updateProject(change.project);
    expect(shotApproval(read(), IDS.shot)).toEqual({ status: 'review', changed: ['shot', 'scene'] });
  });
});
