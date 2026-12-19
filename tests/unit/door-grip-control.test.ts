// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DoorGripControl } from '../../src/renderer/features/properties/DoorGripControl';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import type { Layer, Project } from '../../src/domain';

it('enables door handoff after adding the first hinge and grip without remounting the inspector', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rootNode = document.body.appendChild(document.createElement('div'));
  const root = createRoot(rootNode);
  const fixture = buildLegPairFixture();
  const { project, shotId, layerId, characterId } = fixture;
  const shot = project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id !== layerId)!;
  const door = { ...prop, id: 'door', name: '门', contactMarks: [] };
  const cast = project.characters.map(row => row.id === characterId && row.mode === 'adaptive-parts' ? {
    ...row, bones: row.bones?.map(bone => bone.id === LEG_PAIR_BONE_IDS.leftFoot ? { ...bone, semanticSlot: 'hand.L' as const } : bone),
  } : row);
  const render = (layer: Layer) => {
    const editedShot = { ...shot, layers: [...shot.layers, layer], timelineEvents: [
      { type: 'character-action' as const, id: 'action', layerId, actionId: 'test-action', startMs: 0, endMs: shot.durationMs },
    ] };
    const editedProject: Project = { ...project, characters: cast, shots: project.shots.map(row => row.id === shotId ? editedShot : row) };
    return act(async () => root.render(createElement(DoorGripControl, { snapshot: { project: editedProject,
      projectRoot: '/tmp/door', dirty: true, revision: layer.contactMarks?.length ?? 0 }, shot: editedShot, layer, suspended: false })));
  };
  try {
    await render(door);
    expect(rootNode.textContent).not.toContain('检查交接');
    await render({ ...door, contactMarks: [
      { id: 'hinge', kind: 'hinge', name: '门轴', start: { x: 0, y: 0 } },
      { id: 'grip', kind: 'grip', name: '门把', start: { x: 1, y: 1 } },
    ] });
    const choose = async (label: string, value: string) => {
      const select = [...rootNode.querySelectorAll('label')].find(row => row.firstChild?.textContent === label)!.querySelector('select')!;
      await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    await choose('拉门角色', layerId);
    await choose('手部末端', LEG_PAIR_BONE_IDS.leftFoot);
    expect([...rootNode.querySelectorAll('button')].find(button => button.textContent === '检查交接')?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    rootNode.remove();
    vi.unstubAllGlobals();
  }
});
