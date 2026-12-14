import { describe, expect, it } from 'vitest';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  ShotService,
  applyEquivalentMatchCorrection,
  applyProjectRulesToMatchItems,
  buildMatchEquivalenceKey,
  evaluateProjectRules,
  migrateProject,
  partitionExceptionDrivenItems,
  removeProjectRule,
  resolveDefaultPriority,
  resolveImportReuseDefaults,
  updateProjectDefaults,
  upsertProjectRule,
  type EquivalenceMatchItem,
} from '../../src/domain';
import { operationPreferences } from '../../src/renderer/shell/operationPreferences';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { RepeatCommandStore } from '../../src/renderer/stores/repeatCommandStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const RULE_ID_1 = '00000000-0000-4000-8000-000000000901';
const RULE_ID_STALE = '00000000-0000-4000-8000-000000000902';
const MISSING_CHAR_ID = '00000000-0000-4000-8000-000000000999';
const LAYER_ASSET_2 = '00000000-0000-4000-8000-000000000911';

describe('C02 Cut C: Config, Rules, Equivalence Propagation & Repeat Last (U04–U06, Q25–Q33)', () => {
  it('Q25/Q26: resolves 5-level default priority preserving legitimate false/0 and migrates V61 projects cleanly to V62', () => {
    expect(
      resolveDefaultPriority({
        explicit: 0,
        preset: 100,
        projectDefault: 200,
        userPreference: 300,
        productDefault: 400,
      }),
    ).toEqual({ value: 0, source: 'explicit' });

    expect(
      resolveDefaultPriority({
        projectDefault: false,
        userPreference: true,
        productDefault: true,
      }),
    ).toEqual({ value: false, source: 'projectDefault' });

    expect(
      resolveDefaultPriority({
        userPreference: 6000,
        productDefault: 4000,
      }),
    ).toEqual({ value: 6000, source: 'userPreference' });

    // Local preference storage round-trip
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
    };
    operationPreferences.writePatch({ shotDurationMs: 6500, importReuseIdenticalAssets: true }, storage);
    expect(operationPreferences.read(storage)).toEqual({
      shotDurationMs: 6500,
      importReuseIdenticalAssets: true,
    });

    // V61 legacy project migrates seamlessly to V62
    const current = buildProject();
    const v61Raw = { ...current, schemaVersion: 61 };
    const migrated = migrateProject(v61Raw);
    expect(migrated.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(migrated.shots).toHaveLength(current.shots.length);

    const withDefaults = updateProjectDefaults(migrated, {
      shotDurationMs: 5000,
      importReuseIdenticalAssets: true,
    });
    expect(withDefaults.projectDefaults?.shotDurationMs).toBe(5000);
  });

  it('Q27: pre-fills verified compatible import reuse while keeping ambiguity & independent copy explicit', () => {
    const plan = resolveImportReuseDefaults(
      [
        { kind: 'character', sourceId: 'src-1', compatibleTargetIds: ['dst-1'] },
        { kind: 'character', sourceId: 'src-ambig', compatibleTargetIds: ['dst-a', 'dst-b'] },
        { kind: 'animation', sourceId: 'src-force-copy', compatibleTargetIds: ['dst-anim'] },
      ],
      {
        preferReuseIdenticalAssets: true,
        preferReuseCompatibleDefinitions: true,
        forceIndependentCopyIds: ['src-force-copy'],
      },
    );
    expect(plan.reuseIdenticalAssets).toBe(true);
    expect(plan.reuseDefinitions).toEqual([
      { kind: 'character', sourceId: 'src-1', targetId: 'dst-1' },
    ]);
    expect(plan.ambiguousSourceIds).toEqual(['src-ambig']);
  });

  it('U05/Q28/Q29/Q30: propagates equivalent corrections while preserving local exceptions, role separation & project rules', () => {
    let project = buildProject();
    project = upsertProjectRule(project, {
      id: RULE_ID_1,
      kind: 'character-alias',
      matchText: '小熊猫',
      targetKind: 'character',
      targetId: IDS.character,
    });
    project = upsertProjectRule(project, {
      id: RULE_ID_STALE,
      kind: 'character-alias',
      matchText: '旧角色',
      targetKind: 'character',
      targetId: MISSING_CHAR_ID,
    });

    const ruleStatus = evaluateProjectRules(project);
    expect(ruleStatus.find((r) => r.rule.id === RULE_ID_1)?.status).toBe('valid');
    expect(ruleStatus.find((r) => r.rule.id === RULE_ID_STALE)?.status).toBe('stale-target');

    const items: EquivalenceMatchItem[] = [
      {
        itemId: 'shot1-char',
        role: 'character',
        rawName: '主角',
        eligibleTargetIds: [IDS.character, 'other-char'],
        status: 'ambiguous',
      },
      {
        itemId: 'shot2-char',
        role: 'character',
        rawName: '主角',
        eligibleTargetIds: [IDS.character, 'other-char'],
        status: 'ambiguous',
      },
      {
        // Local exception on shot3 must NOT be overwritten by propagation!
        itemId: 'shot3-char-exception',
        role: 'character',
        rawName: '主角',
        eligibleTargetIds: [IDS.character, 'other-char'],
        status: 'matched',
        resolvedTargetId: 'other-char',
        localException: true,
      },
      {
        // Same rawName but different role ('prop') must NEVER be equivalent to character!
        itemId: 'shot1-prop-same-name',
        role: 'prop',
        rawName: '主角',
        eligibleTargetIds: [IDS.character, 'other-char'],
        status: 'ambiguous',
      },
      {
        itemId: 'shot4-alias',
        role: 'character',
        rawName: '小熊猫',
        eligibleTargetIds: [IDS.character],
        status: 'missing',
      },
      {
        itemId: 'shot5-stale',
        role: 'character',
        rawName: '旧角色',
        eligibleTargetIds: [IDS.character],
        status: 'missing',
      },
    ];

    expect(buildMatchEquivalenceKey(items[0]!)).toBe(buildMatchEquivalenceKey(items[1]!));
    expect(buildMatchEquivalenceKey(items[0]!)).not.toBe(buildMatchEquivalenceKey(items[3]!));

    // Apply project rules first
    const ruled = applyProjectRulesToMatchItems(project, items);
    expect(ruled.find((i) => i.itemId === 'shot4-alias')?.resolvedTargetId).toBe(IDS.character);
    expect(ruled.find((i) => i.itemId === 'shot5-stale')?.staleRuleReason).toBeTruthy();

    // Correct shot1-char once -> propagates to shot2-char, preserves shot3 localException & leaves prop untouched!
    const corrected = applyEquivalentMatchCorrection(ruled, 'shot1-char', {
      kind: 'target',
      targetId: IDS.character,
    });
    expect(corrected.propagatedItemIds).toEqual(['shot2-char']);
    expect(corrected.preservedExceptionIds).toEqual(['shot3-char-exception']);
    expect(corrected.items.find((i) => i.itemId === 'shot2-char')?.resolvedTargetId).toBe(IDS.character);
    expect(corrected.items.find((i) => i.itemId === 'shot3-char-exception')?.resolvedTargetId).toBe('other-char');
    expect(corrected.items.find((i) => i.itemId === 'shot1-prop-same-name')?.status).toBe('ambiguous');

    const partition = partitionExceptionDrivenItems(corrected.items);
    expect(partition.exceptions.map((i) => i.itemId)).toEqual([
      'shot1-prop-same-name',
      'shot5-stale',
    ]);

    // Remove rule cleanly
    const afterRemove = removeProjectRule(project, RULE_ID_STALE);
    expect(afterRemove.projectRules).toHaveLength(1);
  });

  it('U04/Q31: Repeat Last applies previous command semantics to a new selection independently from Redo', () => {
    const base = buildProject();
    const assetLayer = base.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const project = ProjectSchema.parse({
      ...base,
      shots: [
        {
          ...base.shots[0]!,
          layers: [
            ...base.shots[0]!.layers,
            { ...assetLayer, id: LAYER_ASSET_2, name: 'Second Prop', x: 300, opacity: 1, zIndex: 10 },
          ],
        },
      ],
    });

    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    const repeat = new RepeatCommandStore(editor, shots, selection);

    try {
      editor.open('D:/u04.pandastage', project);
      // Record command from first selection
      repeat.record({
        kind: 'batch-property',
        label: '修改透明度为 50%',
        patch: { opacity: { mode: 'absolute', value: 0.5 } },
      });

      // Switch to a DIFFERENT selection and repeat without re-entering parameters!
      selection.setSelectedLayerIds([LAYER_ASSET_2]);
      const res = repeat.repeatOnCurrentSelection();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.appliedCount).toBe(1);
      }
      expect(editor.history.getSnapshot().undoCount).toBe(1);
      const updated = editor.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === LAYER_ASSET_2)!;
      expect(updated.opacity).toBeCloseTo(0.5, 5);

      // Opening another project clears stale session repeat command
      editor.open('D:/another.pandastage', project);
      expect(repeat.getLastCommand()).toBeNull();
    } finally {
      repeat.dispose();
      selection.dispose();
      shots.dispose();
    }
  });
});
