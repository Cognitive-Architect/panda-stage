import { LayerService, ShotService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const layers = new LayerService();
const shots = new ShotService();
type StagingCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'layer.place' | 'layer.edit' | 'shot.edit' | 'shot.from-template';
}>;

/** Formal stage edits never consult or change the active GUI selection. */
export function applyDesktopStagingEdit(project: Project, command: StagingCommand,
  assertAssetAvailable: (id: string) => void): {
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
    if (edit.kind === 'duration') {
      const next = shot.durationMs === edit.durationMs ? project : shots.setDuration(project, shotId, edit.durationMs);
      return { project: next, label: '设置镜头时长', value: { shotId, durationMs: edit.durationMs } };
    }
    if (edit.kind === 'move') {
      return { project: shots.move(project, shotId, edit.index), label: '调整镜头顺序', value: { shotId, index: edit.index } };
    }
    const next = shots.duplicate(project, shotId, edit);
    const duplicateIndex = project.shots.indexOf(shot) + 1;
    return { project: next, label: '复制镜头', value: { shotId: next.shots[duplicateIndex]!.id, sourceShotId: shotId } };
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
      case 'delete':
        if (edit.timeMs > shot.durationMs) throw new Error('Delete time must be within the Shot.');
        next = layers.deleteLayer(project, shotId, layerId, edit.timeMs); break;
    }
    return { project: next, label: '编辑镜头图层', value: { shotId, layerId, action: edit.kind } };
  }
  const { source } = command;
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
  const next = source.kind === 'image' && source.asBackground ? layers.setBackground(placed.project, shotId, placed.layer.id) : placed.project;
  return { project: next, label: '放入镜头', value: { shotId, layerId: placed.layer.id } };
}
