import { expect, it } from 'vitest';
import { LayerService } from '../../src/domain/services/LayerService';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import { buildProject, IDS } from './domain/testProject';
import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { ProjectSchema } from '../../src/domain/models/project';
import { evaluateLayerEffectStack } from '../../src/domain/layer-effect-stack';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

it('keeps repeated effects, reorder/copy independence, private eased keys and the legacy authoring command', () => {
  const before = new LayerService().setVisualEffects(buildProject(), IDS.shot, IDS.layerAsset,
    { ...defaultLayerVisualEffects, blur: 2, outline: { radius: 2, color: '#113355' } });
  const editor = new EditorProjectStore();
  editor.open('effect-stack', before);
  let current = before;
  for (const settings of [
    { kind: 'glow', radius: 4, color: '#aa1166' },
    { kind: 'grade', hue: 40, saturation: 1.2, brightness: 1, contrast: 1 },
    { kind: 'glow', radius: 10, color: '#55aaff' },
  ] as const) current = editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], { kind: 'add', settings }));
  const stack = (project: typeof current, id: string = IDS.layerAsset) =>
    project.shots[0]!.layers.find(layer => layer.id === id)!.effectStack!;
  const [first, grade, second] = stack(current);
  const keyed = editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    kind: 'key.set', effectId: second!.id, key: { property: 'radius', timeMs: 500, value: 14, interpolation: 'ease-in' },
  }));
  const keyedTwice = editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    kind: 'key.set', effectId: second!.id, key: { property: 'radius', timeMs: 1500, value: 22, interpolation: 'linear' },
  }));
  expect(stack(keyed)[0]?.keys).toBeUndefined();
  expect(stack(keyedTwice)[2]?.keys?.map(row => row.value)).toEqual([14, 22]);
  const swapped = editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    kind: 'order', effectIds: [second!.id, grade!.id, first!.id],
  }));
  const baked = ProjectSchema.parse(JSON.parse(JSON.stringify(swapped)));
  expect(stack(baked).map(row => row.id)).toEqual([second!.id, grade!.id, first!.id]);
  const formal = evaluateExportShotAtTime(baked, baked.shots[0]!, 1000).layers.find(row => row.id === IDS.layerAsset)?.effectStack;
  expect(formal?.[0]).toMatchObject({ id: second!.id, settings: { kind: 'glow', radius: 16 } });
  expect(formal?.at(-1)?.settings).toMatchObject({ radius: 4 });
  expect(editor.undo()).toBe(true);
  expect(stack(editor.getSnapshot()!.project)[0]?.id).toBe(first!.id);

  const copied = editLayerEffectStack(baked, IDS.shot, [IDS.layerAsset, IDS.layerChar], {
    kind: 'copy', sourceLayerId: IDS.layerAsset, effectIds: [second!.id],
  });
  const clone = stack(copied, IDS.layerChar).at(-1)!;
  expect(clone.id).not.toBe(second!.id);
  const changed = editLayerEffectStack(copied, IDS.shot, [IDS.layerChar], { kind: 'enable', effectIds: [clone.id], enabled: false });
  expect(evaluateLayerEffectStack(stack(changed, IDS.layerChar), 1000)).toBeUndefined();
  expect(evaluateLayerEffectStack(stack(changed), 1000)?.[0]?.id).toBe(second!.id);

  const oldCommand = new LayerService().setVisualEffects(baked, IDS.shot, IDS.layerAsset,
    { ...defaultLayerVisualEffects, blur: 3 });
  expect(stack(oldCommand)).toEqual(stack(baked));
  expect(oldCommand.shots[0]?.layers.find(layer => layer.id === IDS.layerAsset)?.visualEffects?.blur).toBe(3);
});

it('switches discrete effect parameters at the key time without mutating a neighboring effect', () => {
  const one = { id: '32220000-0000-4000-8000-000000000001', enabled: true, settings: { kind: 'blend' as const, mode: 'multiply' as const, strength: 1 },
    keys: [{ property: 'mode', timeMs: 700, value: 'screen' as const, interpolation: 'linear' as const }] };
  const two = { ...one, id: '32220000-0000-4000-8000-000000000002', keys: undefined };
  expect(evaluateLayerEffectStack([one, two], 699)?.[0]?.settings).toMatchObject({ mode: 'multiply' });
  expect(evaluateLayerEffectStack([one, two], 700)?.map(row => row.settings)).toMatchObject([{ mode: 'screen' }, { mode: 'multiply' }]);
});
