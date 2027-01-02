import { randomUUID } from 'node:crypto';
import type { createDesktopAutomationSeries } from './desktop-automation-series';
import type { createDesktopFrameObservationJobs } from './desktop-automation-frame-observation';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { OLD_SHOT_IMPACT_SCOPE_LIMIT, previewLibraryCharacterShotImpact } from '../../domain/services/LibraryCharacterShotImpact';
import { planReadOnlyShotArtworkComparison } from '../../domain/services/ShotArtworkReturnService';
import { sealReviewedLibraryMedia } from '../services/resource-library-review-seal';
import { lstat, realpath } from 'node:fs/promises';
import { matchesSelectedSource } from '../services/selected-source-version';
import { verifyMuseLibraryUse, type createMuseResourceSearch } from './muse-resource-search';
import { nativeLibraryDefinitions } from '../../domain/services/NativeResourceLibraryInstallation';
import { libraryDefinitionDigest, nativeLibraryUpgradeReason } from '../services/NativeLibraryInstallationService';
import { librarySlotKey, previewResourceLibraryCharacterSync } from '../../domain/services/ResourceLibraryCharacterSync';
import path from 'node:path';
import type { ProjectResourceImportChooseRequest } from '../../shared/project-resource-import-api';
import { defaultLibraryVersion, usableLibraryVersion, type ResourceLibraryOperation } from '../../shared/resource-library-api';
import type { LocalResourceLibraryService } from '../services/LocalResourceLibraryService';
import type { ProjectResourceImportService } from '../services/ProjectResourceImportService';
import type { AssetImportRevisionSnapshot } from '../services/AssetImportService';

export interface ResourceLibraryAccess {
  library: LocalResourceLibraryService;
  resources: Pick<ProjectResourceImportService, 'selectSourceProject'> & Partial<Pick<ProjectResourceImportService, 'hasActiveLibrarySelection'>>;
  readLibraryProject?: (projectRoot: string) => Promise<AssetImportRevisionSnapshot['project']>;
  historyPreview?: {
    series: ReturnType<typeof createDesktopAutomationSeries>;
    jobs: Pick<ReturnType<typeof createDesktopFrameObservationJobs>, 'whenSettled' | 'inspectAuthorized'>;
    openPath(file: string): Promise<string>;
  };
  readMuseLibraryUse?(input: { project: AssetImportRevisionSnapshot['project']; root: string; sourceVersion: string;
    shotId: string; timeMs: number }, assertCurrent: () => Promise<void>): Promise<string>;
  museSearch?: ReturnType<typeof createMuseResourceSearch>;
  onPublished?: () => void;
  readSnapshot: (projectRoot: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null;
}

// The native panel keeps its retry button for errors. Only a scope change
// should disable the frame action or remove the search result.
class HistoryFrameUnavailable extends Error {}

export async function runDesktopLibraryOperation(resourceLibrary: ResourceLibraryAccess, root: string,
  command: Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.library' }>): Promise<DesktopAutomationResult> {
  const target = resourceLibrary.readSnapshot(root);
  if (!target || target.project.id !== command.session.projectId || target.openInstanceId !== command.session.instanceId ||
      target.revision !== command.expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', message: '请重新读取当前工程。' };
  try {
    const data = await runLibraryOperation(resourceLibrary, command.libraryDirectory, command.operation, {
      projectRoot: target.projectRoot, project: target.project, baseRevision: target.revision, openInstanceId: command.session.instanceId,
    });
    if ('museHistoryStale' in data && data.museHistoryStale)
      return { ok: false, code: 'REVISION_CONFLICT', message: data.museHistoryStale };
    if ('museHistoryUnavailable' in data && data.museHistoryUnavailable)
      return { ok: false, code: 'UNAVAILABLE', message: data.museHistoryUnavailable };
    // The installed automation bridge caps each reply at 512 KiB.
    // Never stream a native-size frame or return an alternate path.
    if ('museFrame' in data && data.museFrame && data.museFrame.length > 384 * 1024)
      return { ok: false, code: 'UNAVAILABLE', message: '此原帧超过自动化回传上限，请在素材库面板查看。' };
    return { ok: true, data };
  } catch (error) {
    if (error instanceof HistoryFrameUnavailable) return { ok: false, code: 'UNAVAILABLE', message: error.message.slice(0, 1000) };
    return { ok: false, code: 'COMMAND_FAILED', message: (error instanceof Error ? error.message : String(error)).slice(0, 1000) };
  }
}

async function openMuseHistory(access: ResourceLibraryAccess, directory: string,
  operation: Extract<ResourceLibraryOperation, { kind: 'muse-open-history' }>,
  snapshot: NonNullable<ReturnType<ResourceLibraryAccess['readSnapshot']>>): Promise<'stale' | 'unavailable' | 'opened'> {
  if (!access.historyPreview) throw new HistoryFrameUnavailable('正式帧观察不可用。');
  const { series, jobs, openPath } = access.historyPreview;
  const findUse = () => access.museSearch?.findHistoryUse(directory, snapshot, operation);
  const found = findUse();
  if (!found) return 'stale';
  const { range, occurrence, episodeId, saved } = found;
  const { frameMs } = operation;
  if (frameMs < range.startMs || frameMs >= range.endMs) throw new Error('所选帧不在获准区段。');
  const currentSearch = () => {
    const active = access.readSnapshot(snapshot.projectRoot);
    return active?.revision === snapshot.revision && active.openInstanceId === snapshot.openInstanceId &&
      active.project.id === snapshot.project.id && findUse() === found;
  };
  const unavailable = async (): Promise<'stale' | 'unavailable'> => {
    const current = await series.searchApprovedRange(range, snapshot.project, snapshot.projectRoot);
    if (!current || !saved || current.root !== saved.root || current.presentation.saved?.version !== saved.version ||
        current.presentation.work.episodeId !== episodeId || JSON.stringify(current.labels) !== JSON.stringify(found.labels) ||
        !currentSearch()) return 'stale';
    return 'unavailable';
  };
  if (!occurrence || await series.searchFrameProof(range, snapshot.project, snapshot.projectRoot) !== occurrence.token)
    return unavailable();
  if (!currentSearch()) return 'stale';
  // Use the token captured at search, including when authorization changes
  // between this call and the observation queue's own media checks.
  const jobId = randomUUID();
  const pending = await series({ name: 'series.continuity', action: 'observe-performance',
    seriesId: range.seriesId, episodeId, occurrence, timeMs: frameMs, jobId });
  if (!pending.ok) {
    if (pending.code === 'REVISION_CONFLICT' || pending.code === 'STALE_SESSION' || pending.code === 'NOT_FOUND')
      return unavailable();
    if (pending.code === 'UNAVAILABLE') throw new HistoryFrameUnavailable(pending.message);
    throw new Error(pending.message);
  }
  await jobs.whenSettled(jobId);
  const proof = await series.searchFrameProof(range, snapshot.project, snapshot.projectRoot);
  if (proof !== occurrence.token) return unavailable();
  const ready = await jobs.inspectAuthorized({ name: 'job.status', jobId });
  if (!currentSearch()) return 'stale';
  if (!ready.ok && (ready.code === 'REVISION_CONFLICT' || ready.code === 'STALE_SESSION')) return unavailable();
  const source = ready.ok && Array.isArray(ready.data.frames) ? ready.data.frames[0]?.path : undefined;
  if (typeof source !== 'string' || !source || await openPath(source).catch(() => true))
    throw new HistoryFrameUnavailable('旧作原帧暂不可用，请重试。');
  return 'opened';
}

export async function runLibraryOperation(access: ResourceLibraryAccess, directory: string, operation: ResourceLibraryOperation,
  scope?: ProjectResourceImportChooseRequest) {
  if (operation.kind === 'browse') return { directoryName: path.basename(directory), entries: await access.library.list(directory, operation.filters) };
  if (operation.kind === 'edit') return { entry: await access.library.editEntry(directory, operation.entryId, operation.patch) };
  if (operation.kind === 'purge-plan' || operation.kind === 'purge') {
    const inUse = () => access.resources.hasActiveLibrarySelection?.(operation.entryId, operation.versionId) ?? false;
    return operation.kind === 'purge-plan'
      ? { plan: await access.library.planPurge(directory, operation.entryId, operation.versionId, inUse) }
      : { purged: await access.library.purgeVersion(directory, operation.entryId, operation.versionId, inUse) };
  }
  if (!scope) throw new Error('请先打开工程。');
  const snapshot = access.readSnapshot(scope.projectRoot);
  if (!snapshot || snapshot.project.id !== scope.project.id || snapshot.revision !== scope.baseRevision ||
      snapshot.openInstanceId !== scope.openInstanceId) throw new Error('工程版本已变化，请重新打开资源库操作。');
  if (operation.kind === 'decide-version') {
    const entry = await access.library.decideVersion(directory, operation.entryId, operation.versionId, operation.decision);
    access.onPublished?.();
    return { entry };
  }
  if (operation.kind === 'muse-open-history') {
    const result = await openMuseHistory(access, directory, operation, snapshot);
    if (result === 'stale') return { museHistoryStale: '旧作定位已失效，请重新联查。' };
    if (result === 'unavailable') return { museHistoryUnavailable: '仍可查阅表演，整镜原帧暂不可用。' };
    return { museOpened: true };
  }
  if (operation.kind === 'muse-open-library-use') {
    if (!access.readMuseLibraryUse || !access.readLibraryProject) throw new Error('当前环境不可查看库中片段原帧。');
    const findUse = () => access.museSearch?.findLibraryUse(directory, snapshot, operation);
    const found = findUse();
    if (!found) throw new Error('使用位置已变化，请重新联查后查看原帧。');
    const changed = new Error('库版本已变化，请重新联查后查看原帧。');
    const unavailable = new Error('库中原帧暂不可用，请恢复库版本后重试。');
    try {
      const { row, use, sourceVersion } = found;
      const { entry, version, projectRoot } = await access.library.resolveVersion(directory, row.locator.entryId, row.locator.versionId);
      const file = path.join(projectRoot, 'project.json');
      const assertSource = async () => {
        if (await matchesSelectedSource(file, sourceVersion)) return;
        if ((await lstat(file)).isFile()) throw changed;
        throw unavailable;
      };
      if (entry.retired) throw unavailable;
      await assertSource();
      const project = await access.readLibraryProject(projectRoot);
      const timeMs = project.id === version.id ? verifyMuseLibraryUse(project, row, use) : undefined;
      if (timeMs === undefined) throw changed;
      const assertCurrent = async () => {
        const activeEntry = (await access.library.list(directory)).find(item => item.id === entry.id);
        const packageCurrent = !!activeEntry && activeEntry.definitionId === entry.definitionId &&
          activeEntry.kind === entry.kind && activeEntry.versions.some(item => item.id === version.id);
        await assertSource();
        const current = access.readSnapshot(scope.projectRoot);
        const latest = findUse();
        if (!packageCurrent || current?.openInstanceId !== snapshot.openInstanceId ||
            current?.revision !== snapshot.revision || current?.project.id !== snapshot.project.id ||
            latest?.row !== row || latest?.use !== use) throw unavailable;
      };
      await assertCurrent();
      const museFrame = await access.readMuseLibraryUse({ project, root: projectRoot, sourceVersion, shotId: use.shotId, timeMs }, assertCurrent);
      return { museFrame };
    } catch (error) {
      throw error === changed ? changed : unavailable;
    }
  }
  if (operation.kind === 'muse-search') {
    if (!access.museSearch) throw new Error('当前环境不可联查素材。');
    const museSearch = await access.museSearch(access, directory, snapshot, operation.search);
    const current = access.readSnapshot(scope.projectRoot);
    if (current?.openInstanceId !== snapshot.openInstanceId || current?.revision !== snapshot.revision ||
      current?.project.id !== snapshot.project.id) throw new Error('工程已变化，请重新联查。');
    return { museSearch };
  }
  if (operation.kind === 'inspect-installation' || operation.kind === 'sync-installation') {
    const binding = snapshot.project.libraryInstallations?.find(row => row.id === operation.installationId);
    if (!binding) throw new Error('此资源未安装或已被移除。');
    const target = nativeLibraryDefinitions(snapshot.project, binding.kind, binding.actorId).find(row => row.id === binding.targetId);
    const entry = (await access.library.list(directory, { includeRetired: true }).catch(() => []))
      .find(row => row.id === binding.entryId && row.definitionId === binding.sourceId && row.kind === binding.kind);
    const availableVersion = defaultLibraryVersion(entry);
    const sourceAvailable = !!entry?.versions.some(row => row.id === binding.versionId);
    const reason = nativeLibraryUpgradeReason(snapshot.project, binding);
    const canUpgrade = sourceAvailable && !entry?.retired && !!availableVersion && availableVersion.id !== binding.versionId && !reason;
    if (operation.kind === 'sync-installation') {
      if (!canUpgrade) throw new Error(reason ?? '没有可安全同步的来源版本。');
      const { projectRoot, version } = await access.library.resolveVersion(directory, binding.entryId, availableVersion?.id);
      const selection = await access.resources.selectSourceProject(
        { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
        projectRoot, ['character-action', 'character-pose', 'character-skin'].includes(binding.kind), binding.kind === 'whole-shot',
        { entryId: binding.entryId, versionId: version.id, characterId: binding.sourceId,
          resource: { kind: binding.kind, id: binding.sourceId },
          nativeUpgrade: { installationId: binding.id, recommendation: { kind: binding.kind, id: binding.sourceId,
            ...(binding.actorBinding ? { actionTarget: binding.actorBinding } : {}) } } });
      return { selection };
    }
    return { installation: {
      installationId: binding.id, entryId: binding.entryId, kind: binding.kind, mode: binding.mode,
      installedVersionId: binding.versionId, availableVersionId: defaultLibraryVersion(entry)?.id ?? null, retired: !!entry?.retired,
      localPresent: !!target, localChanged: !!target && libraryDefinitionDigest(snapshot.project, binding.kind, target) !== binding.installedSignature,
      canUpgrade, ...(reason ? { reason } : {}), sourceAvailable, name: target?.name ?? entry?.name ?? '已移除资源',
    } };
  }
  if (operation.kind === 'resource-preview') {
    const resourcePreview = await access.library.previewResource({ sourceProjectRoot: snapshot.projectRoot,
      resource: operation.resource, expectedProject: snapshot.project, offset: operation.offset });
    const latest = access.readSnapshot(scope.projectRoot);
    if (!latest || latest.project.id !== snapshot.project.id || latest.openInstanceId !== snapshot.openInstanceId || latest.revision !== snapshot.revision)
      throw Error('工程已变化，请重新核对资源包。');
    return { resourcePreview };
  }
  if (operation.kind === 'trial-preview') {
    const trialPreview = await access.library.previewTrial({ libraryDirectory: directory, sourceProjectRoot: snapshot.projectRoot,
      characterId: operation.characterId, selection: operation.selection, expectedProject: snapshot.project });
    const latest = access.readSnapshot(scope.projectRoot);
    if (!latest || latest.openInstanceId !== snapshot.openInstanceId || latest.revision !== snapshot.revision)
      throw Error('工程已变化，请重新选取试装部件。');
    return { trialPreview };
  }
  if (operation.kind === 'publish') {
    const published = await access.library.publishCharacter({ ...operation, libraryDirectory: directory,
      sourceProjectRoot: snapshot.projectRoot, expectedProject: snapshot.project });
    access.onPublished?.();
    return { entry: published.entry };
  }
  if (operation.kind === 'publish-resource') {
    const published = await access.library.publishResource({ ...operation, libraryDirectory: directory,
      sourceProjectRoot: snapshot.projectRoot, expectedProject: snapshot.project });
    access.onPublished?.();
    return { entry: published.entry };
  }
  if (operation.kind === 'sync') {
    if (operation.proposalPartId && (operation.impactScope?.kind !== 'instance' || !operation.versionId)) {
      throw new Error('请选择确切的认可版本、一个旧镜实例和一个来源部件。');
    }
    if (operation.impactScope && (operation.partMap || operation.resetSlots)) {
      throw new Error('旧镜影响只比较可验证的原对应；不接受全局同步的对应或重置。');
    }
    const character = snapshot.project.characters.find(item => item.id === operation.characterId);
    const link = character?.importProvenance?.library;
    if (!character || !link || !access.readLibraryProject) throw new Error('此角色未关联已安装的资源来源。');
    if (link.mode === 'independent') throw new Error('独立角色不接收旧来源的更新。');
    const prior = await access.library.resolveVersion(directory, link.entryId, link.versionId);
    const selected = operation.selectedArtwork;
    const matchArtwork = async (artwork: NonNullable<typeof selected>) => {
      if (operation.versionId || operation.impactScope?.kind !== 'episode' || prior.entry.retired)
        throw Error('请先核对所选元件在本集的影响。');
      const index = prior.entry.versions.findIndex(item => item.id === prior.version.id);
      for (const item of prior.entry.versions.slice(index + 1).reverse()) {
        if (item.review !== 'approved') continue;
        // One unavailable release cannot block an older, independently verified match.
        const candidate = await access.library.resolveVersion(directory, link.entryId, item.id).catch(() => undefined);
        if (!candidate) continue;
        const pack = candidate.reviewedProject;
        if (!pack || candidate.version.review !== 'approved') continue;
        // An approved package contains the selected character's dependencies.
        // Compare both the archive contents and the exact symbol, never a display name.
        if (pack.animations.some(({ source }) => source.sha256 === artwork.sha256 &&
          source.sourceLibraryItemName === artwork.libraryItemName) ||
          pack.assets.some(asset => asset.kind === 'image' && asset.flaSnapshot?.sourceSha256 === artwork.sha256 &&
            asset.flaSnapshot.sourceLibraryItemName === artwork.libraryItemName)) return candidate;
      }
      throw Error('未找到所选元件对应的认可版本，原画稿已保留。');
    };
    const latest = selected ? await matchArtwork(selected) :
      await access.library.resolveVersion(directory, link.entryId, operation.versionId);
    if (!usableLibraryVersion(latest.version)) throw new Error('试装尚未认可，不能同步。');
    if (latest.entry.versions.findIndex(item => item.id === latest.version.id) <
        latest.entry.versions.findIndex(item => item.id === prior.version.id)) throw new Error('只能跟随比当前版本新的发布。');
    const readEarlier = access.readLibraryProject;
    // A reviewed baseline was already read and sealed in resolveVersion. Do
    // not reopen it and accidentally compare against newer on-disk bytes.
    const previous = prior.reviewedProject ?? await readEarlier(prior.projectRoot);
    const next = latest.reviewedProject ?? await readEarlier(latest.projectRoot);
    const earlierVersions = new Map(await Promise.all([...new Set(Object.values(link.pendingSlots ?? {}))].map(async id => {
      try {
        const resolved = await access.library.resolveVersion(directory, link.entryId, id);
        return [id, resolved.reviewedProject ?? await readEarlier(resolved.projectRoot)] as const;
      } catch { return [id, null] as const; }
    })).then(rows => rows.filter((row): row is readonly [string, typeof previous] => row[1] !== null)));
    const context = { earlierVersions, partMap: operation.partMap,
      resetSlots: new Set(operation.resetSlots?.map(slot => librarySlotKey(slot.sourcePartId, slot.skinId))) };
    const sync = previewResourceLibraryCharacterSync(snapshot.project, character.id, previous, next, context);
    if (operation.impactScope) {
      if (latest.version.review !== 'approved' || !latest.reviewedProject || latest.entry.retired ||
        latest.version.id === prior.version.id) throw new Error('请选择更新且已认可的角色版本查看旧镜影响。');
      const localScope = operation.impactScope.kind === 'series' ? { kind: 'episode' as const } : operation.impactScope;
      const localImpact = previewLibraryCharacterShotImpact(snapshot.project, previous, next, character.id, localScope, sync.changes, latest.version.restrictedArtworkUses);
      let occurrenceImpact = { ...localImpact, scope: operation.impactScope };
      if (operation.impactScope.kind === 'series') {
        const seriesId = snapshot.project.seriesTemplate?.spec.seriesId;
        if (!seriesId) throw Error('当前工程没有系列来源；可继续检查本集。');
        const roots = await access.library.knownProjectRoots(link.entryId);
        if ((roots?.length ?? 0) > 32) throw Error('已登记系列工程过多，请逐集打开并核对。');
        const currentRoot = await realpath(snapshot.projectRoot);
        const rows = localImpact.rows.map(row => ({ ...row, projectId: snapshot.project.id, projectName: snapshot.project.name, currentProject: true }));
        let unavailableProjectCount = 0;
        for (const root of roots ?? []) {
          if (root === currentRoot) continue;
          try {
            if (await realpath(root) !== root || !((await lstat(path.join(root, 'project.json'))).isFile()) ||
                (await lstat(path.join(root, 'project.json'))).isSymbolicLink()) throw Error('工程位置变化');
            const saved = await readEarlier(root);
            if (saved.seriesTemplate?.kind !== 'episode' || saved.seriesTemplate.spec.seriesId !== seriesId) continue;
            for (const actor of saved.characters) {
              const historical = actor.importProvenance?.library;
              if (historical?.entryId !== link.entryId || historical.mode === 'independent' ||
                  actor.importProvenance?.sourceDefinitionId !== character.importProvenance?.sourceDefinitionId) continue;
              const installedIndex = latest.entry.versions.findIndex(row => row.id === historical.versionId);
              if (installedIndex < 0) throw Error('原版本不可核对');
              if (installedIndex >= latest.entry.versions.findIndex(row => row.id === latest.version.id)) continue;
              const loaded = await access.library.resolveVersion(directory, link.entryId, historical.versionId);
              const before = loaded.reviewedProject ?? await readEarlier(loaded.projectRoot);
              const comparison = previewResourceLibraryCharacterSync(saved, actor.id, before, next);
              const impact = previewLibraryCharacterShotImpact(saved, before, next, actor.id, { kind: 'episode' }, comparison.changes, latest.version.restrictedArtworkUses);
              rows.push(...impact.rows.map(row => ({ ...row, projectId: saved.id, projectName: saved.name, currentProject: false })));
              if (rows.length > 32) throw Error(OLD_SHOT_IMPACT_SCOPE_LIMIT);
            }
          } catch (error) {
            if (error instanceof Error && error.message === OLD_SHOT_IMPACT_SCOPE_LIMIT) throw error;
            unavailableProjectCount++;
          }
        }
        occurrenceImpact = { scope: operation.impactScope, rows, registryAvailable: roots !== null, knownProjectCount: roots?.length ?? 0,
          unavailableProjectCount } as typeof occurrenceImpact;
      }
      const proposal = operation.proposalPartId && operation.impactScope.kind === 'instance' &&
        await verifyOldShotArtworkProposal(snapshot, localImpact, operation.impactScope, operation.proposalPartId);
      const current = access.readSnapshot(scope.projectRoot);
      if (current?.project.id !== snapshot.project.id || current.projectRoot !== snapshot.projectRoot || current.revision !== snapshot.revision ||
        current.openInstanceId !== snapshot.openInstanceId) throw new Error('工程已变化，请重新检查旧镜。');
      const report = { ...sync, changes: [], occurrenceImpact, ...(proposal && { verifiedArtworkProposal: proposal }) };
      // Allow headroom for the CLI envelope and never return a truncated report.
      if (Buffer.byteLength(JSON.stringify(report)) > 480 * 1024) throw new Error(OLD_SHOT_IMPACT_SCOPE_LIMIT);
      return { sync: report };
    }
    if (latest.entry.retired) return { sync, retired: true };
    if (link.mode !== 'follow' || latest.version.id === prior.version.id && !link.pendingSlots && !sync.changes.some(row => row.status === 'update')) return { sync };
    await access.library.rememberProject(link.entryId, snapshot.projectRoot);
    const selection = await access.resources.selectSourceProject(
      { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
      latest.projectRoot, false, false, { entryId: link.entryId, versionId: latest.version.id, characterId: latest.characterId, reviewedDigest: latest.version.reviewedDigest,
        sync: { installedCharacterId: character.id, previous, context } });
    return { selection, sync };
  }
  const { projectRoot, characterId, entry, version } = await access.library.resolveVersion(directory, operation.entryId, operation.versionId);
  if (entry.retired) throw new Error('此条目已经退役，现有工程保留原版本。');
  if (!usableLibraryVersion(version)) throw new Error('试装尚未认可，不能安装。');
  await access.library.rememberProject(operation.entryId, snapshot.projectRoot);
  const selection = await access.resources.selectSourceProject(
    { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
    projectRoot, ['character-action', 'character-pose', 'character-skin'].includes(entry.kind), entry.kind === 'whole-shot', { entryId: entry.id, versionId: version.id,
      characterId, mode: operation.mode, reviewedDigest: version.reviewedDigest, resource: { kind: entry.kind, id: entry.definitionId } });
  return { selection };
}


async function verifyOldShotArtworkProposal(
  snapshot: AssetImportRevisionSnapshot & { projectRoot: string },
  impact: ReturnType<typeof previewLibraryCharacterShotImpact>,
  { shotId, layerId }: { shotId: string; layerId: string },
  sourcePartId: string,
) {
  const candidate = impact.rows.find(row => row.shotId === shotId && row.layerId === layerId)?.parts.find(part =>
    part.sourcePartId === sourcePartId && !part.skinId && part.status === 'available');
  if (!candidate?.artwork || !candidate.localPartId) throw new Error('此部件没有经过认可版本核对的本地画稿；保留原样。');
  const { project } = snapshot;
  const { originalAssetId, replacementAssetId } = candidate.artwork;
  const selected = new Set([originalAssetId, replacementAssetId]);
  const images = project.assets.filter(asset => selected.has(asset.id) && asset.kind === 'image' && asset.sha256);
  const artworkChanged = (cause?: unknown) => new Error('本地原画或认可版画稿已变化；保留旧镜。', { cause });
  if (images.length !== 2) throw artworkChanged();
  const verified = await (async () => {
    // The active project root can sit under a Windows junction. Match the
    // library publisher's canonical root before sealing; the seal still rejects
    // redirected descendants and changed bytes.
    const root = snapshot.projectRoot;
    if (!(await lstat(root)).isDirectory()) throw new Error('当前工程根目录不可直接读取。');
    return sealReviewedLibraryMedia(await realpath(root), { ...project, assets: images });
  })().catch(error => { throw artworkChanged(error); });
  const original = verified.assets.find(asset => asset.id === originalAssetId);
  const replacement = verified.assets.find(asset => asset.id === replacementAssetId);
  if (!original?.sha256 || !replacement?.sha256) throw artworkChanged();

  const target = { layerId, partId: candidate.localPartId };
  planReadOnlyShotArtworkComparison(project, shotId, target, candidate.artwork);
  return { status: 'verified-read-only' as const, revision: snapshot.revision, shotId, layerId, sourcePartId,
    localPartId: target.partId, original: { id: original.id, sha256: original.sha256 },
    replacement: { id: replacement.id, sha256: replacement.sha256 } };
}
