import {
  evaluateLayerPreTrackState, evaluateShotAtTime, LAYER_MAX_SCALE, LAYER_MIN_SCALE, LayerService,
  normalizeLayerRotation, PositionProjectService, recognizePositionChain, ShotService, type Layer, type Project, type Shot,
} from '../../domain';
import { editShotApproval, shotApproval } from '../../domain/services/ShotFinalService';
import { editShotTake, listShotTakes } from '../../domain/services/ShotTakeService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const layers = new LayerService();
const shots = new ShotService();
const positions = new PositionProjectService();
type StagingCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'layer.place' | 'layer.edit' | 'layer.controller.create-and-bind' | 'shot.edit' | 'shot.from-template';
}>;

type TransformEdit = Extract<Extract<StagingCommand, { name: 'layer.edit' }>['edit'], { kind: 'transform' }>;

function authoredTransform({ x, y, scaleX, scaleY, rotationDeg, opacity }: Layer) {
  return { x, y, scaleX, scaleY, rotationDeg, opacity };
}

/** Base targets are authored local coordinates, not the evaluated pose at the GUI playhead. */
function applyBaseTransform(project: Project, shot: Shot, layer: Layer, edit: TransformEdit): Project {
  if (shot.backgroundLayerId === layer.id) throw new Error('Use the native background workflow to transform a Shot background.');
  if (layer.locked) throw new Error('Unlock the Layer before changing its base transform.');
  const base = authoredTransform(layer);
  const target = (field: keyof typeof base): number => {
    const value = edit.transform[field];
    return value === undefined ? base[field] : edit.mode === 'relative' ? base[field] + value : value;
  };
  const rotation = target('rotationDeg');
  const next = { x: target('x'), y: target('y'), scaleX: target('scaleX'), scaleY: target('scaleY'),
    rotationDeg: rotation === base.rotationDeg ? base.rotationDeg : normalizeLayerRotation(rotation), opacity: target('opacity') };
  const move = next.x !== base.x || next.y !== base.y;
  const scale = next.scaleX !== base.scaleX || next.scaleY !== base.scaleY;
  const geometry = move || scale || next.rotationDeg !== base.rotationDeg;
  const opacity = next.opacity !== base.opacity;
  if (!geometry && !opacity) return project;
  for (const axis of ['scaleX', 'scaleY'] as const) {
    if (next[axis] !== base[axis] && (next[axis] < LAYER_MIN_SCALE || next[axis] > LAYER_MAX_SCALE)) {
      throw new Error(`Layer base scale must be within ${LAYER_MIN_SCALE}–${LAYER_MAX_SCALE}.`);
    }
  }
  if (opacity) {
    if (layer.source.kind === 'control') throw new Error('Control Layers do not have editable opacity.');
    if (next.opacity < 0 || next.opacity > 1) throw new Error('Layer base opacity must be within 0–1.');
  }

  const events = shot.timelineEvents.filter(event => event.layerId === layer.id);
  if (move || scale) {
    const preTrack = evaluateLayerPreTrackState(shot, layer, 0, project, events);
    if (move && preTrack.controlledByMove && recognizePositionChain({ shot, layer }).status !== 'editable') {
      throw new Error('A legacy Move controls the Layer position at the base frame.');
    }
    if (scale && preTrack.controlledByScale) throw new Error('A legacy Scale controls the Layer scale at the base frame.');
  }
  if (opacity && events.some(event => event.type === 'opacity' && event.startMs <= 0)) {
    throw new Error('An Opacity event controls the Layer opacity at the base frame.');
  }
  if (!geometry) return layers.updateLayerAppearance(project, shot.id, layer.id, { opacity: next.opacity });
  if ((layer.parentLayerId || layer.parentSpaceOffset || layer.parentKeys?.length) &&
    evaluateShotAtTime(shot, 0, project).layers.find(candidate => candidate.id === layer.id)?.parentSpaceUnavailable) {
    throw new Error('The Layer parent space is unavailable at the base frame.');
  }

  // The formal seam updates the managed Position chain and Graphic basis,
  // protects effective animated scales, and leaves existing authored keys intact.
  return positions.applyBaseBoundLayerChange(project, shot.id, layer.id, next);
}

/** Formal stage edits never consult or change the active GUI selection. */
export function applyDesktopStagingEdit(project: Project, command: StagingCommand,
  assertAssetAvailable: (id: string) => void, controllerLayerId?: string): {
    project: Project; label: string; value: Record<string, unknown>;
  } {
  if (command.name === 'shot.from-template') {
    const next = shots.createShotFromTemplate(project, command.templateId, {
      ...(command.title ? { name: command.title } : {}),
      ...(command.durationMs !== undefined ? { durationMs: command.durationMs } : {}),
    });
    return { project: next, label: '从模板创建镜头', value: { shotId: next.shots.at(-1)!.id } };
  }
  const { shotId } = command;
  const shot = project.shots.find(item => item.id === shotId);
  if (!shot) throw new Error('Shot not found in the current Project.');
  if (command.name === 'shot.edit') {
    const { edit } = command;
    if (edit.kind === 'finalize' || edit.kind === 'unlock') {
      const next = editShotApproval(project, shotId, edit.kind);
      return { project: next, label: edit.kind === 'unlock' ? '解除定稿' : '定稿镜头',
        value: { shotId, approval: shotApproval(next, shotId) ?? null } };
    }
    if (edit.kind === 'take') {
      const next = editShotTake(project, shotId, edit.action);
      return { project: next, label: '编辑镜头方案', value: { shotId, takes: listShotTakes(next, shotId) } };
    }
    if (edit.kind === 'duration') {
      const next = shot.durationMs === edit.durationMs ? project : shots.setDuration(project, shotId, edit.durationMs);
      return { project: next, label: '设置镜头时长', value: { shotId, durationMs: edit.durationMs } };
    }
    if (edit.kind === 'move') {
      return { project: shots.move(project, shotId, edit.index), label: '调整镜头顺序', value: { shotId, index: edit.index } };
    }
    if (edit.kind !== 'duplicate') throw new Error('Shot deletion requires the native Shot Store dispatch.');
    const next = shots.duplicate(project, shotId, edit);
    const duplicateIndex = project.shots.indexOf(shot) + 1;
    return { project: next, label: '复制镜头', value: { shotId: next.shots[duplicateIndex]!.id, sourceShotId: shotId } };
  }
  if (command.name === 'layer.controller.create-and-bind') {
    if (command.timeMs >= shot.durationMs) throw new Error('Controller binding time must be within the playable Shot.');
    const childLayerIds = [...new Set(command.childLayerIds)];
    if (command.reuseExisting) {
      const children = childLayerIds.map(id => shot.layers.find(layer => layer.id === id));
      if (children.some(layer => layer?.parentLayerId || layer?.parentKeys?.length || layer?.parentAttachment)) {
        const controller = shot.layers.find(layer => layer.id === children[0]?.parentLayerId && layer.source.kind === 'control');
        if (!controller || controller.locked || (controllerLayerId && controllerLayerId !== controller.id) ||
            children.some(layer => !layer || layer.locked || layer.parentKeys?.length || layer.parentAttachment ||
              layer.parentLayerId !== controller.id) ||
            shot.layers.some(other => !childLayerIds.includes(other.id) && (other.parentLayerId === controller.id ||
              other.parentKeys?.some(key => key.parentLayerId === controller.id)))) {
          throw new Error('现有绑定包含其他对象、锁定或中途交接。请先核对控制层和成员，原绑定已保留。');
        }
        const { id: layerId, x, y } = controller;
        if (command.pivot && (x !== command.pivot.x || y !== command.pivot.y)) {
          throw new Error('已有控制层的支点不同。省略 pivot 可沿用原支点。');
        }
        return { project, label: '沿用控制层', value: { shotId, layerId, childLayerIds, pivot: { x, y }, reused: true } };
      }
    }
    const created = layers.createControllerAndBindLayers(project, shotId, childLayerIds, command.timeMs, controllerLayerId, command.pivot);
    const { id: layerId, x, y } = created.layer;
    return { project: created.project, label: '创建控制层并绑定', value: { shotId, layerId, childLayerIds, pivot: { x, y } } };
  }
  if (command.name === 'layer.edit') {
    const { edit, layerId } = command;
    let next: Project;
    switch (edit.kind) {
      case 'rename': next = layers.renameContentLayers(project, shotId, new Map([[layerId, edit.title]])); break;
      case 'lock':
        if (layerId === shot.backgroundLayerId) throw new Error('Use the native background workflow to edit a Shot background.');
        next = layers.setLocked(project, shotId, layerId, edit.locked); break;
      case 'reorder': next = layers.reorder(project, shotId, layerId, edit.order); break;
      case 'visibility': {
        const layer = shot.layers.find(candidate => candidate.id === layerId);
        if (!layer) throw new Error('Layer not found in the specified Shot.');
        if (layerId === shot.backgroundLayerId || layer.source.kind === 'control') {
          throw new Error('Background and Control Layers do not have editable visibility.');
        }
        if (layer.locked) throw new Error('Unlock the Layer before changing its visibility.');
        next = layer.visible === edit.visible ? project : layers.updateLayerAppearance(project, shotId, layerId, { visible: edit.visible });
        return { project: next, label: '图层显隐', value: { shotId, layerId, action: edit.kind, scope: edit.scope, visible: edit.visible } };
      }
      case 'camera-space': {
        next = layers.setCameraAttachment(project, shotId, layerId, edit.space === 'screen');
        const layer = next.shots.find(item => item.id === shotId)!.layers.find(item => item.id === layerId)!;
        return { project: next, label: '切换相机附着', value: { shotId, layerId, action: edit.kind, scope: edit.scope,
          baseCameraSpace: layer.cameraSpace ?? 'world',
          preservedCameraSpaceKeyCount: layer.parentKeys?.filter(key => key.cameraSpace !== undefined).length ?? 0 } };
      }
      case 'parent': {
        if (edit.timeMs >= shot.durationMs) throw new Error('Parent edit time must be within the playable Shot.');
        next = layers.setParent(project, shotId, layerId, edit.parentLayerId, edit.timeMs, edit.target);
        return { project: next, label: '设置图层父级', value: { shotId, layerId, action: edit.kind, scope: edit.scope,
          parentLayerId: edit.parentLayerId, timeMs: edit.timeMs, target: edit.target ?? null } };
      }
      case 'parent-key.set':
        if (edit.timeMs >= shot.durationMs) throw new Error('Parent key time must be within the playable Shot.');
        next = layers.setParentKey(project, shotId, layerId, edit.timeMs, edit.parentLayerId,
          { target: edit.target, depthMode: edit.depthMode });
        break;
      case 'parent-key.move':
        if (edit.toTimeMs >= shot.durationMs) throw new Error('Parent key time must be within the playable Shot.');
        next = layers.moveParentKey(project, shotId, layerId, edit.fromTimeMs, edit.toTimeMs);
        break;
      case 'parent-key.remove':
        next = layers.removeParentKey(project, shotId, layerId, edit.timeMs);
        break;
      case 'transform': {
        const layer = shot.layers.find(candidate => candidate.id === layerId);
        if (!layer) throw new Error('Layer not found in the specified Shot.');
        next = applyBaseTransform(project, shot, layer, edit);
        const modified = next.shots.find(candidate => candidate.id === shotId)!.layers.find(candidate => candidate.id === layerId)!;
        return { project: next, label: '编辑图层基准变换', value: { shotId, layerId, action: edit.kind, scope: edit.scope,
          transform: authoredTransform(modified) } };
      }
      case 'delete':
        if (edit.timeMs > shot.durationMs) throw new Error('Delete time must be within the Shot.');
        next = layers.deleteLayer(project, shotId, layerId, edit.timeMs); break;
    }
    const parentKeys = edit.kind.startsWith('parent-key.') ? next.shots.find(item => item.id === shotId)?.layers.find(item => item.id === layerId)?.parentKeys ?? [] : undefined;
    return { project: next, label: '编辑镜头图层', value: { shotId, layerId, action: edit.kind, ...(parentKeys ? { parentKeys } : {}) } };
  }
  const { source, initialScale, depth, cameraSpace } = command;
  if ((initialScale !== undefined || depth || cameraSpace !== undefined) && (source.kind === 'control' || (source.kind === 'image' && source.asBackground))) {
    throw new Error('Control and Background Layers must use their native placement defaults.');
  }
  const contentInDepthOrder = depth ? shot.layers.filter(layer => layer.id !== shot.backgroundLayerId)
    .sort((left, right) => left.zIndex - right.zIndex) : [];
  const anchorIndex = depth ? contentInDepthOrder.findIndex(layer => layer.id === depth.layerId) : -1;
  if (depth && anchorIndex === -1) throw new Error('The placement depth anchor is not a content Layer in this Shot.');
  const position = command.position ?? { x: project.width / 2, y: project.height / 2 };
  const placed = (() => {
    switch (source.kind) {
      case 'control':
        if (command.position) throw new Error('Control Layers are placed at the stage center.');
        return layers.createControl(project, shotId);
      case 'image':
        assertAssetAvailable(source.assetId);
        return layers.createFromAsset(project, shotId, { version: 2, type: 'asset-image', assetId: source.assetId, position });
      case 'animation':
        return layers.createFromAnimation(project, shotId, { animationId: source.animationId, startTimeMs: source.startTimeMs, position });
      case 'character': {
        const character = project.characters.find(item => item.id === source.characterId);
        if (!character) throw new Error('Character not found in the current Project.');
        if (character.mode === 'adaptive-parts') return layers.createFromAdaptiveCharacter(project, shotId, character.id, position, source.expressionId);
        const expression = character.expressions.find(item => item.id === (source.expressionId ?? character.defaultExpressionId));
        if (!expression) throw new Error('Expression not available on the selected Character.');
        if (expression.assetId) assertAssetAvailable(expression.assetId);
        return layers.createFromAsset(project, shotId, {
          version: 2, type: 'character-expression', characterId: character.id, expressionId: expression.id,
          ...(expression.assetId ? { assetId: expression.assetId } : {}), position,
        });
      }
    }
  })();
  let next = source.kind === 'image' && source.asBackground ? layers.setBackground(placed.project, shotId, placed.layer.id) : placed.project;
  if (initialScale !== undefined) {
    next = applyBaseTransform(next, next.shots.find(candidate => candidate.id === shotId)!, placed.layer, {
      kind: 'transform', scope: 'base', mode: 'absolute', transform: { scaleX: initialScale, scaleY: initialScale },
    });
  }
  if (cameraSpace !== undefined) next = layers.setCameraAttachment(next, shotId, placed.layer.id, cameraSpace === 'screen');
  // A new content Layer starts at the front. Inserting it just behind
  // the anchor (or its immediate successor) uses the native depth order.
  const insertBefore = depth && contentInDepthOrder[anchorIndex + (depth.side === 'in-front-of' ? 1 : 0)];
  if (insertBefore) next = layers.reorder(next, shotId, placed.layer.id, { toLayerId: insertBefore.id });
  const value: Record<string, unknown> = { shotId, layerId: placed.layer.id, ...(cameraSpace !== undefined && { cameraSpace }) };
  if (initialScale !== undefined || depth) {
    const layer = next.shots.find(candidate => candidate.id === shotId)!.layers.find(candidate => candidate.id === placed.layer.id)!;
    Object.assign(value, { transform: authoredTransform(layer), zIndex: layer.zIndex });
  }
  return { project: next, label: '放入镜头', value };
}
