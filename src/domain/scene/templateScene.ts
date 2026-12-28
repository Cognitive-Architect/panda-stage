import { PROJECT_HEIGHT, PROJECT_WIDTH } from '../constants';
import { applyStandingPlacement } from '../layout';
import { ProjectSchema, type Layer, type Project, type Shot, type ShotTemplate } from '../models';
import { planCharacterAppearance } from '../services/CharacterAppearanceService';
import { LayerService } from '../services/LayerService';
import { ShotService } from '../services/ShotService';
import type { SceneDraftBlock } from './sceneInput';
import type { AutoScenePlanIssue, PlannedSceneBlock, PlannedSceneCastItem, PlannedScenePropItem, SceneBlockOverrides } from './scenePlanner';
import {
  normalizeSceneResourceName, resolveBackgroundMatch, resolveCharacterMatch, resolvePropMatch,
  type SceneBackgroundRef, type ScenePropRef,
} from './sceneResolver';

function assetRef(layer: Layer | undefined): ScenePropRef | undefined {
  if (layer?.source.kind === 'asset') return { kind: 'image', assetId: layer.source.assetId };
  if (layer?.source.kind === 'animation') return { kind: 'animation', animationId: layer.source.animationId };
  return undefined;
}

export function templateSceneSlots(shot: Pick<Shot, 'layers' | 'backgroundLayerId'>) {
  return {
    cast: shot.layers.filter(layer => layer.source.kind === 'character'),
    props: shot.layers.filter(layer => layer.id !== shot.backgroundLayerId && assetRef(layer) !== undefined),
  };
}

function resourceName(project: Project, ref: ScenePropRef | undefined, fallback: string) {
  return (ref?.kind === 'image' ? project.assets.find(item => item.id === ref.assetId)?.name :
    ref?.kind === 'animation' ? project.animations.find(item => item.id === ref.animationId)?.name : undefined) ?? fallback;
}

const templateRoleId = (layer: Layer) => layer.source.kind === 'character' ? layer.source.characterId : undefined;

export function describeTemplateScene(project: Project, shot: Pick<Shot, 'layers' | 'backgroundLayerId'>, draft: SceneDraftBlock) {
  const slots = templateSceneSlots(shot);
  const cast = slots.cast.map((layer, index) => ({
    index,
    name: project.characters.find(item => item.id === templateRoleId(layer))?.name ?? layer.name,
    expressionName: undefined, explicitPosition: undefined,
  }));
  const props = slots.props.map((layer, index) => ({
    index, name: resourceName(project, assetRef(layer), layer.name), explicitPosition: undefined,
  }));
  return { ...draft,
    cast: [...cast, ...draft.cast.map((item, index) => ({ ...item, index: index + cast.length }))],
    props: [...props, ...draft.props.map((item, index) => ({ ...item, index: index + props.length }))],
  };
}

export function findSceneTemplate(project: Project, draft: SceneDraftBlock, choice?: SceneBlockOverrides): ShotTemplate | undefined {
  if (choice?.templateId) return project.shotTemplates?.find(item => item.id === choice.templateId);
  if (!draft.templateName) return undefined;
  const query = normalizeSceneResourceName(draft.templateName);
  const matches = project.shotTemplates?.filter(item => normalizeSceneResourceName(item.name) === query) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

/** A structural snapshot is instantiated by ShotService, then edited by
 * occurrence identity. No snapshot/stage definition is mutated or copied. */
export function planTemplateScene(
  base: Project, template: ShotTemplate, draft: SceneDraftBlock, choice: SceneBlockOverrides | undefined,
  shotService: ShotService, layerService: LayerService, shotName: string,
): { project: Project; block: PlannedSceneBlock } {
  const durationMs = choice?.durationMs ?? (draft.durationExplicit ? draft.durationMs : template.snapshot.durationMs);
  let project = shotService.createShotFromTemplate(base, template.id, { name: shotName, durationMs });
  const created = project.shots.at(-1)!;
  const shotId = created.id;
  const issues: AutoScenePlanIssue[] = [];
  const originalBackground = created.layers.find(item => item.id === created.backgroundLayerId);
  const oldBackgroundRef = assetRef(originalBackground);
  const inheritedBackground: SceneBackgroundRef | undefined = oldBackgroundRef?.kind === 'animation'
    ? { kind: 'graphic', animationId: oldBackgroundRef.animationId } : oldBackgroundRef;
  const background = resolveBackgroundMatch(project, draft.backgroundName, choice?.background ??
    (draft.backgroundName ? undefined : inheritedBackground));
  const readShot = () => project.shots.find(item => item.id === shotId)!;
  const replaceShot = (shot: Shot) => {
    project = ProjectSchema.parse({ ...project, shots: project.shots.map(item => item.id === shotId ? shot : item) });
  };
  const replaceLayer = (layer: Layer) => {
    const shot = readShot();
    replaceShot({ ...shot, layers: shot.layers.map(item => item.id === layer.id ? layer : item) });
  };
  const warn = (scope: AutoScenePlanIssue['scope'], message: string, itemIndex?: number) =>
    issues.push({ scope, severity: 'warning', itemIndex, message });
  const attempt = (scope: AutoScenePlanIssue['scope'], task: () => void, itemIndex?: number) => {
    const before = project;
    try { task(); } catch (error) {
      project = before;
      warn(scope, error instanceof Error ? error.message : '模板中的对象不能换件，已保留原样。', itemIndex);
    }
  };
  if (choice?.background !== undefined || draft.backgroundName) attempt('background', () => {
    if (background.status === 'missing' || background.status === 'unusable' || background.status === 'ambiguous') {
      warn('background', background.message ?? '背景不可用，已保留模板背景。');
      return;
    }
    const ref = background.selectedRef;
    if (ref.kind === 'empty') {
      if (!originalBackground) return;
      project = layerService.clearBackground(project, shotId);
      project = layerService.deleteLayer(project, shotId, originalBackground.id);
      return;
    }
    if (originalBackground && JSON.stringify(ref) === JSON.stringify(inheritedBackground)) return;
    if (originalBackground && originalBackground.source.kind === 'asset' && ref.kind === 'image') {
      replaceLayer({ ...originalBackground, source: { kind: 'asset', assetId: ref.assetId } });
      return;
    }
    if (originalBackground) {
      warn('background', '模板元件背景含独立结构；未跨类型替换。');
      return;
    }
    const input = ref.kind === 'image' ? { version: 2, type: 'asset-image', assetId: ref.assetId } as const :
      { version: 3, type: 'animation', animationId: ref.animationId, startTimeMs: 0 } as const;
    const added = layerService.createFromAsset(project, shotId, {
      ...input, position: { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT / 2 },
    });
    project = layerService.setBackground(added.project, shotId, added.layer.id);
  });

  const { cast: inheritedCast, props: inheritedProps } = templateSceneSlots(created);
  const cast: PlannedSceneCastItem[] = [];
  const props: PlannedScenePropItem[] = [];
  const castLayerIdsByCharacterId: Record<string, string[]> = {};
  const editedDraft = { ...describeTemplateScene(project, created, draft), backgroundName: draft.backgroundName ??
    (inheritedBackground && originalBackground ? resourceName(project, oldBackgroundRef, originalBackground.name) : null) };
  const stagePoint = { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT * 0.72 };
  for (const slot of editedDraft.cast) {
    const refLayer = inheritedCast[slot.index];
    const originalActorId = refLayer && templateRoleId(refLayer);
    const override = choice?.cast?.[slot.index];
    let match = resolveCharacterMatch(project, slot.index, slot.name, slot.expressionName,
      override ?? (originalActorId ? { characterId: originalActorId } : undefined));
    let layerId = refLayer?.id ?? null;
    const point = choice?.castPositions?.[slot.index] ?? slot.explicitPosition;
    if (refLayer && originalActorId) {
      attempt('cast', () => {
        if (override === 'skip') {
          project = layerService.deleteLayer(project, shotId, refLayer.id);
          layerId = null;
          return;
        }
        const selected = match.selectedRef;
        if (override && !selected) warn('cast', match.message ?? '找不到所选角色，已保留原角色。', slot.index);
        if (selected && selected.characterId !== originalActorId) {
          const current = project.characters.find(item => item.id === originalActorId);
          const donor = project.characters.find(item => item.id === selected.characterId);
          const scope = { kind: 'instance' as const, shotId, layerId: refLayer.id };
          const image = donor?.mode === 'single-image'
            ? donor.expressions?.find(item => item.id === selected.expressionId)?.assetId ?? donor.baseAssetId : undefined;
          const plan = current?.mode === 'adaptive-parts' && donor?.mode === 'adaptive-parts'
            ? planCharacterAppearance(project, { characterId: originalActorId, scope, rigDonorId: donor.id, choices: [] })
            : image
              ? planCharacterAppearance(project, { characterId: originalActorId, scope,
                  ...(current?.mode === 'adaptive-parts' ? { rigAppearance: 'whole' as const } : {}),
                  choices: [{ slot: { kind: 'whole' }, assetId: image }] })
              : null;
          if (!plan?.layerIds.includes(refLayer.id) || plan.legacyFaces.some(row => !row.selection)) {
            warn('cast', '这组角色外观无法兼容替换，已保留模板角色与表演。', slot.index);
          } else {
            project = plan.project;
            if (plan.performance?.pausedTracks || plan.performance?.pausedActions || plan.performance?.pausedAttachments)
              warn('cast', '已换外观，不兼容的原表演已暂挂，可用正式角色工具恢复。', slot.index);
          }
        } else if (selected?.expressionId && refLayer.source.kind === 'character' && !refLayer.locked) {
          replaceLayer({ ...refLayer, source: { ...refLayer.source, expressionId: selected.expressionId } });
        }
        if (point) project = layerService.updatePosition(project, shotId, refLayer.id, point);
      }, slot.index);
      if (layerId && override) {
        const identity = resolveCharacterMatch(project, slot.index, slot.name, undefined, { characterId: originalActorId });
        // The borrowed/cropped appearance never changes the template role's voice or formal identity.
        match = { ...identity, queryName: slot.name };
      }
    } else if (match.selectedRef) {
      const ref = match.selectedRef;
      attempt('cast', () => {
        const actor = project.characters.find(item => item.id === ref.characterId);
        const expression = actor?.expressions?.find(item => item.id === (ref.expressionId ?? actor.defaultExpressionId)) ?? actor?.expressions?.[0];
        if (ref.mode !== 'adaptive-parts' && !expression) throw new Error('角色没有可用的表情。');
        const createdLayer = ref.mode === 'adaptive-parts'
          ? layerService.createFromAdaptiveCharacter(project, shotId, ref.characterId, point ?? stagePoint, ref.expressionId)
          : layerService.createFromAsset(project, shotId, { version: 2, type: 'character-expression', characterId: ref.characterId,
              expressionId: expression!.id, assetId: expression!.assetId ?? undefined, position: point ?? stagePoint });
        project = createdLayer.project;
        layerId = createdLayer.layer.id;
      }, slot.index);
    } else if (match.message && match.status !== 'skipped') warn('cast', match.message, slot.index);
    if (layerId && match.selectedRef) (castLayerIdsByCharacterId[match.selectedRef.characterId] ??= []).push(layerId);
    cast.push({ index: slot.index, match, layerId, ...(point ? { explicitPosition: point } : {}) });
  }

  for (const slot of editedDraft.props) {
    const refLayer = inheritedProps[slot.index];
    const inherited = assetRef(refLayer);
    const override = choice?.props?.[slot.index];
    const match = resolvePropMatch(project, slot.index, slot.name, override ?? inherited);
    const point = choice?.propPositions?.[slot.index] ?? slot.explicitPosition;
    let layerId = refLayer?.id ?? null;
    if (refLayer) {
      attempt('prop', () => {
        if (override === 'skip') {
          project = layerService.deleteLayer(project, shotId, refLayer.id);
          layerId = null;
          return;
        }
        if (override && JSON.stringify(match.selectedRef) !== JSON.stringify(inherited)) {
          if (!refLayer.locked && refLayer.source.kind === 'asset' && match.selectedRef?.kind === 'image') {
            replaceLayer({ ...refLayer, source: { kind: 'asset', assetId: match.selectedRef.assetId } });
          } else warn('prop', refLayer.locked ? '道具图层已锁定，已保留原道具。解锁后可重新替换。'
            : '已保留原道具。请选择与模板道具兼容的素材。', slot.index);
        }
        if (point) project = layerService.updatePosition(project, shotId, refLayer.id, point);
      }, slot.index);
    } else if (match.selectedRef) {
      const ref = match.selectedRef;
      attempt('prop', () => {
        const input = ref.kind === 'image' ? { version: 2, type: 'asset-image', assetId: ref.assetId } as const :
          { version: 3, type: 'animation', animationId: ref.animationId, startTimeMs: 0 } as const;
        const added = layerService.createFromAsset(project, shotId, { ...input, position: point ?? stagePoint });
        project = added.project;
        layerId = added.layer.id;
      }, slot.index);
    } else if (match.message && match.status !== 'skipped') warn('prop', match.message, slot.index);
    props.push({ index: slot.index, match, layerId, ...(point ? { explicitPosition: point } : {}) });
  }
  let standingPlan: PlannedSceneBlock['standingPlan'] = null;
  if (choice?.stance !== undefined) attempt('layout', () => {
    const shot = readShot();
    const positions = new Set(cast.filter(item => item.explicitPosition).map(item => item.layerId));
    const roles = new Set(cast.map(item => item.layerId));
    const layerIds = shot.layers.filter(layer => roles.has(layer.id) && !positions.has(layer.id) && !layer.parentLayerId && !layer.locked).map(layer => layer.id);
    if (!layerIds.length) return;
    const stance = draft.stance;
    const result = applyStandingPlacement(project, { shotId, layerIds, timeMs: 0, autoKey: false,
      xRatios: stance.xRatios, leftXRatio: stance.leftXRatio, rightXRatio: stance.rightXRatio,
      groundYRatio: stance.groundYRatio, matchHeight: stance.matchHeight,
    });
    project = result.project;
    standingPlan = result.plan;
  });
  return {
    project, block: { blockIndex: draft.index, draft: editedDraft, included: true, applicable: true, shotName, durationMs,
      templateId: template.id, createdShotId: shotId, background, backgroundLayerId: readShot().backgroundLayerId,
      cast, props, castLayerIdsByCharacterId, standingPlan, issues },
  };
}
