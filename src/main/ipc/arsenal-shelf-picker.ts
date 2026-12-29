import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../shared/resource-library-api';
import { ShelfNotice, type ArsenalShelf } from './arsenal-shelf';
import { checkShelfDestination } from './arsenal-shelf-transfer';

export type ShelfTools = Pick<ArsenalShelf, 'transfer'> & {
  chooseFile(window: BrowserWindow, mode: 'backup' | 'restore', directory: string): Promise<string | null>;
};
type Request = Extract<ResourceLibraryNativeRequest, { kind: 'shelf-transfer' }>;
type Plan = { mode: Request['mode']; libraryToken: string; id: string; location: string; copied: boolean; knowledgeHandoff?: boolean;
  preview?: { idsKey: string; sourceVersion?: string; destinationVersion?: string; priorId?: string }; destinationVersion?: string };

const selectionKey = (ids?: string[], knowledge = false, knowledgeOnly = false, knowledgeDossierIds?: string[], knowledgeHandoff = false) => JSON.stringify([ids ? [...new Set(ids)].sort() : null, knowledge, knowledgeOnly, knowledgeDossierIds ? [...knowledgeDossierIds].sort() : null, knowledgeHandoff]);

// The renderer gets a label and a one-use plan, never the selected path.
export function createShelfPicker(tools: ShelfTools) {
  let current: Plan | undefined;
  let pending: AbortController | undefined;
  function reset() {
    current = undefined;
    pending?.abort();
    pending = undefined;
  }
  function destination(request: Extract<ResourceLibraryNativeRequest, { kind: 'shelf-open' }>) {
    if (!current?.copied || current.mode !== 'relocate' || request.libraryToken !== current.libraryToken ||
        request.plan !== current.id || !current.destinationVersion) throw new ShelfNotice('请重新选择迁移目录。');
    checkShelfDestination(current.location, current.destinationVersion);
    return current.location;
  }

  async function start(window: BrowserWindow, directory: string, pick: () => Promise<string | null>,
    request: Request): Promise<ResourceLibraryNativeResponse> {
    const { libraryToken, mode, ids, issueOffset, sampleOffset, apply, includeKnowledge, knowledgeOnly, knowledgeDossierIds, knowledgeSourceOffset, knowledgeHandoff } = request;
    if ((knowledgeHandoff && (mode !== 'backup' || !knowledgeOnly || !includeKnowledge || ids)) ||
        (knowledgeDossierIds && ((mode !== 'restore' && !knowledgeHandoff) || !knowledgeOnly || !includeKnowledge || ids)))
      return { status: 'error', message: '定向档案恢复须使用仅辅助知识。' };
    if (pending) throw new ShelfNotice('正在处理选集，请稍候。');
    const controller = new AbortController();
    pending = controller;
    try {
      if (!request.plan) {
        if (apply) throw new ShelfNotice('请先预览选集。');
        current = undefined;
        const location = mode === 'relocate' ? await pick() : await tools.chooseFile(window, mode, path.basename(directory));
        if (!location || controller.signal.aborted) return { status: 'cancelled' };
        current = { mode, libraryToken, id: randomUUID(), location, copied: false, knowledgeHandoff };
      } else if (!current || current.id !== request.plan || current.mode !== mode || current.libraryToken !== libraryToken || current.copied || current.knowledgeHandoff !== knowledgeHandoff) {
        throw new ShelfNotice('请重新预览选集。');
      }
      const selected = current;
      const idsKey = selectionKey(ids, includeKnowledge, knowledgeOnly, knowledgeDossierIds, knowledgeHandoff);
      const preview = selected.preview;
      if (request.adoptDossier && (!apply || mode !== 'restore' || knowledgeDossierIds?.length !== 1 ||
          preview?.priorId !== request.adoptDossier))
        throw new ShelfNotice('请先单独预览一组有分歧的档案。');
      if (apply && ((knowledgeHandoff && !knowledgeDossierIds?.length) || !preview || preview.idsKey !== idsKey || !preview.sourceVersion || (mode !== 'backup' && !preview.destinationVersion)))
        throw new ShelfNotice('请先预览本次所选范围。');
      // A failed re-preview or interrupted valid apply cannot reuse authority
      // from the earlier preview. The user can preview the same native path.
      selected.preview = undefined;
      const params = { ids, issueOffset, sampleOffset, knowledgeSourceOffset, apply, includeKnowledge, knowledgeOnly, ...(knowledgeDossierIds && { knowledgeDossierIds }), ...(knowledgeHandoff && { knowledgeHandoff }), ...(apply && { expectedSourceVersion: preview?.sourceVersion, ...(mode !== 'backup' && { expectedDestinationVersion: preview?.destinationVersion }) }) };
      const report = await tools.transfer(directory, mode === 'relocate'
        ? { type: mode, destination: selected.location, ...params }
        : { type: mode, file: selected.location, ...params,
          ...(request.adoptDossier && { correctionPriorId: request.adoptDossier }) }, controller.signal);
      if (controller.signal.aborted) return { status: 'cancelled' };
      if (apply) { selected.copied = true; selected.destinationVersion = report.destinationVersion; }
      else selected.preview = { idsKey, sourceVersion: report.sourceVersion, destinationVersion: report.destinationVersion,
        priorId: report.knowledgeDossiers?.samples[0]?.comparison?.priorId };
      return { status: 'shelf-transfer', label: path.basename(selected.location), plan: selected.id, report };
    } catch (error) {
      if (controller.signal.aborted) return { status: 'cancelled' };
      return { status: 'error', message: error instanceof ShelfNotice ? error.message : '无法处理选集，请重新核对文件或目录。' };
    } finally {
      if (pending === controller) pending = undefined;
    }
  }
  return { start, reset, destination };
}
