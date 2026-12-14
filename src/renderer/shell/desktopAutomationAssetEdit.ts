import {
  updateAnimationDefinitionAuthorMetadata,
  updateAudioAssetAuthorMetadata,
  updateImageAssetAuthorMetadata,
} from '../../domain/services/AssetService';
import type { Project } from '../../domain/models/project';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type AssetEdit = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.edit' }>['edit'];

export function applyDesktopAssetEdit(project: Project, edit: AssetEdit, assertAssetAvailable: (assetId: string) => void) {
  const { changes } = edit;
  if (edit.kind === 'animation') {
    const definition = project.animations.find(({ id }) => id === edit.animationId);
    if (!definition) throw new Error('Animation definition not found in this Project.');
    const next = updateAnimationDefinitionAuthorMetadata(project, definition.id, {
      name: changes.name ?? definition.name, usage: edit.changes.usage ?? definition.usage ?? 'uncategorized',
      keywords: changes.keywords ?? definition.keywords ?? [],
    });
    const updated = next.animations.find(({ id }) => id === definition.id)!;
    return { project: next, label: 'Edit animation asset details', value: {
      kind: edit.kind, animationId: updated.id, name: updated.name, usage: updated.usage ?? 'uncategorized',
      keywords: updated.keywords ?? [],
    } };
  }
  const asset = project.assets.find(({ id }) => id === edit.assetId);
  if (!asset || asset.kind !== edit.kind) throw new Error('The requested asset ID and kind do not match in this Project.');
  assertAssetAvailable(asset.id);
  const metadata = { name: changes.name ?? asset.name, keywords: changes.keywords ?? asset.keywords ?? [] };
  let next: Project;
  if (edit.kind === 'image' && asset.kind === 'image') {
    next = updateImageAssetAuthorMetadata(project, asset.id, { ...metadata, usage: edit.changes.usage ?? asset.usage });
  } else if (edit.kind === 'audio' && asset.kind === 'audio') {
    next = updateAudioAssetAuthorMetadata(project, asset.id, { ...metadata, usage: edit.changes.usage ?? asset.usage ?? 'uncategorized' });
  } else {
    throw new Error('This asset kind has no author metadata editor.');
  }
  const updated = next.assets.find(({ id }) => id === asset.id);
  if (!updated || (updated.kind !== 'image' && updated.kind !== 'audio')) throw new Error('No editable asset found.');
  return { project: next, label: edit.kind === 'image' ? 'Edit image asset details' : 'Edit audio asset details', value: {
    kind: edit.kind, assetId: updated.id, name: updated.name, usage: updated.usage ?? 'uncategorized',
    keywords: updated.keywords ?? [],
  } };
}
