import { adoptApprovedArtwork } from './adoptApprovedArtwork';
import { prepareApprovedArtworkShotPreview, type ApprovedArtworkBitmap, type ApprovedArtworkShotPreview } from './approvedArtworkShotPreview';
import { ApprovedArtworkComparison, type ApprovedArtworkComparisonScope } from './ApprovedArtworkComparison';
import './arsenal-dock.css';
import { ArsenalNotesDialog } from './ArsenalNotesDialog';
import { FlaSymbolBrowser } from './FlaSymbolBrowser';
import type { PlaceLibrarySymbol } from './placeLibrarySymbol';
import { MuseSearchPanel } from './MuseSearchPanel';
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { defaultLibraryVersion, usableLibraryVersion, type ResourceLibraryEntry, type ResourceLibraryNativeRequest, type ResourceLibraryNativeResponse, type ResourceLibraryResourceKind, type ResourcePackagePreview, type TrialPublicationPreview, type TrialPartSelection } from '../../../shared/resource-library-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editNativeLibraryMode, nativeLibraryDefinitions } from '../../../domain/services/NativeResourceLibraryInstallation';
import { nativeActorResources } from '../../../domain/services/ProjectActorResourceTransfer';
import { setResourceLibraryCharacterMode } from '../../../domain/services/ResourceLibraryCharacterSync';
import { DEFAULT_RESOURCE_LIBRARY_MODE, type ResourceLibraryMode } from '../../../domain/models/importProvenance';
import { NotebookPen, PanelLeftClose } from 'lucide-react';
import { Button, IconButton, useConfirmDialog } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { ProjectResourceImportSessionState } from './ProjectResourceImportDialog';

type SyncPlan = Extract<ResourceLibraryNativeResponse, { status: 'sync-plan' }>['sync'];
type OldShotImpact = NonNullable<SyncPlan['occurrenceImpact']>;
type OldShotImpactRow = OldShotImpact['rows'][number];
type PurgePlan = Extract<ResourceLibraryNativeResponse, { status: 'purge-plan' }>['plan'];
type PurgeTarget = { libraryToken: string; entryId: string; versionId: string; name: string; versionNumber: number };
const samePurgeTarget = (a: PurgeTarget | undefined, b: PurgeTarget | undefined) =>
  !!a && !!b && a.libraryToken === b.libraryToken && a.entryId === b.entryId && a.versionId === b.versionId;

type Catalog = { offline?: true; resultsUnavailable?: true; libraryToken: string; directoryName: string; entries: ResourceLibraryEntry[] };

const resourceNames: Record<ResourceLibraryResourceKind, string> = {
  character: '角色', image: '图片', audio: '声音', animation: 'Graphic / 动画', 'whole-shot': '完整镜头', composition: '可编辑合成',
  'shot-template': '镜头模板', 'shared-scene': '共享布景', 'animation-segment': '动画片段', 'motion-preset': '运动预设',
  'action-recipe': '表演配方', 'universal-motion': '通用动作', 'character-action': '角色动作', 'character-pose': '身体姿态', 'character-skin': '角色皮肤',
};
type NamedResource = { id: string; name: string; kind: ResourceLibraryResourceKind };

export function LocalResourceLibraryDialog({ snapshot, onClose, onSelect, onPreviewApprovedArtwork, onPlaceFlaSymbol, dockTarget }: {
  dockTarget?: RefObject<HTMLElement | null>;
  onPlaceFlaSymbol?: PlaceLibrarySymbol;
  snapshot: EditorProjectSnapshot;
  onClose(): void;
  onSelect(session: ProjectResourceImportSessionState): void;
  onPreviewApprovedArtwork?(preview: ApprovedArtworkShotPreview): boolean;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [showNotes, setShowNotes] = useState(false);
  const [showSymbols, setShowSymbols] = useState(false);
  const [movedShelf, setMovedShelf] = useState('');
  const [docked, setDocked] = useState(false);
  const [portal] = useState(() => document.createElement('div'));
  // Move one host between the two layouts. Switching the React portal target
  // itself would tear down the active preview, focus and scroll position.
  useLayoutEffect(() => {
    const target = docked && dockTarget?.current;
    portal.className = target ? 'arsenal-dock-host' : '';
    (target || document.body).appendChild(portal);
    return () => { portal.remove(); };
  }, [docked, dockTarget, portal]);
  const lastSymbolSearch = useRef({ phrase: '', deep: false });
  const liveCatalog = useRef<Catalog | undefined>(undefined);
  useLayoutEffect(() => { liveCatalog.current = catalog; }, [catalog]);
  const [selected, setSelected] = useState('');
  const [importMode, setImportMode] = useState<ResourceLibraryMode | ''>('');
  const [installation, setInstallation] = useState<Extract<ResourceLibraryNativeResponse, { status: 'installation' }>['installation']>();
  const [versionId, setVersionId] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [tag, setTag] = useState('');
  const [showRetired, setShowRetired] = useState(false);
  const [checkedPurge, setCheckedPurge] = useState<{ plan: PurgePlan; target: PurgeTarget }>();
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const purgeGeneration = useRef(0);
  const purgeSelection = useRef<PurgeTarget | undefined>(undefined);
  const invalidatePurge = () => {
    purgeGeneration.current += 1;
    setCheckedPurge(undefined);
  };
  const [notice, setNotice] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [characterId, setCharacterId] = useState(snapshot.project.characters[0]?.id ?? '');
  const [resourceChoice, setResourceChoice] = useState('');
  const [packagePreview, setPackagePreview] = useState<{ preview: ResourcePackagePreview; revision: number; libraryToken: string }>();
  const [typeFilter, setTypeFilter] = useState('');
  const [pendingReview, setPendingReview] = useState(false);
  const [trialOccurrence, setTrialOccurrence] = useState('');
  const [trialParts, setTrialParts] = useState<string[]>([]);
  const [trialHidden, setTrialHidden] = useState<string[]>([]);
  const [trialFrame, setTrialFrame] = useState('0');
  const [trialProof, setTrialProof] = useState<{ preview: TrialPublicationPreview; revision: number; libraryToken: string }>();
  const [publishTags, setPublishTags] = useState('');
  const [publishCategory, setPublishCategory] = useState('角色');
  const [editName, setEditName] = useState('');
  const selectEntry = (entry: ResourceLibraryEntry, version = '') => {
    invalidatePurge();
    setImportMode('');
    setSelected(entry.id);
    setVersionId(version);
    setEditName(entry.name);
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [syncResult, setSyncResult] = useState<SyncPlan>();
  const [occurrenceReport, setOccurrenceReport] = useState<{
    revision: number; projectRoot: string; instanceId: number; catalog: Catalog;
    impact: OldShotImpact; characterId: string; entryId: string; versionId: string;
  }>();
  const [artworkComparison, setArtworkComparison] = useState<ApprovedArtworkComparisonScope & { report: NonNullable<typeof occurrenceReport>; refreshProof: () => Promise<ApprovedArtworkComparisonScope['proof']> }>();
  const startingArtworkComparison = useRef(false);
  const artworkPreviewRequest = useRef<object | undefined>(undefined);
  const [impactShot, setImpactShot] = useState('');
  const [impactSelectedShots, setImpactSelectedShots] = useState<string[]>([]);
  const [impactInstance, setImpactInstance] = useState('');
  const [artworkPreviewed, setArtworkPreviewed] = useState<NonNullable<SyncPlan['verifiedArtworkProposal']>>();
  const impact = occurrenceReport?.revision === snapshot.revision && occurrenceReport.projectRoot === snapshot.projectRoot &&
    occurrenceReport.instanceId === editorProjectStore.getProjectInstanceId() && occurrenceReport.catalog === catalog
    ? occurrenceReport.impact : undefined;
  const currentComparison = impact && artworkComparison?.report === occurrenceReport && artworkComparison?.stillCurrent()
    ? artworkComparison : undefined;
  const [syncSelection, setSyncSelection] = useState<ProjectResourceImportSessionState>();
  const [partChoices, setPartChoices] = useState<Record<string, string>>({});
  const pendingPublication = useRef<{ key: string; id: string } | null>(null);
  const currentInstance = useRef(editorProjectStore.getProjectInstanceId()).current;
  const initialProjectRoot = useRef(snapshot.projectRoot).current;
  const alive = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const dismissMuseStill = useRef<(() => void) | undefined>(undefined);
  const titleId = useId();
  const entry = catalog?.entries.find(item => item.id === selected);
  const installed = snapshot.project.characters.flatMap(character => character.importProvenance?.library
    ? [{ character, link: character.importProvenance.library }] : []);
  function approvedUpdate(link: (typeof installed)[number]['link']) {
    const source = catalog?.entries.find(item => item.id === link.entryId);
    const index = source?.versions.findIndex(version => version.id === link.versionId) ?? -1;
    return index < 0 || source?.retired || link.mode === 'independent' ? undefined : source?.versions.slice(index + 1)
      .filter(version => version.review === 'approved').at(-1);
  }
  const { project } = snapshot;
  const trialActor = project.characters.find(row => row.id === characterId && row.mode === 'adaptive-parts');
  const trials = trialActor?.mode === 'adaptive-parts' && !trialActor.borrowedRig ? project.shots.flatMap(shot => shot.sharedSceneLink ? [] :
    shot.layers.flatMap(layer => layer.source.kind === 'character' && layer.source.characterId === characterId &&
      layer.characterAppearance?.rig && layer.characterAppearance.rig.supplementVisibility && !layer.characterAppearance.rigless
      ? [{ shot, layer, rig: layer.characterAppearance.rig }] : [])) : [];
  const trial = trials.find(row => row.layer.id === trialOccurrence);
  const originalPartIds = new Set(trialActor?.mode === 'adaptive-parts' ? trialActor.parts.map(row => row.partId) : []);
  const trialSelection = (): TrialPartSelection | undefined => trial ? { shotId: trial.shot.id, layerId: trial.layer.id, partIds: trialParts,
    hidePartIds: trialHidden, frameMs: Number(trialFrame) } : undefined;
  const proofReady = !!trial && trialProof?.revision === snapshot.revision && trialProof.libraryToken === catalog?.libraryToken &&
    trialProof.preview.characterId === characterId && JSON.stringify(trialProof.preview.selection) === JSON.stringify(trialSelection());
  const clearTrial = () => { setTrialOccurrence(''); setTrialParts([]); setTrialHidden([]); setTrialFrame('0'); setTrialProof(undefined); };
  const typedSources: NamedResource[] = [
    ...nativeActorResources(project).map(({ kind, actor, definition }) => ({ kind, id: definition.id, name: `${actor.name} · ${definition.name}` })),
    ...project.characters.flatMap(actor => (actor.actions ?? []).flatMap(action =>
      'instanceScope' in action && action.instanceScope ? [] : [{ id: action.id, name: `${actor.name} · ${action.name}`, kind: 'character-action' as const }])),
    ...project.assets.filter(asset => asset.kind === 'audio' || asset.kind === 'image' &&
      !asset.flaGraphicFrame && (asset.usage === 'background' || asset.usage === 'prop'))
      .map(asset => ({ id: asset.id, name: asset.name, kind: asset.kind === 'audio' ? 'audio' as const : 'image' as const })),
    ...([
      ['animation', project.animations], ['whole-shot', project.shots], ['composition', project.compositions], ['shot-template', project.shotTemplates], ['shared-scene', project.sharedScenes],
      ['animation-segment', project.animationSegments], ['motion-preset', project.userMotionPresets],
      ['action-recipe', project.actionRecipes], ['universal-motion', project.universalMotions],
    ] as const).flatMap(([kind, rows]) => (rows ?? []).map(({ id, name }) => ({ id, name, kind }))),
  ];
  const chosenResource = typedSources.find(item => `${item.kind}:${item.id}` === resourceChoice);
  const query = search.normalize('NFKC').trim().toLowerCase();
  const entries = catalog?.entries.filter(item =>
    (!typeFilter || item.kind === typeFilter) && (showRetired || !item.retired) && (!query || [item.name, item.category, ...item.tags].some(value => value.normalize('NFKC').toLowerCase().includes(query))) &&
    (!category || item.category === category) && (!tag || item.tags.includes(tag)) && (!favoriteOnly || item.favorite)) ?? [];
  const activeVersion = entry?.versions.find(row => row.id === versionId) ?? defaultLibraryVersion(entry) ?? entry?.versions.at(-1);
  const visibleVersion = activeVersion ? entry!.versions.indexOf(activeVersion) : -1;
  const purgeTarget = catalog && entry?.retired && entries.some(item => item.id === entry.id) && visibleVersion >= 0
    ? { libraryToken: catalog.libraryToken, entryId: entry.id, versionId: entry.versions[visibleVersion]!.id,
      name: entry.name, versionNumber: visibleVersion + 1 } : undefined;
  useLayoutEffect(() => { purgeSelection.current = purgeTarget; });
  const purgePlan = samePurgeTarget(checkedPurge?.target, purgeTarget) ? checkedPurge?.plan : undefined;
  const isCurrent = () => {
    const live = editorProjectStore.getSnapshot();
    return alive.current && live?.projectRoot === initialProjectRoot && live.project.id === snapshot.project.id &&
      editorProjectStore.getProjectInstanceId() === currentInstance;
  };
  const scope = () => {
    const current = editorProjectStore.getSnapshot();
    if (!current || currentInstance === null || !isCurrent()) throw new Error('工程已切换，请重新打开资源库。');
    return { projectRoot: current.projectRoot, project: current.project, baseRevision: current.revision, openInstanceId: currentInstance };
  };
  useEffect(() => {
    alive.current = true;
    const opener = document.activeElement;
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
    let cancelled = false;
    const api = window.pandaStage.projectResourceImport.library;
    void api?.({ kind: 'resume' }).then(result => {
      if (!cancelled && isCurrent() && result.status === 'catalog') {
        if (!liveCatalog.current && result.offline) setShowSymbols(true);
        setCatalog(previous => previous ?? result);
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      alive.current = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  async function operate(build: () => ResourceLibraryNativeRequest) {
    const api = window.pandaStage.projectResourceImport.library;
    if (!api || busy || startingArtworkComparison.current || !isCurrent()) return;
    setArtworkComparison(undefined);
    setBusy(true);
    setCheckedPurge(undefined);
    setInstallation(undefined);
    setNotice('');
    setSyncResult(undefined);
    setSyncSelection(undefined);
    setError('');
    try {
      const request = build();
      if (request.kind === 'resource-preview') setPackagePreview(undefined);
      const generation = purgeGeneration.current;
      const target = request.kind === 'purge-plan' ? purgeSelection.current : undefined;
      if (request.kind === 'purge-plan' && (!target || request.libraryToken !== target.libraryToken ||
          request.entryId !== target.entryId || request.versionId !== target.versionId)) return;
      const response = await api(request);
      if (!isCurrent()) return;
      if (response.status === 'error') setError(response.message);
      if (response.status === 'catalog') {
        setMovedShelf(request.kind === 'shelf-open' ? response.libraryToken : '');
        setCatalog(response);
        setSelected('');
        setVersionId('');
        setCategory('');
        setTag('');
      }
      if (response.status === 'resource-preview' && request.kind === 'resource-preview') {
        const latest = editorProjectStore.getSnapshot();
        if (latest?.revision === request.scope.baseRevision && liveCatalog.current?.libraryToken === request.libraryToken &&
            response.resourcePreview.resource.id === request.resource.id && response.resourcePreview.resource.kind === request.resource.kind)
          setPackagePreview({ preview: response.resourcePreview, revision: latest.revision, libraryToken: request.libraryToken });
      }
      if (response.status === 'trial-preview' && request.kind === 'trial-preview') {
        const latest = editorProjectStore.getSnapshot();
        if (latest?.revision === request.scope.baseRevision && liveCatalog.current?.libraryToken === request.libraryToken)
          setTrialProof({ preview: response.trialPreview, revision: request.scope.baseRevision, libraryToken: request.libraryToken });
      }
      if (response.status === 'entry') {
        if (request.kind === 'publish' && request.trial) clearTrial();
        if (request.kind === 'publish-resource' || request.kind === 'publish') pendingPublication.current = null;
        const updated = response.entry;
        setCatalog(previous => previous ? {
          ...previous,
          entries: [...previous.entries.filter(item => item.id !== updated.id), updated],
        } : previous);
        setSelected(updated.id);
        setEditName(updated.name);
        setVersionId(request.kind === 'publish' && request.pendingReview
          ? updated.versions.find(row => row.requestId === request.requestId)?.id ?? '' : '');
      }
      if (response.status === 'sync-plan') {
        if (request.kind === 'sync' && request.impactScope && response.sync.occurrenceImpact) {
          const latest = editorProjectStore.getSnapshot();
          if (!catalog || liveCatalog.current !== catalog || catalog.libraryToken !== request.libraryToken ||
            latest?.projectRoot !== request.scope.projectRoot || latest.revision !== request.scope.baseRevision ||
            currentInstance !== request.scope.openInstanceId) return;
          setOccurrenceReport({ revision: latest.revision, projectRoot: latest.projectRoot,
            instanceId: request.scope.openInstanceId, catalog, impact: response.sync.occurrenceImpact,
            characterId: response.sync.characterId, entryId: response.sync.entryId, versionId: response.sync.availableVersionId });
          setSyncResult(undefined);
          setSyncSelection(undefined);
        } else {
          setOccurrenceReport(undefined);
          setSyncResult(response.sync);
        }
        if (response.retired) setNotice('此来源已退役，保持当前版本，不会同步。');
      }
      if (response.status === 'installation') setInstallation(response.installation);
      if (response.status === 'purge-plan' && target && generation === purgeGeneration.current &&
          samePurgeTarget(target, purgeSelection.current) && response.plan.entryId === target.entryId &&
          response.plan.versionId === target.versionId) setCheckedPurge({ plan: response.plan, target });
      if (response.status === 'purged') {
        setCatalog(previous => previous ? { ...previous, entries: previous.entries.flatMap(item =>
          item.id === response.entryId ? response.entry ? [response.entry] : [] : [item]) } : previous);
        setSelected(response.entry?.id ?? '');
        setVersionId('');
        setNotice(response.residual ? '已从目录移除，但磁盘上仍有文件未能清理。' : '已永久清理资源版本。');
      }
      if (response.status === 'source') {
        const result = response.selection;
        if (!result.ok) setError(result.error.message);
        else if (result.status === 'selected') {
          const selection = { sourceToken: result.sourceToken, sourceProjectName: result.sourceProjectName, items: result.items, ...(result.recommendedResource ? { recommendedResource: result.recommendedResource } : {}),
            ...(result.preferVerifiedAssetReuse ? { preferVerifiedAssetReuse: result.preferVerifiedAssetReuse } : {}) };
          if (response.sync) {
            setSyncResult(response.sync);
            setSyncSelection(selection);
          } else onSelect(selection);
        }
      }
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : '资源库操作失败。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function confirmPurge() {
    if (!checkedPurge?.plan.canPurge || busy || !isCurrent() ||
        !samePurgeTarget(checkedPurge.target, purgeSelection.current)) return;
    const { target } = checkedPurge;
    const generation = purgeGeneration.current;
    const confirmed = await requestConfirm({
      title: '永久删除资源版本',
      description: `永久删除「${target.name}」第 ${target.versionNumber} 版的库文件？此操作无法撤销。`,
      confirmLabel: '永久删除',
      danger: true,
    });
    if (!confirmed || !isCurrent() || generation !== purgeGeneration.current ||
        !samePurgeTarget(target, purgeSelection.current)) return;
    await operate(() => ({ kind: 'purge', libraryToken: target.libraryToken, entryId: target.entryId,
      versionId: target.versionId, confirmPermanent: true }));
  }

  const choose = () => void operate(() => ({ kind: 'choose' }));
  const publish = (event: FormEvent) => {
    event.preventDefault();
    if (!catalog || !characterId || trialOccurrence && !proofReady) return;
    void operate(() => {
      const context = scope();
      const selectedTrial = trialOccurrence && proofReady && trialProof ? { selection: trialProof.preview.selection, expectedDigest: trialProof.preview.digest } : undefined;
      const requestId = publicationId([catalog.libraryToken, context.baseRevision, characterId, publishCategory, publishTags, Number(pendingReview || !!selectedTrial), selectedTrial?.expectedDigest ?? '']);
      return { kind: 'publish', libraryToken: catalog.libraryToken, scope: context, characterId, requestId, ...((pendingReview || selectedTrial) && { pendingReview: true as const }),
        ...(selectedTrial && { trial: selectedTrial }),
        category: publishCategory, tags: [...new Set(publishTags.split(/[、,，]/u).map(value => value.trim()).filter(Boolean))] };
    });
  };

  function publicationId(parts: Array<string | number>) {
    const key = JSON.stringify(parts);
    if (pendingPublication.current?.key !== key) pendingPublication.current = { key, id: crypto.randomUUID() };
    return pendingPublication.current.id;
  }

  const publishResource = (event: FormEvent) => {
    event.preventDefault();
    if (!catalog) return;
    const current = typedSources.find(item => `${item.kind}:${item.id}` === resourceChoice);
    if (!current) return;
    void operate(() => {
      const context = scope();
      const requestId = publicationId([catalog.libraryToken, context.baseRevision, current.kind, current.id]);
      return { kind: 'publish-resource', libraryToken: catalog.libraryToken, scope: context,
        resource: { kind: current.kind, id: current.id }, category: resourceNames[current.kind], requestId };
    });
  };

  function packageDetails(resource: { kind: ResourceLibraryResourceKind; id: string }) {
    if (!catalog || !resource.id || !isCurrent()) return null;
    const report = packagePreview?.revision === snapshot.revision && packagePreview.libraryToken === catalog.libraryToken &&
      packagePreview.preview.resource.id === resource.id && packagePreview.preview.resource.kind === resource.kind ? packagePreview.preview : undefined;
    const inspect = (offset = 0) => void operate(() => ({ kind: 'resource-preview', libraryToken: catalog.libraryToken, scope: scope(), resource: { kind: resource.kind, id: resource.id }, offset }));
    return <section aria-label="单类资源包范围">
      <Button type="button" variant="secondary" disabled={busy || snapshot.dirty} onClick={() => inspect()}>核对资源包内容与授权</Button>
      {report && <details open>
        <summary>{report.name} · {report.total} 项素材依赖</summary>
        <p>来源工程：{report.sourceName} · 工程描述约 {report.metadataBytes} 字节 · 本次可查原件 {report.availableAssetBytes} 字节</p>
        <p>缺件 {report.missing} · 待核对 {report.unverified} · 已记录限制转交 {report.restricted}。文件大小不是字节内容验证。</p>
        <ul>{report.assets.map(row => <li key={row.assetId}>{row.name} · {row.relativePath} · {row.availability === 'available' ? row.bytes + ' 字节' : row.availability === 'missing' ? '缺件' : '原件待核对'} · {row.distribution === 'restricted' ? '限制转交' : row.distribution === 'allowed' ? '来源已记允许转交，接收端仍须另核' : '转交授权待核对'}</li>)}</ul>
        {report.offset > 0 && <Button type="button" variant="secondary" disabled={busy} onClick={() => inspect(Math.max(0, report.offset - 48))}>上一批资源依赖</Button>}
        {report.offset + report.assets.length < report.total && <Button type="button" variant="secondary" disabled={busy} onClick={() => inspect(report.offset + 48)}>下一批资源依赖</Button>}
      </details>}
      <small>仅所选可编辑资源及正式依赖，不附可重建缓存、私人许可理由或项目授权；接收方需另行核对使用权，不是完整迁移包。</small>
    </section>;
  }

  async function compareOldShotArtwork(row: OldShotImpactRow, part: OldShotImpactRow['parts'][number]) {
    const report = impact && occurrenceReport;
    const artwork = part.artwork;
    const api = window.pandaStage.projectResourceImport.library;
    if (!report || !api || busy || startingArtworkComparison.current || part.status !== 'available' ||
        !artwork || !part.localPartId) return;
    const stillCurrent = () => isCurrent() && liveCatalog.current === report.catalog &&
      editorProjectStore.getSnapshot()?.revision === report.revision;
    if (!stillCurrent()) return;
    startingArtworkComparison.current = true;
    setBusy(true);
    setError('');
    setArtworkComparison(undefined);
    const refreshProof = async () => {
      if (!stillCurrent()) throw new Error('工程或资源库已变化，请重新核对画稿。');
      const response = await api({ kind: 'sync', libraryToken: report.catalog.libraryToken, scope: scope(),
        characterId: report.characterId, versionId: report.versionId,
        impactScope: { kind: 'instance', shotId: row.shotId, layerId: row.layerId }, proposalPartId: part.sourcePartId });
      if (!stillCurrent()) throw new Error('工程或资源库已变化，请重新核对画稿。');
      if (response.status === 'error') throw new Error(response.message);
      const proof = response.status === 'sync-plan' && !response.retired &&
        response.sync.characterId === report.characterId && response.sync.entryId === report.entryId &&
        response.sync.availableVersionId === report.versionId ? response.sync.verifiedArtworkProposal : undefined;
      if (!proof || proof.revision !== report.revision || proof.shotId !== row.shotId || proof.layerId !== row.layerId ||
          proof.sourcePartId !== part.sourcePartId || proof.localPartId !== part.localPartId ||
          proof.original.id !== artwork.originalAssetId || proof.replacement.id !== artwork.replacementAssetId) {
        throw new Error('画稿对应已变化，请重新核对旧镜。');
      }
      return proof;
    };
    try {
      const proof = await refreshProof();
      setArtworkComparison({ report, proof, projectRoot: report.projectRoot, stillCurrent, refreshProof,
        title: [row.shotName, row.layerName, part.name].join(' · ') });
    } catch (cause) {
      if (stillCurrent()) setError(cause instanceof Error ? cause.message : '暂时无法核对画稿。');
    } finally {
      startingArtworkComparison.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  async function previewOldShotArtwork(candidate: boolean, bitmaps: readonly ApprovedArtworkBitmap[]) {
    const selected = currentComparison;
    if (!selected || !onPreviewApprovedArtwork || busy || startingArtworkComparison.current || !selected.stillCurrent()) return;
    startingArtworkComparison.current = true;
    setBusy(true);
    setError('');
    const request = {};
    artworkPreviewRequest.current = request;
    const requestCurrent = () => artworkPreviewRequest.current === request && selected.stillCurrent();
    try {
      const fresh = await selected.refreshProof();
      const current = editorProjectStore.getSnapshot();
      if (!current || !requestCurrent()) return;
      const preview = prepareApprovedArtworkShotPreview(current, selected.report.instanceId, selected.proof, fresh, bitmaps, candidate,
        request => window.pandaStage.assets.readCanvasImage(request));
      if (!onPreviewApprovedArtwork(preview)) throw new Error('暂时不能打开所选旧镜的播放器。');
      if (candidate) setArtworkPreviewed(selected.proof);
    } catch (cause) {
      if (requestCurrent()) setError(cause instanceof Error ? cause.message : '暂时无法在旧镜试看。');
    } finally {
      if (artworkPreviewRequest.current === request) artworkPreviewRequest.current = undefined;
      startingArtworkComparison.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  async function adoptOldShotArtwork() {
    const selected = currentComparison;
    if (!selected || artworkPreviewed !== selected.proof || busy || startingArtworkComparison.current || !selected.stillCurrent()) return;
    startingArtworkComparison.current = true;
    setBusy(true);
    setError('');
    try {
      const approved = await adoptApprovedArtwork({ proof: selected.proof, projectId: snapshot.project.id,
        instanceId: selected.report.instanceId, stillCurrent: selected.stillCurrent, refreshProof: selected.refreshProof,
        run: command => window.pandaStage.desktopAutomation.rehearsal(command),
        allowPartial: () => requestConfirm({ title: '部分历史素材不能留档', description: '只采用此镜此部件，其他素材保持原状。仍继续吗？', confirmLabel: '接受缺项并采用' }),
      });
      if (!isCurrent()) return;
      if (approved.status === 'adopted') setNotice('已采用此镜此部件。保存后可从排练工作台的采纳记录单独撤回。');
      else if (approved.status === 'receipt-unavailable') setNotice('已采用，但返工回执未记录；请勿重复提交。可立即使用撤销。');
      if (approved.status !== 'cancelled') { setArtworkComparison(undefined); setOccurrenceReport(undefined); setArtworkPreviewed(undefined); }
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : '无法采用选中旧镜的画稿。');
    } finally { startingArtworkComparison.current = false; if (isCurrent()) setBusy(false); }
  }

  const changeMode = (characterId: string, entryId: string, versionId: string, mode: ResourceLibraryMode) => {
    if (!isCurrent()) return;
    const current = editorProjectStore.getSnapshot();
    if (!current) return;
    try {
      const updated = setResourceLibraryCharacterMode(current.project, characterId, entryId, versionId, mode);
      if (updated !== current.project) editorProjectStore.updateProject(updated, '设置角色与资源库的关联');
      setSyncResult(undefined);
      setSyncSelection(undefined);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法更改关联状态。');
    }
  };

  return createPortal(<div className={docked ? 'arsenal-dock' : 'project-resource-import-backdrop'} role="presentation">
    <div ref={dialog} className="project-resource-import-dialog" data-testid="local-resource-library-dialog"
      role={docked ? 'region' : 'dialog'} aria-modal={docked ? undefined : true} aria-labelledby={titleId} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (dismissMuseStill.current) { event.preventDefault(); dismissMuseStill.current(); }
          else if (!busy) onClose();
        }
        else if (!docked) trapDialogTabKey(dialog.current, event);
      }}>
      <header className="project-resource-import-header">
        <h2 id={titleId} className={showSymbols ? 'project-resource-import-title' : undefined}>{showSymbols ? '百宝阁' : catalog ? `本地资源库 · ${catalog.directoryName}` : '本地资源库'}</h2>
        <div className="project-import-tools">
          <IconButton aria-label="镜头场记" title="镜头场记" disabled={busy} icon={<NotebookPen size={16} />}
            variant="secondary" onClick={() => { if (isCurrent()) setShowNotes(true); }} />
          {showSymbols && dockTarget && <IconButton aria-label="停靠到资源栏" title="停靠到资源栏" disabled={busy}
            icon={<PanelLeftClose size={16} />} variant="secondary" onClick={() => setDocked(true)} />}
          {catalog && <Button disabled={busy} variant="secondary" aria-pressed={showSymbols}
            onClick={() => setShowSymbols(!showSymbols)}>{showSymbols ? '返回资源库' : '查找元件'}</Button>}
          <Button disabled={busy} variant="secondary" onClick={onClose}>关闭</Button>
        </div>
      </header>
      {showSymbols && catalog ? <FlaSymbolBrowser key={catalog.libraryToken} libraryToken={catalog.libraryToken} directory={catalog.directoryName} initialShelf={catalog.offline || catalog.libraryToken === movedShelf}
        approvedActorCheck={id => {
          // A same-name FLA alone never proves an artwork successor. Only
          // offer the existing approved-version flow for this installed actor.
          const actor = installed.find(item => item.character.id === id);
          const version = actor && approvedUpdate(actor.link);
          if (!version) return;
          return () => {
            if (busy || !isCurrent() || editorProjectStore.getSnapshot()?.revision !== snapshot.revision) return;
            setShowSymbols(false);
            setOccurrenceReport(undefined);
            void operate(() => ({ kind: 'sync', libraryToken: catalog.libraryToken, scope: scope(),
              characterId: id, versionId: version.id, impactScope: { kind: 'episode' } }));
          };
        }}
        onOpenShelf={plan => void operate(() => ({ kind: 'shelf-open', plan, libraryToken: catalog.libraryToken }))}
        docked={docked} onExpand={() => setDocked(false)}
        snapshot={snapshot} lastSearch={lastSymbolSearch} onPlace={onPlaceFlaSymbol} onClose={onClose} setBusy={setBusy} /> :
      <div className="project-resource-import-body">
        <div className="animation-curve-fields">
          <Button disabled={busy} variant="secondary" onClick={choose}>{catalog ? '重新定位目录' : '选择资源库目录'}</Button>
          {catalog && <>
            <label>搜索<input type="search" value={search} onChange={event => { invalidatePurge(); setSearch(event.target.value); }} /></label>
            <label>类型<select value={typeFilter} onChange={event => { invalidatePurge(); setTypeFilter(event.target.value); }}>
              <option value="">全部类型</option>
              {(Object.entries(resourceNames) as Array<[ResourceLibraryResourceKind, string]>).map(([kind, name]) =>
                <option key={kind} value={kind}>{name}</option>)}
            </select></label>
            <label>分类<select value={category} onChange={event => { invalidatePurge(); setCategory(event.target.value); }}>
              <option value="">全部分类</option>
              {[...new Set(catalog.entries.map(item => item.category).filter(Boolean))].map(value => <option key={value}>{value}</option>)}
            </select></label>
            <label>标签<select value={tag} onChange={event => { invalidatePurge(); setTag(event.target.value); }}>
              <option value="">全部标签</option>
              {[...new Set(catalog.entries.flatMap(item => item.tags))].map(value => <option key={value}>{value}</option>)}
            </select></label>
            <label><input type="checkbox" checked={favoriteOnly} onChange={event => { invalidatePurge(); setFavoriteOnly(event.target.checked); }} />仅收藏</label>
            <label><input type="checkbox" checked={showRetired} onChange={event => {
              setShowRetired(event.target.checked);
              invalidatePurge();
              if (!event.target.checked && entry?.retired) setSelected('');
            }} />显示退役</label>
          </>}
        </div>
        {catalog && <>
          <ul aria-label="资源条目">
            {entries.map(item => <li key={item.id}>
              <Button variant="secondary" aria-pressed={selected === item.id} disabled={busy} onClick={() => {
                selectEntry(item);
              }}>{item.name}{item.retired ? '（已退役）' : ''}{item.favorite ? '（已收藏）' : ''}</Button>
              <span> {resourceNames[item.kind]}{item.category && item.category !== resourceNames[item.kind] ? ` · ${item.category}` : ''}</span>
            </li>)}
          </ul>
          {catalog.resultsUnavailable ? <p role="alert">制作成果位置不可用；原件查找不受影响。请在选集的备份与迁移中核对位置。</p>
            : entries.length === 0 && <p>没有匹配的资源。</p>}
          {entry && <div className="animation-curve-fields">
            <label>版本<select value={activeVersion?.id} disabled={busy} onChange={event => { invalidatePurge(); setVersionId(event.target.value); }}>
              {entry.versions.map((version, i) => <option key={version.id} value={version.id}>第 {i + 1} 版{version.review && ({ pending: ' · 待认可', approved: ' · 已认可', rejected: ' · 未采用' })[version.review]}</option>)}
            </select></label>
            {activeVersion?.review === 'pending' && !entry.retired && <div>
              <p>发布不会替换已装角色。认可后只改变新选角的默认版本；旧作仍可继续用旧包。</p>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void operate(() => ({
                kind: 'decide-version', libraryToken: catalog.libraryToken, scope: scope(), entryId: entry.id, versionId: activeVersion.id,
                decision: 'approved',
              }))}>认可为可选版本</Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void operate(() => ({
                kind: 'decide-version', libraryToken: catalog.libraryToken, scope: scope(), entryId: entry.id, versionId: activeVersion.id,
                decision: 'rejected',
              }))}>不采用此版本</Button>
            </div>}
            <label>导入关系<select value={importMode || DEFAULT_RESOURCE_LIBRARY_MODE} disabled={busy || !!entry.retired}
              onChange={event => setImportMode(event.target.value as ResourceLibraryMode)}>
              <option value="follow">跟随</option><option value="frozen">冻结</option><option value="independent">独立</option>
            </select></label>
            <Button disabled={busy || !!entry.retired || !activeVersion || !usableLibraryVersion(activeVersion)} onClick={() => void operate(() => ({ kind: 'select', libraryToken: catalog.libraryToken,
              scope: scope(), entryId: entry.id, mode: importMode || DEFAULT_RESOURCE_LIBRARY_MODE, ...(versionId ? { versionId } : {}) }))}>预览并导入</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void operate(() => ({ kind: 'edit', libraryToken: catalog.libraryToken,
              entryId: entry.id, patch: { favorite: !entry.favorite } }))}>{entry.favorite ? '取消收藏' : '收藏'}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => {
              if (!entry.retired) setShowRetired(true);
              void operate(() => ({ kind: 'edit', libraryToken: catalog.libraryToken,
                entryId: entry.id, patch: { retired: !entry.retired } }));
            }}>{entry.retired ? '恢复条目' : '退役条目'}</Button>
            {purgeTarget && <Button variant="secondary" disabled={busy} onClick={() => void operate(() => ({
              kind: 'purge-plan', libraryToken: purgeTarget.libraryToken, entryId: purgeTarget.entryId, versionId: purgeTarget.versionId,
            }))}>检查永久清理</Button>}
            <label>名称<input value={editName} maxLength={200} onChange={event => setEditName(event.target.value)} /></label>
            <Button variant="secondary" disabled={busy || !editName.trim() || editName.trim() === entry.name}
              onClick={() => void operate(() => ({ kind: 'edit', libraryToken: catalog.libraryToken,
                entryId: entry.id, patch: { name: editName } }))}>保存名称</Button>
          </div>}
          {purgePlan && <section aria-label="永久清理预检">
            <p>{purgeTarget?.name} · 第 {purgeTarget?.versionNumber} 版</p>
            <p>已核对 {purgePlan.knownProjectCount - purgePlan.unavailableProjectCount} 个已登记的工程。其他设备和未登记工程不在检查范围内。</p>
            {purgePlan.activeSelection && <p>此版本还有未结束的预览，未允许清理。</p>}
            {!purgePlan.registryAvailable && <p>此设备没有可核对的登记记录，未允许清理。</p>}
            {purgePlan.unavailableProjectCount > 0 && <p>{purgePlan.unavailableProjectCount} 个工程不可用，未允许清理。</p>}
            <ul>{purgePlan.references.map((row, index) => <li key={index}>{row.projectName} · {row.characterName}（{row.mode === 'frozen' ? '冻结' : '跟随'}）</li>)}</ul>
            {purgePlan.canPurge && <Button disabled={busy} onClick={() => void confirmPurge()}>确认永久删除此版本</Button>}
          </section>}
          <details className="animation-key-selection">
            <summary>发布当前工程的角色</summary>
            <form className="animation-curve-fields" onSubmit={publish}>
              <label>角色<select value={characterId} disabled={busy} onChange={event => { clearTrial(); setCharacterId(event.target.value); }}>
                {snapshot.project.characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>
              <label>分类<input maxLength={80} value={publishCategory} onChange={event => setPublishCategory(event.target.value)} /></label>
              <label>标签（用逗号分隔）<input value={publishTags} onChange={event => setPublishTags(event.target.value)} /></label>
              {trials.length > 0 && <label>来源<select value={trialOccurrence} disabled={busy} onChange={event => {
                clearTrial(); setTrialOccurrence(event.target.value);
              }}>
                <option value="">已保存原角色</option>
                {trials.map(row => <option key={row.layer.id} value={row.layer.id}>{row.shot.name} · {row.layer.name}（试装）</option>)}
              </select></label>}
              {trial && <>
                <fieldset disabled={busy}><legend>选择要发布的试装部件</legend>
                  {trial.rig.parts.filter(part => !originalPartIds.has(part.partId)).map(part =>
                    <label key={part.partId}><input type="checkbox" checked={trialParts.includes(part.partId)} onChange={event => {
                      setTrialProof(undefined); setTrialParts(ids => event.target.checked ? [...ids, part.partId] : ids.filter(id => id !== part.partId));
                    }} />{part.displayName ?? '补件'}</label>)}
                  {trial.rig.parts.filter(part => Object.hasOwn(trial.rig.supplementVisibility!, part.partId)).map(part =>
                    <label key={part.partId}><input type="checkbox" checked={trialHidden.includes(part.partId)} onChange={event => {
                      setTrialProof(undefined); setTrialHidden(ids => event.target.checked ? [...ids, part.partId] : ids.filter(id => id !== part.partId));
                    }} />隐藏原部件 {part.displayName ?? '原部件'}</label>)}
                  <label>取手势时间（毫秒）<input type="number" min={0} max={trial.shot.durationMs - 1} step={1} value={trialFrame} onChange={event => {
                    setTrialProof(undefined); setTrialFrame(event.target.value);
                  }} /></label>
                </fieldset>
                <Button disabled={busy || snapshot.dirty || !trialParts.length || !trialFrame.trim() || !Number.isInteger(Number(trialFrame))}
                  onClick={() => void operate(() => ({ kind: 'trial-preview', libraryToken: catalog!.libraryToken, scope: scope(), characterId,
                    selection: trialSelection()! }))}>预览选件差异</Button>
                {proofReady && trialProof && <section aria-label="试装发布差异">
                  <p>角色：{trialProof.preview.characterName} · {trialProof.preview.previousVersionId ? '与上一认可版衔接' : '首次发布'} · {trialProof.preview.dependencyCount} 项素材依赖</p>
                  <ul>{trialProof.preview.addedParts.map(part => <li key={part.partId}>新增 {part.name} · {part.assetName} · {part.boneIds.length} 级关节</li>)}
                    {trialProof.preview.hiddenParts.map(part => <li key={part.partId}>隐藏 {part.name}</li>)}</ul>
                  <ul>{trialProof.preview.versionChanges.map(row => <li key={row.partId}>{({ added: '新增', changed: '变化', removed: '本版不再包含' })[row.status]} · {row.name}</li>)}</ul>
                  <p>仅发布选件的注册画稿，不带出镜头私有动作；此版需单独认可。</p>
                </section>}
              </>}
              <label><input type="checkbox" disabled={!!trialOccurrence} checked={pendingReview || !!trialOccurrence} onChange={event => setPendingReview(event.target.checked)} />
                发布为待认可角色版本</label>
              {!trialOccurrence && packageDetails({ kind: 'character', id: characterId })}
              <Button type="submit" disabled={busy || !characterId || snapshot.dirty || (!!trialOccurrence && !proofReady)}>发布新版本</Button>
              {snapshot.dirty && <p>请先保存当前工程，再发布角色。</p>}
            </form>
          </details>
          {typedSources.length > 0 && <details className="animation-key-selection">
            <summary>发布当前工程的其他资源</summary>
            <form className="animation-curve-fields" onSubmit={publishResource}>
              <label>源资源<select value={resourceChoice} disabled={busy} onChange={event => setResourceChoice(event.target.value)}>
                <option value="">选择类型和资源</option>
                {typedSources.map(item => <option key={`${item.kind}:${item.id}`} value={`${item.kind}:${item.id}`}>
                  {resourceNames[item.kind]} · {item.name}
                </option>)}
              </select></label>
              {chosenResource && packageDetails(chosenResource)}
              <Button type="submit" disabled={busy || !resourceChoice || snapshot.dirty}>发布所选资源</Button>
            </form>
          </details>}
        </>}
        {catalog && <MuseSearchPanel key={catalog.libraryToken} snapshot={snapshot} libraryToken={catalog.libraryToken} scope={scope}
          close={onClose} dismissStillRef={dismissMuseStill} librarySelection={`${selected}:${versionId}`} inspectLibrary={(entryId, version) => {
            const target = catalog.entries.find(item => item.id === entryId && item.versions.some(row => row.id === version));
            if (busy || !isCurrent() || !target) return;
            selectEntry(target, version);
            setSearch(''); setCategory(''); setTag(''); setTypeFilter(''); setFavoriteOnly(false);
          }} />}
        {installed.length > 0 && <details className="animation-key-selection">
          <summary>已安装角色</summary>
          {catalog?.entries.some(entry => !entry.retired && entry.kind === 'character' &&
            entry.versions.some(version => version.review === 'approved')) &&
            <label>旧镜检查范围<select value={impactShot} disabled={busy} onChange={event => {
              setOccurrenceReport(undefined); setImpactShot(event.target.value);
            }}>
              <option value="">本集</option><option value="series">已登记系列旧集</option>
              <option value="selected">指定旧镜</option><option value="instance">单个实例</option>
              {project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
            </select></label>}
          {impactShot === 'selected' && <fieldset disabled={busy}><legend>指定要检查的旧镜</legend>
            {project.shots.map(shot => <label key={shot.id}><input type="checkbox" checked={impactSelectedShots.includes(shot.id)}
              onChange={event => { setOccurrenceReport(undefined); setImpactSelectedShots(ids => event.target.checked ? [...ids, shot.id] : ids.filter(id => id !== shot.id)); }} />{shot.name}</label>)}
          </fieldset>}
          {impactShot === 'instance' && <label>实例<select value={impactInstance} disabled={busy} onChange={event => { setOccurrenceReport(undefined); setImpactInstance(event.target.value); }}>
            <option value="">选择实例</option>{project.shots.flatMap(shot => shot.layers.flatMap(layer => layer.source.kind === 'character'
              ? [<option key={shot.id + '/' + layer.id} value={shot.id + '/' + layer.id}>{shot.name} · {layer.name}</option>] : []))}
          </select></label>}
          <ul>
            {installed.map(({ character, link }) => {
              const source = catalog?.entries.find(item => item.id === link.entryId);
              const update = defaultLibraryVersion(source);
              const reviewed = approvedUpdate(link);
              return <li key={character.id}>
                <span>{character.name}</span>
                <label>版本关系<select value={link.mode} disabled={busy || link.mode === 'independent'}
                  onChange={event => changeMode(character.id, link.entryId, link.versionId, event.target.value as ResourceLibraryMode)}>
                  <option value="follow">跟随</option><option value="frozen">冻结</option><option value="independent">独立</option>
                </select></label>
                {link.mode !== 'independent' && (source ? <Button variant="secondary" disabled={busy || !catalog}
                  onClick={() => { setPartChoices({}); void operate(() => ({ kind: 'sync', libraryToken: catalog!.libraryToken, scope: scope(), characterId: character.id })); }}>
                  {update?.id !== link.versionId ? '查看新版差异' : '检查版本'}
                </Button> : <span>来源未挂载，保留本地版本</span>)}
                {link.mode !== 'independent' && catalog && reviewed && <Button variant="secondary" disabled={busy || impactShot === 'selected' && !impactSelectedShots.length || impactShot === 'instance' && !project.shots.find(shot => shot.id === impactInstance.split('/')[0])?.layers.some(layer =>
                    layer.id === impactInstance.split('/')[1] && layer.source.kind === 'character' && layer.source.characterId === character.id)}
                  onClick={() => { setOccurrenceReport(undefined); void operate(() => ({
                    kind: 'sync', libraryToken: catalog.libraryToken, scope: scope(), characterId: character.id,
                    versionId: reviewed.id, impactScope: impactShot === 'series' ? { kind: 'series' } : impactShot === 'selected' ? { kind: 'selected-shots', shotIds: impactSelectedShots }
                      : impactShot === 'instance' ? { kind: 'instance', shotId: impactInstance.split('/')[0]!, layerId: impactInstance.split('/')[1]! }
                        : impactShot ? { kind: 'shot', shotId: impactShot } : { kind: 'episode' },
                  })); }}>看认可版对旧镜的影响</Button>}
              </li>;
            })}
          </ul>
        </details>}
        {!!snapshot.project.libraryInstallations?.length && <details className="animation-key-selection">
          <summary>已安装的其他资源</summary>
          <ul>{snapshot.project.libraryInstallations.map(row => {
            const local = nativeLibraryDefinitions(snapshot.project, row.kind, row.actorId).find(definition => definition.id === row.targetId);
            const source = catalog?.entries.find(entry => entry.id === row.entryId);
            return <li key={row.id}>
              <span>{local?.name ?? source?.name ?? '已移除资源'} · {resourceNames[row.kind]}</span>
              <label>版本关系<select value={row.mode} disabled={busy || row.mode === 'independent'}
                onChange={event => {
                  try {
                    const current = scope();
                    const updated = editNativeLibraryMode(current.project, row.id, row.versionId, event.target.value as ResourceLibraryMode);
                    if (updated !== current.project) editorProjectStore.updateProject(updated, '设置资源库版本关系');
                    setInstallation(undefined);
                  } catch (cause) {
                    setError(cause instanceof Error ? cause.message : '无法更改资源的版本关系。');
                  }
                }}>
                <option value="follow">跟随</option><option value="frozen">冻结</option><option value="independent">独立</option>
              </select></label>
              <Button disabled={busy || !catalog} variant="secondary" onClick={() => void operate(() => ({
                kind: 'inspect-installation', libraryToken: catalog!.libraryToken, installationId: row.id, scope: scope(),
              }))}>查看安装版本与差异</Button>
            </li>;
          })}</ul>
        </details>}
        {installation && <section aria-label="已安装资源的版本差异">
          <p>{installation.name}：{!installation.localPresent ? '本地定义已移除。' : installation.localChanged ? '本地定义已修改。' : '本地定义与安装时一致。'}</p>
          <p>{installation.retired ? '来源已退役。' : !installation.sourceAvailable ? '原始来源不可用；保留本地内容。'
            : installation.availableVersionId !== installation.installedVersionId ? '来源已有新版。' : '已安装版本与库中最新版本相同。'}</p>
          {installation.reason && <p>{installation.reason}</p>}
          {installation.canUpgrade && catalog && <Button disabled={busy} onClick={() => void operate(() => ({
            kind: 'sync-installation', libraryToken: catalog.libraryToken, installationId: installation.installationId, scope: scope(),
          }))}>预检新版并同步</Button>}
        </section>}
        {impact && <section aria-label="认可版旧镜影响">
          <p>检查范围仅为提议，不同步共享角色。可核对并采用当前工程的单个兼容部件；其他旧集只读。</p>
          {impact.scope.kind === 'series' && <p>仅检查登记工程：{impact.knownProjectCount ?? 0} 个，{impact.unavailableProjectCount ?? 0} 个不可读取；{impact.registryAvailable === false ? '登记不可用。' : ''}未登记工程不在此报告内。</p>}
          {!impact.rows.length && <p>这位角色在所查范围没有实例。</p>}
          <ul>{impact.rows.map((row, index) => <li key={(row.projectId ?? '') + ':' + row.shotId + ':' + row.layerId + ':' + index}>
            <span>{row.projectName ? row.projectName + ' · ' : ''}{row.shotName} · {row.layerName} · {row.motionEventCount} 项动作事件{row.block ? ' · ' + row.block : ''}</span>
            {row.parts.length > 0 && <ul>{row.parts.map(part => <li key={part.sourcePartId + ':' + (part.skinId ?? '')}>
              {part.name}：{row.currentProject === false && part.artwork ? '兼容 · 打开该旧集后重新核对' : part.artwork ? '可试演 · ' + [part.artwork.originalAssetId, part.artwork.replacementAssetId]
                .map(id => project.assets.find(asset => asset.id === id)?.name ?? id).join(' → ') +
                (part.sharedOriginalReferences ? ' · 保留原画的 ' + part.sharedOriginalReferences + ' 个引用' : '') : part.reason}
              {row.currentProject !== false && part.status === 'available' && part.artwork && part.localPartId && <Button
                variant="secondary" disabled={busy} onClick={() => void compareOldShotArtwork(row, part)}>核对画稿</Button>}
            </li>)}</ul>}
          </li>)}</ul>
          {currentComparison && <ApprovedArtworkComparison scope={currentComparison} busy={busy}
            onPreviewShot={onPreviewApprovedArtwork ? (candidate, bitmaps) => void previewOldShotArtwork(candidate, bitmaps) : undefined}
            onAdopt={artworkPreviewed === currentComparison.proof ? () => void adoptOldShotArtwork() : undefined}
            onClose={() => { artworkPreviewRequest.current = undefined; setArtworkComparison(undefined); }} />}
        </section>}
        {syncResult && <section aria-label="资源版本差异">
          <p>{syncResult.availableVersionId === syncResult.installedVersionId && !syncResult.changes.some(row => row.status !== 'unchanged')
            ? '已是所选版本' : syncResult.mode === 'frozen' ? '此角色保持冻结；切回跟随后可同步。' : '同步将保留本地覆盖。'}</p>
          {syncResult.structuralChange && <p>部分结构不兼容；将保留原结构。</p>}
          <ul>{syncResult.changes.filter(row => row.status !== 'unchanged').map(row => <li key={`${row.sourcePartId}:${row.skinId ?? 'base'}`}>
            {row.name}：{row.status === 'update' ? '可同步' : row.status === 'local-override' ? '保留本地覆盖' : row.reason}
            {row.status === 'local-override' && syncResult.mode === 'follow' && catalog && <Button variant="secondary"
              disabled={busy} onClick={() => void operate(() => ({ kind: 'sync', libraryToken: catalog.libraryToken, scope: scope(),
                characterId: syncResult.characterId, versionId: syncResult.availableVersionId,
                resetSlots: [{ sourcePartId: row.sourcePartId, ...(row.skinId ? { skinId: row.skinId } : {}) }],
              }))}>预览撤销覆盖</Button>}
            {row.status === 'conflict' && !row.skinId && syncResult.mode === 'follow' && (() => {
              const character = installed.find(item => item.character.id === syncResult.characterId)?.character;
              return character?.mode === 'adaptive-parts' ? <label>对应部件<select
                value={partChoices[row.sourcePartId] ?? row.localPartId ?? ''} onChange={event => {
                  const id = event.target.value;
                  setPartChoices(previous => {
                    const next = { ...previous };
                    if (id) next[row.sourcePartId] = id;
                    else delete next[row.sourcePartId];
                    return next;
                  });
                }}>
                <option value="">不变</option>
                {character.parts.map(part => <option key={part.partId} value={part.partId}>{part.displayName ?? '部件'}</option>)}
              </select></label> : null;
            })()}
          </li>)}</ul>
          {Object.keys(partChoices).length > 0 && catalog && <Button variant="secondary" disabled={busy}
            onClick={() => void operate(() => ({ kind: 'sync', libraryToken: catalog.libraryToken, scope: scope(),
              characterId: syncResult.characterId, partMap: partChoices }))}>按此对应重新检查</Button>}
          {syncSelection && <Button disabled={busy} onClick={() => onSelect(syncSelection)}>预检同步</Button>}
        </section>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </div>}
    </div>
    {showNotes && <ArsenalNotesDialog onBack={() => setShowNotes(false)} onJump={onClose} />}
    {confirmDialog}
  </div>, portal);
}
