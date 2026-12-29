import { describe, expect, it } from 'vitest';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { scanAssetReferences, indexProjectAssetReferences } from '../../src/domain/validators/referenceScanner';
import { migrateProject, ProjectSchema, ShotService } from '../../src/domain';
import { editShotTake, listShotTakes } from '../../src/domain/services/ShotTakeService';
import { shotAudition, shotAuditionNotes } from '../../src/domain/scene/shotAudition';
import { type ShotTakeAction } from '../../src/domain/models/shotTake';
import { buildProject, IDS } from './domain/testProject';

function setup() {
  const store = new EditorProjectStore();
  store.open('C:/film.pandastage', migrateProject({ ...buildProject(), schemaVersion: 62 }));
  const read = () => store.getSnapshot()!.project;
  const edit = (action: ShotTakeAction) => store.updateProject(editShotTake(read(), IDS.shot, action));
  const layer = (project = read()) => project.shots[0]!.layers.find(item => item.id === IDS.layerChar)!;
  const move = (x: number) => {
    const next = structuredClone(read());
    layer(next).x = x;
    store.updateProject(next);
  };
  return { store, read, edit, move, layer };
}

describe('named Shot takes', () => {
  it('distinguishes a moved backdrop from changes to actor placement under a shared camera', () => {
    const project = setup().read();
    const a = project.shots[0]!;
    const b = structuredClone(a);
    const background = b.layers.find(l => l.id === b.backgroundLayerId)!;
    background.x += 20;
    background.scaleX *= 0.85;
    expect(shotAuditionNotes(a, b, project.fps).changed).toEqual(['布景']);
    b.layers.find(l => l.id === IDS.layerChar)!.flipX = true;
    expect(shotAuditionNotes(a, b, project.fps).changed).toEqual(['布景', '站位与朝向']);
  });

  it('rehearses a locked alternate with a shared real opening camera without switching takes or writing history', () => {
    const { store, read, edit, move, layer } = setup();
    const original = layer().x;
    edit({ kind: 'fork', name: '远处' });
    move(original + 64);
    const live = structuredClone(read());
    layer(live).locked = true;
    live.shots[0]!.camera = { mode: 'manual', keys: [
      { centerX: 920, centerY: 500, zoom: 2, rotationDeg: 0, timeMs: 0, interpolationToNext: 'linear' },
    ] };
    store.updateProject(live);
    const before = store.getSnapshot();
    const set = read().shotTakes![0]!;
    const audition = shotAudition(read(), IDS.shot, { kind: 'take', id: set.takes[0]!.id })!;
    expect(audition.a.trial.camera).toMatchObject({ centerX: 920, zoom: 2 });
    expect(audition.b.trial.camera).toEqual(audition.a.trial.camera);
    expect(layer(audition.b.project).x).toBe(original);
    expect(layer().x).toBe(original + 64);
    expect(shotAuditionNotes(audition.a.shot, audition.b.shot, live.fps).changed).toEqual(['站位与朝向', '镜头']);
    expect(shotAudition(read(), IDS.shot, { kind: 'take', id: set.activeId })).toBeUndefined();
    expect(shotAudition(read(), IDS.shot, { kind: 'shot', id: IDS.shot })).toBeUndefined();
    expect(store.getSnapshot()).toBe(before);
    expect(store.undo()).toBe(true);
    expect(layer().locked).toBe(false);
  });
  it('shares unmodified content and preserves all three live performances through undo and a file round-trip', () => {
    const { store, read, edit, move, layer } = setup();
    const original = layer().x;
    expect(read().shotTakes).toBeUndefined();
    edit({ kind: 'fork', name: '后跳' });
    move(original + 64);
    edit({ kind: 'fork', name: '前扑' });
    move(original - 56);
    const [a, b, c] = listShotTakes(read(), IDS.shot)!;
    expect(a?.active).toBe(false);
    expect(c?.active).toBe(true);
    const set = read().shotTakes![0]!;
    expect(set.takes.map(t => t.overrides.length)).toEqual([1, 1, 0]);
    expect(set.takes[0]!.overrides[0]!.value).toBe(original);
    edit({ kind: 'switch', takeId: b!.id });
    expect(layer().x).toBe(original + 64);
    expect(store.undo()).toBe(true);
    expect(layer().x).toBe(original - 56);
    expect(store.redo()).toBe(true);
    expect(layer().x).toBe(original + 64);
    const data = JSON.stringify(read());
    store.open('C:/episode.pandastage', migrateProject(JSON.parse(data)));
    edit({ kind: 'switch', takeId: a!.id });
    expect(layer().x).toBe(original);
    edit({ kind: 'rename', takeId: a!.id, name: '愣住' });
    const revision = store.getSnapshot()!.revision;
    edit({ kind: 'switch', takeId: a!.id });
    expect(store.getSnapshot()!.revision).toBe(revision);
    edit({ kind: 'switch', takeId: c!.id });
    expect(layer().x).toBe(original - 56);
    edit({ kind: 'delete', takeId: b!.id, confirm: true });
    expect(listShotTakes(read(), IDS.shot)?.map(item => item.name)).toEqual(['愣住', '前扑']);
    expect(() => edit({ kind: 'delete', takeId: c!.id, confirm: true })).toThrow(/保留/);
  });

  it('retains the asset owned by an inactive take, without adding it to the active timeline', () => {
    const { store, edit, read } = setup();
    edit({ kind: 'fork', name: '新布景' });
    const next = structuredClone(read());
    for (const layer of next.shots[0]!.layers) {
      if (layer.source.kind === 'asset' && layer.source.assetId === IDS.assetBg) layer.source.assetId = IDS.assetChar2;
    }
    store.updateProject(next);
    const retained = scanAssetReferences(read(), IDS.assetBg);
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.every(item => item.path.startsWith('shotTakes[0].takes[0]'))).toBe(true);
    expect(indexProjectAssetReferences(read()).get(IDS.assetBg)).toEqual(retained);
    edit({ kind: 'delete', takeId: read().shotTakes![0]!.takes[0]!.id, confirm: true });
    expect(scanAssetReferences(read(), IDS.assetBg)).toEqual([]);
  });

  it('keeps a new take local and refuses an invalid or locked replacement without touching content', () => {
    const { store, edit, read, layer, move } = setup();
    edit({ kind: 'fork', name: '跳' });
    expect(() => edit({ kind: 'fork', name: '跳' })).toThrow(/同名/);
    const set = read().shotTakes![0]!;
    const active = set.activeId;
    const original = set.takes[0]!.id;
    move(layer().x + 90);
    const next = structuredClone(read());
    layer(next).locked = true;
    store.updateProject(next);
    expect(() => edit({ kind: 'switch', takeId: original })).toThrow(/锁定/);
    expect(read().shotTakes![0]!.activeId).toBe(active);
    const bad = structuredClone(read());
    bad.shotTakes![0]!.takes[0]!.overrides.push({ path: [{ field: '__proto__' }], value: 5 });
    expect(ProjectSchema.safeParse(bad).success).toBe(false);
    expect(new ShotService().remove(read(), IDS.shot).shotTakes).toBeUndefined();
  });
});
