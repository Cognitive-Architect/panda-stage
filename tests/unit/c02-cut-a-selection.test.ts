import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  ShotService,
  collectScopedLayerTargets,
  computeMarqueeIntersectingLayerIds,
  layerSourceIdentityKey,
  resolveSemanticLayerIdsInShot,
  type Layer,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const SHOT_2_ID = '00000000-0000-4000-8000-000000000702';
const LAYER_BG_SHOT2 = '00000000-0000-4000-8000-000000000710';
const LAYER_CHAR_2 = '00000000-0000-4000-8000-000000000711';
const LAYER_CHAR_SHOT2 = '00000000-0000-4000-8000-000000000712';
const LAYER_LOCKED_CHAR_SHOT2 = '00000000-0000-4000-8000-000000000713';
const LAYER_CHILD_STATIC = '00000000-0000-4000-8000-000000000714';
const LAYER_CHILD_DYNAMIC = '00000000-0000-4000-8000-000000000715';
const LAYER_SAME_NAME_DIFFERENT_SOURCE = '00000000-0000-4000-8000-000000000716';

function buildMultiShotSelectionProject() {
  const base = buildProject();
  const shot1 = base.shots[0]!;
  const charLayer = shot1.layers.find((layer) => layer.id === IDS.layerChar)!;
  const assetLayer = shot1.layers.find((layer) => layer.id === IDS.layerAsset)!;

  const extraShot1Layers: Layer[] = [
    {
      ...charLayer,
      id: LAYER_CHAR_2,
      name: 'Hero Copy With Different Name',
      x: 500,
      zIndex: 10,
    },
    {
      ...assetLayer,
      id: LAYER_SAME_NAME_DIFFERENT_SOURCE,
      name: charLayer.name, // Same display name as charLayer, different source!
      x: 620,
      zIndex: 11,
    },
    {
      ...assetLayer,
      id: LAYER_CHILD_STATIC,
      name: 'Static Child',
      parentLayerId: IDS.layerChar,
      x: 700,
      zIndex: 12,
    },
    {
      ...assetLayer,
      id: LAYER_CHILD_DYNAMIC,
      name: 'Dynamic Handoff Child',
      parentLayerId: IDS.layerAsset,
      parentKeys: [
        { timeMs: 0, parentLayerId: IDS.layerAsset },
        { timeMs: 1000, parentLayerId: IDS.layerChar },
      ],
      x: 800,
      zIndex: 13,
    },
  ];

  const bgLayer = shot1.layers.find((layer) => layer.id === shot1.backgroundLayerId)!;
  const shot2 = {
    ...shot1,
    id: SHOT_2_ID,
    name: 'Shot 2',
    layers: [
      {
        ...bgLayer,
        id: LAYER_BG_SHOT2,
        name: 'Shot 2 BG',
        zIndex: 0,
      },
      {
        ...charLayer,
        id: LAYER_CHAR_SHOT2,
        name: 'Hero in Shot 2',
        zIndex: 1,
      },
      {
        ...charLayer,
        id: LAYER_LOCKED_CHAR_SHOT2,
        name: 'Locked Hero in Shot 2',
        locked: true,
        zIndex: 2,
      },
    ],
    backgroundLayerId: LAYER_BG_SHOT2,
  };

  return ProjectSchema.parse({
    ...base,
    shots: [
      { ...shot1, layers: [...shot1.layers, ...extraShot1Layers] },
      shot2,
    ],
  });
}

describe('C02 Cut A: Semantic Selection, Scoped Targets & Unified Selection', () => {
  it('Q11: selects same-source / same-character strictly by formal ID, never by display name', () => {
    const project = buildMultiShotSelectionProject();
    const shot1 = project.shots[0]!;

    expect(layerSourceIdentityKey(shot1.layers.find((l) => l.id === IDS.layerChar)!)).toBe(
      `character:${IDS.character}`,
    );

    const sameSource = resolveSemanticLayerIdsInShot(shot1, [IDS.layerChar], 'same-source');
    expect(sameSource).toEqual([IDS.layerChar, LAYER_CHAR_2]);
    // Must NOT include the asset layer that shares the exact same display name!
    expect(sameSource).not.toContain(LAYER_SAME_NAME_DIFFERENT_SOURCE);

    const sameKind = resolveSemanticLayerIdsInShot(shot1, [IDS.layerChar], 'same-kind');
    expect(sameKind).toEqual([IDS.layerChar, LAYER_CHAR_2]);
  });

  it('Q11: explicitly distinguishes static vs effective-at-time parent/children relationships', () => {
    const project = buildMultiShotSelectionProject();
    const shot1 = project.shots[0]!;

    // Static children of IDS.layerChar: only LAYER_CHILD_STATIC
    expect(
      resolveSemanticLayerIdsInShot(shot1, [IDS.layerChar], 'children', {
        parentMode: 'static',
      }),
    ).toEqual([LAYER_CHILD_STATIC]);

    // At t=500ms, LAYER_CHILD_DYNAMIC is still parented to IDS.layerAsset
    expect(
      resolveSemanticLayerIdsInShot(shot1, [IDS.layerChar], 'children', {
        parentMode: 'effective-at-time',
        timeMs: 500,
      }),
    ).toEqual([LAYER_CHILD_STATIC]);

    // At t=1200ms, LAYER_CHILD_DYNAMIC has handed off to IDS.layerChar
    expect(
      resolveSemanticLayerIdsInShot(shot1, [IDS.layerChar], 'children', {
        parentMode: 'effective-at-time',
        timeMs: 1200,
      }),
    ).toEqual([LAYER_CHILD_STATIC, LAYER_CHILD_DYNAMIC]);
  });

  it('Q12/Q15: collects explicit cross-shot targets with locked/incompatible classification', () => {
    const project = buildMultiShotSelectionProject();

    const plan = collectScopedLayerTargets(project, {
      scope: { kind: 'project' },
      seedTargets: [{ shotId: IDS.shot, layerId: IDS.layerChar }],
      semantic: 'same-source',
    });

    expect(plan.targets).toHaveLength(4);
    expect(plan.eligibleTargets).toEqual([
      { shotId: IDS.shot, layerId: IDS.layerChar },
      { shotId: IDS.shot, layerId: LAYER_CHAR_2 },
      { shotId: SHOT_2_ID, layerId: LAYER_CHAR_SHOT2 },
    ]);
    expect(plan.skippedLocked).toEqual([
      { shotId: SHOT_2_ID, layerId: LAYER_LOCKED_CHAR_SHOT2 },
    ]);
    expect(plan.shotCount).toBe(2);

    // Scoped to selected-shots (only shot 2)
    const shot2Only = collectScopedLayerTargets(project, {
      scope: { kind: 'selected-shots', shotIds: [SHOT_2_ID] },
      seedTargets: [{ shotId: IDS.shot, layerId: IDS.layerChar }],
      semantic: 'same-character',
    });
    expect(shot2Only.eligibleTargets).toEqual([
      { shotId: SHOT_2_ID, layerId: LAYER_CHAR_SHOT2 },
    ]);
    expect(shot2Only.skippedLocked).toEqual([
      { shotId: SHOT_2_ID, layerId: LAYER_LOCKED_CHAR_SHOT2 },
    ]);
  });

  it('Q10/Q13: supports active reference switching without losing multi-selection and marquee selection', () => {
    const project = buildMultiShotSelectionProject();
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);

    try {
      editor.open('D:/cut-a.pandastage', project);
      selection.select(IDS.layerChar);
      const matched = selection.selectSemantic('same-source');
      expect(matched).toEqual([IDS.layerChar, LAYER_CHAR_2]);
      expect(selection.getSelectedLayerId()).toBe(IDS.layerChar);

      // Q13: switch active reference without losing selection set
      expect(selection.setActiveLayer(LAYER_CHAR_2)).toBe(true);
      expect(selection.getSelectedLayerId()).toBe(LAYER_CHAR_2);
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerChar, LAYER_CHAR_2]);

      expect(selection.cycleActiveLayer(1)).toBe(IDS.layerChar);
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerChar, LAYER_CHAR_2]);

      // Q10: marquee geometry + store integration
      const hits = computeMarqueeIntersectingLayerIds(
        [
          {
            layerId: IDS.layerBg,
            isBackground: true,
            visible: true,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          },
          {
            layerId: IDS.layerAsset,
            isBackground: false,
            visible: true,
            bounds: { x: 100, y: 100, width: 100, height: 100 },
          },
          {
            layerId: LAYER_CHAR_2,
            isBackground: false,
            visible: true,
            bounds: { x: 150, y: 150, width: 100, height: 100 },
          },
          {
            layerId: LAYER_CHILD_STATIC,
            isBackground: false,
            visible: false,
            bounds: { x: 150, y: 150, width: 100, height: 100 },
          },
        ],
        { x: 120, y: 120, width: 80, height: 80 },
      );
      expect(hits).toEqual([IDS.layerAsset, LAYER_CHAR_2]);

      selection.selectMarqueeLayers(hits, 'replace');
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerAsset, LAYER_CHAR_2]);

      selection.selectMarqueeLayers([IDS.layerChar], 'add');
      expect(selection.getSelectedLayerIds()).toEqual([
        IDS.layerAsset,
        LAYER_CHAR_2,
        IDS.layerChar,
      ]);

      selection.selectMarqueeLayers([LAYER_CHAR_2], 'toggle');
      expect(selection.getSelectedLayerIds()).toEqual([IDS.layerAsset, IDS.layerChar]);
    } finally {
      selection.dispose();
      shots.dispose();
    }
  });
});
