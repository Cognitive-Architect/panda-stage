import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Film, Clapperboard, ChevronLeft, ChevronRight, ArrowLeft, BookmarkPlus, Check, Columns2, Crop, FileStack, Folder, Grid2X2, Image, Images, Layers, ListChecks, Maximize2, Minimize2, Monitor, FileImage, ScanSearch, Search, UserRoundSearch, X, ZoomIn } from 'lucide-react';
import { ArsenalFrameClip, clipIssue } from './ArsenalFrameClip';
import { FlaOccurrenceDialog, type GraphicChoices } from './FlaOccurrenceDialog';
import { FlaGraphicImportError } from '../fla-import/fla-graphic-instance-import';
import type { FlaLibraryClip, FlaLibraryCandidate, FlaLibraryCursor, FlaLibraryPicture, FlaLibraryOperation, FlaLibraryResult, LibraryHistoryCheck, LibraryAspect, LibraryScanCoverage } from '../../../shared/fla-library-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button, IconButton } from '../../ui';
import type { PlaceLibrarySymbol } from './placeLibrarySymbol';
import { ArsenalSpriteSheet } from './ArsenalSpriteSheet';
import { PlaceEditableSvg } from './ArsenalSvg';
import { FlaPictureGrid, PictureTools, initialView, fileCaption, leaf, pictureFile, pictureKey, focusNames, type Pictures, type PictureRequest } from './FlaPictureGrid';
import { ResourceBrowserDivider } from './ResourceBrowserDivider';
import { ArsenalShelf, type SceneBoardPick } from './ArsenalShelf';
import { framePixels, referenceTypes, stageReference, type ReferenceFrame } from './arsenalReference';
import { AdoptMedia, ArsenalMedia, MotionPreview, type MediaItem, type MediaSearch } from './ArsenalMedia';
import { ArsenalActor } from './ArsenalActor';
import { beginTrialDrag, canOpenTrialSource, trialCandidateIdentity, isTrialPartSelectionCurrent, type TrialDestination } from './arsenalDrag';
import { ArsenalStage, type ShotTrial } from './ArsenalStage';
import { projectAffinePoint } from '../../../shared/affine-matrix';
import { evaluateShotAtTime } from '../../../domain/evaluate-shot-at-time';
import { trialPlacement, type TrialBox } from './arsenalStaging';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { ArsenalPreview } from './ArsenalPreview';
import { ArsenalMaterialLinks } from './ArsenalMaterialLinks';
import './fla-symbol-browser.css';

type HybridRequest = Pick<PictureRequest, 'text' | 'reference' | 'pathFilter'>;
type Preview = Extract<FlaLibraryResult, { kind: 'preview' }>;
type Companion = Extract<FlaLibraryResult, { kind: 'companion' }> & { relativePath: string; sourceVersion: string };
const companionLabel = (file: string) => '同名 ' + file.split('.').pop()!.toUpperCase();
type Mode = Preview['modes'][number];
const selectedSymbol = (item: FlaLibraryCandidate, selected?: FlaLibraryCandidate) =>
  !!selected && selected.relativePath === item.relativePath && selected.sourceVersion === item.sourceVersion &&
  selected.archiveEntry === item.archiveEntry && selected.libraryItemName === item.libraryItemName &&
  selected.sourceTimelineIndex === item.sourceTimelineIndex;
const names: Record<Mode, string> = { graphic: '舞台出场', definition: '原始元件', sequence: '逐帧动画', snapshot: '当前静帧' };
const modeDetails: Record<Mode, string> = {
  graphic: '按原场景、位置和播放起帧取出场，保留可编辑结构',
  definition: '从所选帧开始，保留元件内部结构，不带舞台位置和出场表演',
  sequence: '保留选段画面和时序，内部零件不能分开编辑',
  snapshot: '只保留当前画面，失去动画和内部零件',
};
const order: Mode[] = ['graphic', 'definition', 'sequence', 'snapshot'];
type RoundChoice = 'keep' | 'exclude';
type ReferenceGroup = NonNullable<PictureRequest['references']>;
type TemporaryReference = { label: string; replayable: boolean; instance: number | null; revision: number; region?: { x: number; y: number; width: number; height: number } };
type PictureRound = { temporary?: TemporaryReference; id: number; token: string; directory: string; request: PictureRequest; references: ReferenceGroup;
  candidates: FlaLibraryPicture[]; choices: Record<string, RoundChoice>; truncated: boolean; };
const VISIBLE_ROUNDS = 8, MAX_TEMPORARY_SAMPLES = 16, MAX_ROUND_CANDIDATES = 96;
const historyNames = { current: '当前可读', changed: '版本已变化', restricted: '预览权限已撤回',
  'cloud-only': '仅云端', unknown: '到件待核对', unavailable: '来源不可用' };
const refKey = (row: ReferenceGroup[number]) => row.aspect + ':' + !!row.avoid;
const queryReferences = (request: PictureRequest): ReferenceGroup =>
  request.references ?? (request.reference ? request.contrast ? request.contrast.map(row => ({
    ...pictureFile(request.reference!), aspect: row.aspect, region: row.region, avoid: row.avoid, weight: row.weight,
  })) : [{ ...pictureFile(request.reference), aspect: request.aspect ?? 'appearance', region: request.reference.region }] : []);
const activities = { search: '查找中', preview: '预览中', prepare: '准备中', commit: '正在放入镜头' } as const;

export function FlaSymbolBrowser({ libraryToken, directory, snapshot, onPlace, onClose, setBusy, lastSearch, docked, onExpand, initialShelf, onOpenShelf, approvedActorCheck }: {
  approvedActorCheck?: import('./ArsenalActorWork').ApprovedActorCheck;
  onOpenShelf?(plan: string): void;
  initialShelf?: boolean;
  docked?: boolean;
  onExpand?(): void;
  directory: string;
  libraryToken: string;
  snapshot: EditorProjectSnapshot;
  onPlace?: PlaceLibrarySymbol;
  onClose(): void;
  setBusy(value: boolean): void;
  lastSearch: { current: { phrase: string; deep: boolean; scenes?: boolean } };
}) {
  const [actorQuery, setActorQuery] = useState('');
  const [actor, setActor] = useState<{ anchor: FlaLibraryCandidate; frame: number }>();
  function closeActor() {
    setActor(undefined);
    input.current?.closest('.fla-symbol-browser')?.querySelector<HTMLElement>('[aria-label="演员档案"]')?.focus();
  }
  const [trial, setTrial] = useState<ShotTrial & { snapshot: EditorProjectSnapshot; time: number; candidate?: string; destination?: TrialDestination; navigationGeneration: number }>();
  const [quick, setQuick] = useState<'view' | 'crop'>();
  const [reference, setReference] = useState<ReferenceFrame>();
  const referenceInput = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState(initialView);
  const [leftWidth, setLeftWidth] = useState(14);
  const [shelfNavigation, setShelfNavigation] = useState<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 900px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 900px)');
    const sync = () => setNarrow(media.matches);
    media.addEventListener('change', sync);
    sync();
    return () => media.removeEventListener('change', sync);
  }, []);
  const [rightWidth, setRightWidth] = useState(29);
  const [shelf, setShelf] = useState(!!initialShelf);
  const [savedStill, setSavedStill] = useState<string>();
  const [shelfQuery, setShelfQuery] = useState('');
  const [shelfRevision, setShelfRevision] = useState(0);
  const [kept, setKept] = useState<string>();
  const [media, setMedia] = useState<MediaSearch>();
  const [mediaChoice, setMediaChoice] = useState<MediaItem>();
  const layered = media?.filter === 'psd';
  const dockMedia = docked && media && mediaChoice;
  const [mediaText, setMediaText] = useState('');
  const [mediaBusy, setMediaBusy] = useState(false);
  const mediaScope = { libraryToken, locked: mediaBusy, onBusy(value: boolean) { setMediaBusy(value); setBusy(value); } };
  const [pictures, setPictures] = useState(false);
  const [gallery, setGallery] = useState<Pictures>();
  const [galleryEpoch, setGalleryEpoch] = useState(0);
  const [chosen, setChosen] = useState<FlaLibraryPicture>();
  const [sheet, setSheet] = useState(false);
  const [picturePreview, setCover] = useState<Extract<FlaLibraryResult, { kind: 'thumbnail' }>>();
  const cover = picturePreview?.pngBase64;
  const editableSvg = !!chosen && /\.svg$/iu.test(chosen.relativePath);
  const [description, setDescription] = useState('');
  const [referenceGroup, setReferenceGroup] = useState<NonNullable<PictureRequest['references']>>([]);
  const [rounds, setRounds] = useState<PictureRound[]>([]);
  const temporarySamples = useRef(new Map<number, Uint8Array<ArrayBuffer>>());
  const temporaryBasis = useRef<TemporaryReference | undefined>(undefined);
  const quickBasis = useRef<TemporaryReference | undefined>(undefined);
  const basisCurrent = (basis: TemporaryReference | undefined) => !!basis && basis.instance !== null &&
    basis.instance === editorProjectStore.getProjectInstanceId() && basis.revision === editorProjectStore.getSnapshot()?.revision;
  const temporaryCurrent = (round: PictureRound) => !!round.temporary?.replayable &&
    temporarySamples.current.has(round.id) && basisCurrent(round.temporary);
  const [choices, setChoices] = useState<Record<string, RoundChoice>>({});
  const [restored, setRestored] = useState<{ round: PictureRound; checks: Record<string, LibraryHistoryCheck['status']> }>();
  const [historyAspect, setHistoryAspect] = useState<LibraryAspect>('appearance');
  const roundCounter = useRef(0), activeRound = useRef<number | undefined>(undefined);
  useEffect(() => {
    ++generation.current; setActivity(undefined); setReferenceGroup([]); setRounds([]); temporarySamples.current.clear(); temporaryBasis.current = undefined; quickBasis.current = undefined; setChoices({}); setRestored(undefined); activeRound.current = undefined;
    setGallery(undefined); setChosen(undefined); setCover(undefined); setQuick(undefined); setReference(undefined); pictureRequest.current = { kind: 'visual' }; setGalleryEpoch(n => n + 1);
  }, [libraryToken, directory]);
  function markPicture(item: FlaLibraryPicture, choice: RoundChoice) {
    if (activity) return;
    const key = pictureKey(item), next = { ...choices }, roundId = activeRound.current;
    if (next[key] === choice) delete next[key]; else next[key] = choice;
    while (Object.keys(next).length > MAX_ROUND_CANDIDATES) delete next[Object.keys(next)[0]!];
    setChoices(next);
    if (!restored) setRounds(previous => previous.map(round => round.id === roundId ? { ...round, choices: next } : round));
  }
  function rememberReference(row: ReferenceGroup[number]) {
    const next = [...referenceGroup], index = next.findIndex(ref => refKey(ref) === refKey(row));
    if (index < 0) { if (next.length === 8) { setError('最多保留八项正反参考，请先删除一项。'); return; } next.push(row); } else next[index] = row;
    changeReferenceGroup(next);
  }
  function changeReferenceGroup(next: NonNullable<PictureRequest['references']>) {
    if (activity) return;
    setReferenceGroup(next);
    // The current gallery stays visible as an older observation. Its group
    // suggestions and continuation no longer describe the edited group.
    if (pictureRequest.current.references) {
      setGallery(previous => previous ? { ...previous, partSuggestions: undefined, next: null } : previous);
    }
  }
  const [source, setSource] = useState<string>();
  const [recent, setRecent] = useState<FlaLibraryCandidate[]>([]);
  const pictureRequest = useRef<PictureRequest>({ kind: 'visual' });
  const [search, setSearch] = useState(lastSearch.current.phrase);
  const [hybridOpen, setHybridOpen] = useState(false);
  const [semanticText, setSemanticText] = useState('');
  const [semanticPath, setSemanticPath] = useState('');
  const [semanticReference, setSemanticReference] = useState<HybridRequest['reference']>();
  const [hybridResult, setHybridResult] = useState<HybridRequest>();
  const [similarGallery, setSimilarGallery] = useState<Pictures>();
  const [similarError, setSimilarError] = useState('');
  const [deep, setDeep] = useState(lastSearch.current.deep);
  const [scenes, setScenes] = useState(!!lastSearch.current.scenes);
  const [items, setItems] = useState<FlaLibraryCandidate[]>([]);
  const [pendingSources, setPendingSources] = useState<(Pick<FlaLibraryCandidate, 'relativePath' | 'sourceVersion'> & { availability?: 'cloud-only' | 'unknown' })[]>([]);
  const [next, setNext] = useState<FlaLibraryCursor | null>(null);
  const [skipped, setSkipped] = useState(0);
  const [coverage, setCoverage] = useState<LibraryScanCoverage>();
  const [selected, setSelected] = useState<FlaLibraryCandidate>();
  const [preview, setPreview] = useState<Preview>();
  const [occurrences, setOccurrences] = useState<GraphicChoices>();
  const [paired, setPaired] = useState<Companion>();
  const [detached, setDetached] = useState<Set<string>>(new Set());
  const pairedMs = useRef(0);
  const [frame, setFrame] = useState(0);
  const [mode, setMode] = useState<Mode>('graphic');
  const [clip, setClip] = useState<FlaLibraryClip>();
  const [boardPick, setBoardPick] = useState<SceneBoardPick>();
  const invalidClip = mode === 'sequence' && !!clipIssue(clip, preview);
  const [shotId, setShotId] = useState(() => shotStore.getCurrentShotId() ?? snapshot.project.shots[0]?.id ?? '');
  const [activity, setActivity] = useState<keyof typeof activities>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  const queuedScope = useRef<string | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const api = window.pandaStage.projectResourceImport.library!;
  const invoke = useCallback(async (operation: FlaLibraryOperation) => {
    const guarded = operation.kind === 'thumbnail' && pictureRequest.current.historyGuard ? { ...operation, historyGuard: true as const } : operation;
    const reply = await api({ kind: 'fla-symbols', libraryToken, operation: guarded });
    if (reply.status === 'error') throw Error(reply.message);
    return reply.status === 'fla-symbols' ? reply.result : null;
  }, [api, libraryToken]);
  const restart = (kind: keyof typeof activities) => {
    setOccurrences(undefined);
    setError('');
    queuedScope.current = undefined;
    setActivity(kind);
    return ++generation.current;
  };
  const failed = (e: unknown, id: number) => {
    if (generation.current !== id) return;
    if (e instanceof FlaGraphicImportError && e.code === 'FULL_FRAME_CANCELLED') return;
    const message = e instanceof Error ? e.message : '未能读取元件。';
    if (message.includes('SOURCE_CHANGED_OR_RESTRICTED') || message.includes('助手候选、源段或许可已变化')) {
      setPreview(undefined); setSelected(undefined); setBoardPick(undefined); setClip(undefined);
      setError('原件或预览权限已变化，请重新核对候选。');
    } else setError(message);
  };
  const finish = (id: number) => {
    if (generation.current !== id) return;
    setActivity(undefined);
    const next = queuedScope.current;
    queuedScope.current = undefined;
    if (next) openScope(next);
  };

  async function restoreRound(round: PictureRound) {
    if (activity || round.token !== libraryToken || round.directory !== directory) return;
    const id = restart('search');
    const references = [...round.references, ...queryReferences(round.request)];
    const sources = [...new Map([...round.candidates, ...references].map(row => [pictureKey(row), pictureFile(row)])).values()];
    // Unmount the old gallery immediately. History never automatically loads
    // covers; even current rows need a fresh guarded query.
    setGallery(undefined); setChosen(undefined); setCover(undefined); setRestored(undefined); setGalleryEpoch(n => n + 1);
    try {
      const result = await invoke({ kind: 'history-check', sources });
      if (id !== generation.current || result?.kind !== 'history-check') return;
      const checks = Object.fromEntries(result.sources.map(row => [pictureKey(row), row.status]));
      setDescription(round.request.text ?? '');
      setReferenceGroup(queryReferences(round.request).length ? queryReferences(round.request) : round.references);
      setChoices(round.choices);
      pictureRequest.current = { ...round.request, historyGuard: true };
      activeRound.current = round.id;
      setRestored({ round, checks });
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  async function look(request: PictureRequest) {
    if ((restored || pictureRequest.current.historyGuard) && (request.pixels || request.reference || request.references || request.text)) {
      request = { ...request, historyGuard: true, pathFilter: request.pathFilter ?? pictureRequest.current.pathFilter };
    }
    const basis = temporaryBasis.current;
    if (request.pixels && !basisCurrent(basis)) {
      setError('临时取样已失效，请重新截帧。');
      setGallery(previous => previous ? { ...previous, next: null } : previous);
      return;
    }
    const id = restart('search');
    if (!request.pixels) temporaryBasis.current = undefined;
    pictureRequest.current = request;
    if (!request.fileOffset) {
      setRestored(undefined);
      setGalleryEpoch(n => n + 1);
      activeRound.current = undefined;
      setGallery(undefined);
      setChosen(undefined);
      setCover(undefined);
    }
    try {
      const page = await invoke(request);
      if (id !== generation.current || page?.kind !== 'pictures') return;
      if (request.pixels && !basisCurrent(basis)) { setError('临时取样已失效，请重新截帧。'); return; }
      // Scores from different methods or installed model identities are not
      // comparable. Keep the previous choices visible and ask for a new search.
      if (request.fileOffset && gallery && (gallery.method !== page.method ||
          gallery.modelVersion !== page.modelVersion || gallery.textModelVersion !== page.textModelVersion ||
          gallery.execution?.configuredProvider !== page.execution?.configuredProvider || gallery.execution?.requestedDevice !== page.execution?.requestedDevice)) {
        setGallery({ ...gallery, next: null });
        setError('查找方式、识图设备或模型版本已变化。保留原结果，请重新搜索以比较新版结果。');
        return;
      }
      let updated: Pictures = { ...page, aspect: request.aspect };
      if (gallery && request.fileOffset) {
        const files = new Map([...gallery.items, ...page.items].map(row => [pictureKey(row), row]));
        const items = [...files.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        updated = { ...updated, items, limitations: [...new Set([...(gallery.limitations ?? []), ...(page.limitations ?? [])])],
          scanned: gallery.scanned + page.scanned, skipped: gallery.skipped + page.skipped };
      }
      // Historical continuation is a fresh guarded observation, not a reason
      // to retain a previously decoded thumbnail. Each visible cover rechecks
      // its source through the native guarded thumbnail route.
      if (request.historyGuard && request.fileOffset) setGalleryEpoch(n => n + 1);
      setGallery(updated);
      const previousId = request.fileOffset ? activeRound.current : undefined;
      const roundId = previousId ?? ++roundCounter.current;
      activeRound.current = roundId;
      // Keep only bounded, reduced in-memory samples. The source image and full
      // project screenshot are never placed in a persistent history or shelf.
      const conditions = { ...request }; delete conditions.fileOffset; delete conditions.pixels;
      const pixels = request.pixels;
      if (pixels && basis?.replayable) {
        temporarySamples.current.set(roundId, new Uint8Array(pixels));
        while (temporarySamples.current.size > MAX_TEMPORARY_SAMPLES)
          temporarySamples.current.delete(temporarySamples.current.keys().next().value!);
      }
      const round: PictureRound = { id: roundId, token: libraryToken, directory, request: conditions,
        ...(pixels && basis ? { temporary: basis } : {}),
        references: [...referenceGroup], candidates: updated.items.slice(0, MAX_ROUND_CANDIDATES).map(row => ({ ...row })),
        choices: { ...choices }, truncated: updated.items.length > MAX_ROUND_CANDIDATES || updated.next !== null };
      setRounds(previous => [...previous.filter(row => row.id !== roundId), round]);
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  function openMedia(psd = false) {
    setMediaChoice(undefined);
    setActor(undefined);
    setShelf(false);
    setPictures(false);
    setExpanded(true);
    setError('');
    if (psd !== layered) setMediaText('');
    setMedia({ search: psd === layered ? mediaText.trim() : '', ...(psd ? { filter: 'psd' } : {}) });
  }

  function switchTo(nextPictures: boolean) {
    setMedia(undefined);
    setActor(undefined);
    setShelf(false);
    setPictures(nextPictures);
    setExpanded(true);
    setError('');
    if (nextPictures && !gallery) void look({ kind: 'visual' });
  }

  async function pick(item: FlaLibraryPicture) {
    const id = restart('preview');
    setChosen(item);
    setSheet(false);
    setCover(undefined);
    try {
      if (item.availability) return;
      const result = await invoke({ kind: 'thumbnail', ...pictureFile(item), large: true });
      if (generation.current === id && result?.kind === 'thumbnail') setCover(result);
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  async function retrieve(item: Pick<FlaLibraryCandidate, 'relativePath' | 'sourceVersion'>, picture = false) {
    const id = restart('prepare');
    try {
      const result = await invoke({ kind: 'retrieve-source', ...pictureFile(item) });
      if (generation.current !== id || result?.kind !== 'source-retrieved') return;
      if (picture) {
        const current = { ...item, sourceVersion: result.sourceVersion, availability: undefined };
        setGallery(previous => previous && { ...previous,
          items: previous.items.map(row => pictureKey(row) === pictureKey(item) ? { ...row, ...current } : row) });
        setChosen(previous => previous?.relativePath === item.relativePath ? { ...previous, ...current } : previous);
      } else {
        // Search the original selected file after retrieval; do not carry
        // any unresolved symbol or earlier version into a formal adopt.
        setPendingSources(previous => previous.filter(row => row.relativePath !== item.relativePath));
        scopeTo(item.relativePath);
      }
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  function scopeTo(file?: string) {
    setMedia(undefined);
    setMediaChoice(undefined);
    setPictures(false);
    setShelf(false);
    setSource(file);
    setSearch('');
    void find(undefined, deep, file ?? '', '', file ? 'auto' : scenes);
  }

  function browseTimelines(whole: boolean) {
    switchTo(false);
    if (scenes !== whole) void find(undefined, false, source, search.trim(), whole);
  }

  async function loadSimilar(request: HybridRequest, id: number) {
    if (!request.text && !request.reference) return;
    try {
      const page = await invoke({ kind: 'visual', ...request });
      if (id === generation.current && page?.kind === 'pictures') setSimilarGallery(page);
    } catch (cause) {
      if (id === generation.current) setSimilarError(cause instanceof Error ? cause.message : '相似图查找未完成。');
    }
  }
  function openSimilar(item?: FlaLibraryPicture) {
    if (!similarGallery || !hybridResult) return;
    setGallery(similarGallery);
    pictureRequest.current = { kind: 'visual', ...hybridResult };
    setDescription(hybridResult.text ?? '');
    setMedia(undefined); setActor(undefined); setShelf(false); setPictures(true); setExpanded(true); setError('');
    if (item) void pick(item);
    else { setChosen(undefined); setCover(undefined); }
  }
  async function find(cursor?: FlaLibraryCursor, includeLibrary = deep, file = source, query = search.trim(),
    whole: boolean | 'auto' = scenes, combined?: HybridRequest) {
    setActor(undefined);
    const id = restart('search');
    const phrase = cursor ? lastSearch.current.phrase : query;
    const hybrid = cursor ? hybridResult : combined;
    let sceneSearch = whole === true;
    if (!cursor) {
      setScenes(sceneSearch);
      setDeep(includeLibrary);
      setHybridResult(hybrid);
      setSimilarGallery(undefined);
      setSimilarError('');
      lastSearch.current = { phrase, deep: includeLibrary, scenes: sceneSearch };
      setItems([]);
      setPendingSources([]);
      setSkipped(0);
      setCoverage(undefined);
      if (results.current) results.current.scrollTop = 0;
    }
    setSelected(undefined);
    setPaired(undefined);
    setPreview(undefined);
    setNext(null);
    try {
      let current = cursor;
      while (!hybrid || phrase) {
        const page = await invoke({ kind: 'search', search: phrase, ...(file ? { file } : {}),
          ...(hybrid ? { exactName: true, ...(hybrid.pathFilter ? { pathFilter: hybrid.pathFilter } : {}) } : {}),
          ...(sceneSearch ? { scenes: true } : includeLibrary ? { includeLibrary } : {}),
          ...(current ? { cursor: current } : {}) });
        if (id !== generation.current || page?.kind !== 'page') return;
        setSkipped(n => n + page.skipped);
        setCoverage(page.coverage);
        setNext(page.next);
        if (page.pendingSources?.length) setPendingSources(previous =>
          [...new Map([...previous, ...page.pendingSources!].map(row => [row.relativePath, row])).values()]);
        if (page.items.length) {
          setItems(previous => [...previous, ...page.items]);
          break;
        }
        current = page.next ?? undefined;
        // Publish the exact window even when empty so the independent image
        // results do not wait on a full multi-window library scan.
        if (hybrid) break;
        if (current) continue;
        if (page.pendingSources?.length || whole !== 'auto' || sceneSearch || !file || phrase) break;
        // A drawing without symbol instances can still contain stage artwork.
        sceneSearch = true;
        setScenes(true);
        setDeep(false);
        setSkipped(0);
        setCoverage(undefined);
        lastSearch.current = { phrase, deep: false, scenes: true };
      }
      if (hybrid && !cursor && id === generation.current) await loadSimilar(hybrid, id);
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  useEffect(() => {
    input.current?.focus();
    if (!initialShelf) void find();
    return () => {
      generation.current++;
      void invoke({ kind: 'cancel' }).catch(() => undefined);
    };
    // Remounting for a different library token starts a fresh, bounded search.
  }, [libraryToken]);

  async function showStored(item: FlaLibraryCandidate, cardId: string, savedFrame: number) {
    const id = restart('preview');
    setSelected(item);
    setBoardPick(undefined);
    setPreview(undefined);
    setPaired(undefined);
    setSavedStill(undefined);
    setFrame(savedFrame);
    try {
      const cover = await invoke({ kind: 'shelf', action: { type: 'cover', id: cardId } });
      if (id === generation.current && cover?.kind === 'thumbnail') setSavedStill(cover.pngBase64);
    } catch (error) { failed(error, id); }
    finally { finish(id); }
  }

  async function show(item: FlaLibraryCandidate, index?: number, savedFrame?: number,
    reconnect?: () => Promise<FlaLibraryCandidate>, expectedDigest?: string, pick?: SceneBoardPick) {
    const id = restart('preview');
    if (index === undefined) { setBoardPick(pick); setSelected(item); setSavedStill(undefined); setPreview(undefined); setPaired(undefined); setDetached(new Set()); }
    try {
      if (reconnect) {
        setFrame(savedFrame ?? 0);
        item = await reconnect();
        if (generation.current !== id) return;
        setSelected(item);
      }
      const { relativePath, sourceVersion, libraryItemName, archiveEntry, sourceTimelineIndex } = item;
      const result = await invoke(index !== undefined && preview
        ? { kind: 'frame', jobId: preview.jobId, previewId: preview.previewId, frameIndex: index }
        : { kind: 'inspect', relativePath, sourceVersion,
          ...(sourceTimelineIndex === undefined ? { libraryItemName } : { sourceTimelineIndex }),
          ...(archiveEntry ? { archiveEntry } : {}), ...(savedFrame !== undefined ? { frameIndex: savedFrame } : {}),
          ...(expectedDigest && { expectedDigest }) });
      if (generation.current !== id || result?.kind !== 'preview') return;
      const sameTarget = sourceTimelineIndex === undefined ? result.target.sourceLibraryItemName === libraryItemName
        : result.target.kind === 'scene' && result.target.sourceTimelineIndex === sourceTimelineIndex;
      if (result.code !== item.code || !sameTarget ||
          (savedFrame !== undefined && result.target.selectedFrameIndex !== savedFrame)) throw Error('来源已变化，请重新搜索。');
      setFrame(result.target.selectedFrameIndex ?? 0);
      const insideLibrary = sourceTimelineIndex !== undefined || (item.location && item.location !== 'stage') || (item.frame ?? 1) > 1;
      const preferred: Mode[] = (item.location === 'unplaced' || item.location === 'nested') && result.modes.includes('definition')
        ? ['definition', 'sequence', 'snapshot']
        : index !== undefined || savedFrame !== undefined || (insideLibrary && result.target.frameCount === 1)
        ? ['snapshot', 'graphic', 'sequence'] : insideLibrary ? ['sequence', 'snapshot', 'graphic'] : order;
      const interval = pick?.cue?.range;
      if (index === undefined || (preview?.suggestedClip && clip === preview.suggestedClip)) setClip(interval ?? result.suggestedClip);
      setMode(current => interval && result.modes.includes('sequence') ? 'sequence' : (trial || (index !== undefined && clip && current === 'sequence')) && result.modes.includes(current) ? current :
        preferred.find(option => result.modes.includes(option)) ?? 'snapshot');
      setPreview(result);
      if (index === undefined) setRecent(rows => [item, ...rows.filter(row =>
        row.relativePath !== item.relativePath || row.libraryItemName !== item.libraryItemName ||
        row.archiveEntry !== item.archiveEntry || row.sourceTimelineIndex !== item.sourceTimelineIndex)].slice(0, 16));
    } catch (e) {
      if (id === generation.current) setPreview(undefined);
      failed(e, id);
    } finally { finish(id); }
  }
  async function compare(relativePath?: string, exactFile?: Pick<FlaLibraryCandidate, 'relativePath' | 'sourceVersion'>) {
    const file = exactFile ?? selected?.companions?.find(item => item.relativePath === relativePath);
    setPaired(undefined);
    pairedMs.current = 0;
    if (!file || !preview || activity) return;
    const id = restart('preview');
    try {
      const result = await invoke({ kind: 'companion', jobId: preview.jobId, previewId: preview.previewId, ...file });
      if (generation.current === id && result?.kind === 'companion') {
        setPaired({ ...file, ...result });
      }
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  const seek = (index: number) => {
    if (!selected || !preview || activity || index === preview.target.selectedFrameIndex) return;
    void show(selected, index);
  };
  const cancel = () => {
    generation.current++;
    queuedScope.current = undefined;
    setActivity(undefined);
    setPreview(undefined);
    setSelected(undefined);
    setError('');
    void invoke({ kind: 'cancel' }).catch(() => undefined);
  };
  function openTrial(start?: TrialBox['position'], candidate?: string, destination?: TrialDestination) {
    const shot = snapshot.project.shots.find(item => item.id === shotStore.getCurrentShotId());
    if (!shot) { setError('请先打开镜头。'); return; }
    try {
      const camera = destination?.kind !== 'timeline' && document.getElementById('project-canvas-stage')?.dataset.cameraView;
      if (destination?.kind === 'timeline' && destination.layerId) {
        const layer = evaluateShotAtTime(shot, destination.timeMs, snapshot.project).layers.find(item => item.id === destination.layerId);
        if (!layer || layer.parentSpaceUnavailable) throw Error('找不到这一帧的角色位置。');
        start = layer.parentSpace ? projectAffinePoint(layer.parentSpace, layer) : { x: layer.x, y: layer.y };
      }
      previousFocus.current = document.activeElement as HTMLElement | null;
      setTrial({ shotId: shot.id, name: shot.name, png: destination?.kind === 'timeline' ? '' : stageReference(), snapshot, start, candidate, destination,
        navigationGeneration: shotStore.getNavigationGeneration(), time: timelineUiStore.getSnapshot().currentTimeMs, camera: camera ? JSON.parse(camera) : undefined });
      setError('');
    } catch (e) { failed(e, generation.current); }
  }
  function closeTrial() {
    if (activity === 'commit') return;
    if (activity) cancel();
    setTrial(undefined);
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    else input.current?.focus();
  }
  const boardInterval = boardPick?.cue?.range;
  const availableModes = order.filter(key => preview?.modes.includes(key) &&
    !(key === 'graphic' && selected?.location === 'unplaced' && preview.modes.includes('definition')));
  const trialModes = availableModes.filter(key => preview &&
    (!boardInterval || key === 'sequence' || preview.target.frameCount === 1) &&
    (trial?.destination?.kind === 'part' ? key === 'graphic' || key === 'definition' : trial?.destination?.kind === 'timeline' ? key !== 'snapshot' : true));
  // A saved shelf frame may have no direct scene occurrence. When its
  // current mode cannot replace a part, prefer the exact library symbol.
  const trialMode = trialModes.includes(mode) ? mode
    : trial?.destination?.kind === 'part' && trialModes.includes('definition') ? 'definition' : trialModes[0] ?? mode;
  async function selectOccurrenceMotion(unitId: string) {
    if (!preview || activity) return;
    const id = restart('prepare');
    try {
      const result = await invoke({ kind: 'motion-ranges', jobId: preview.jobId, previewId: preview.previewId, unitId });
      if (generation.current !== id) return;
      const row = result?.kind === 'motion-ranges' && result.items.length === 1 ? result.items[0] : undefined;
      if (!row) throw Error('此出场没有可连续取用的动作段，可保留原生出场。');
      const { subject, startFrameIndex, endFrameIndex } = row;
      setClip({ subject, startFrameIndex, endFrameIndex, subjectOnly: true });
      setMode('sequence');
    } catch (cause) { failed(cause, id); }
    finally { finish(id); }
  }
  async function place(box?: TrialBox, selection?: string | { x: number; y: number }) {
    const unitId = typeof selection === 'string' ? selection : undefined;
    const target = trial?.shotId ?? shotId;
    if (trial?.candidate && (!selected || trialCandidateIdentity(selected) !== trial.candidate)) return;
    const selectedMode = trial ? trialMode : mode;
    if (!preview || !target || !onPlace || activity || (trial ? !trialModes.length : invalidClip) ||
        selectedMode === 'sequence' && clipIssue(clip, preview)) return;
    const id = restart('prepare');
    const before = editorProjectStore.getSnapshot();
    try {
      const verifyShot = () => {
        if (trial && (trial.snapshot !== before || trial.shotId !== shotStore.getCurrentShotId() || trial.navigationGeneration !== shotStore.getNavigationGeneration() ||
          trial.time !== timelineUiStore.getSnapshot().currentTimeMs)) throw Error('镜头已变化，请退出后重新试摆。');
        if (trial?.destination?.kind === 'part') {
          const part = trial.destination, ui = timelineUiStore.getSnapshot();
          if (!isTrialPartSelectionCurrent(part.selection) || ui.currentTimeMs !== (part.playheadMs ?? part.timeMs) ||
            ui.characterMotionAutoKey !== part.autoKey) throw Error('角色换件目标已变化，请退出后重新试摆。');
        }
      };
      if (!before || before !== snapshot) throw Error('工程已变化，请重新确认。');
      verifyShot();
      const placement = box && trial?.destination?.kind !== 'part' ? trialPlacement(snapshot.project, box, trial?.camera) : undefined;
      const result = await invoke({ kind: 'prepare', mode: selectedMode, jobId: preview.jobId, previewId: preview.previewId,
        ...(unitId && { unitId }),
        ...(typeof selection === 'object' && { pick: selection }),
        ...(selectedMode === 'sequence' && clip ? { clip } : {}) });
      if (generation.current === id && (result?.kind === 'occurrences' || result?.kind === 'pick-occurrence') &&
          selectedMode === 'graphic' && !unitId) {
        verifyShot();
        if (before !== editorProjectStore.getSnapshot()) throw Error('工程已变化，请重新确认。');
        const motion = preview.target.kind === 'scene' && preview.target.frameCount > 1 && preview.modes.includes('sequence') &&
          trial?.destination?.kind !== 'part' && !selected?.archiveEntry ? selectOccurrenceMotion : undefined;
        setOccurrences({ list: result, pngBase64: preview.target.kind === 'scene' ? preview.pngBase64 : '', motion, pick: chosen => {
          setOccurrences(undefined);
          if (id === generation.current) void place(box, chosen);
        } });
        return;
      }
      if (generation.current !== id || result?.kind !== 'ready') return;
      if (boardPick) {
        await boardPick.verify();
        if (generation.current !== id) return;
      }
      if (result.prepared.mode !== selectedMode || before !== editorProjectStore.getSnapshot()) throw Error('工程或预览已变化。');
      verifyShot();
      setBusy(true);
      setActivity('commit');
      if (trial?.destination) await onPlace(result.prepared, target, before, placement, trial.destination);
      else if (placement) await onPlace(result.prepared, target, before, placement);
      else await onPlace(result.prepared, target, before);
      onClose();
    } catch (e) { failed(e, id); }
    finally { if (id === generation.current) setBusy(false); finish(id); }
  }
  async function keep(comparisonText?: string) {
    if (!preview || activity) return;
    const id = restart('prepare');
    let noteSaved = false;
    const partial = (notKept = false) => {
      if (id === generation.current) setError(notKept ? '差异已保存、当前帧未加入选集。可重试加入选集，不会重复记录差异。'
        : '差异已保存、当前帧是否加入选集尚未确认。请核对选集后重试，不会重复记录差异。');
    };
    try {
      if (comparisonText && selected && paired) {
        const material = await invoke({ kind: 'shelf', action: { type: 'material-note',
          source: { relativePath: selected.relativePath, sourceVersion: selected.sourceVersion, archiveEntry: selected.archiveEntry },
          companion: { relativePath: paired.relativePath, sourceVersion: paired.sourceVersion },
          jobId: preview.jobId, previewId: preview.previewId, companionDigest: paired.companionDigest, ...(paired.frameCount ? { companionTimeMs: pairedMs.current } : {}),
          text: comparisonText } });
        if (id !== generation.current) return;
        if (material?.kind !== 'material-links') throw Error('未保存关联差异。');
        noteSaved = true;
      }
      const result = await invoke({ kind: 'shelf', action: { type: 'keep', jobId: preview.jobId, previewId: preview.previewId } });
      if (id !== generation.current) return;
      if (result?.kind !== 'shelf') { if (noteSaved) partial(); return noteSaved; }
      const saved = result.items[0];
      if (saved?.decision !== 'keep' && saved?.decision !== 'locked') {
        if (noteSaved) { partial(true); return true; }
        setError('该帧已有选集决定，请在选集中恢复。');
        return;
      }
      setKept(preview.previewId);
      setShelfRevision(n => n + 1);
      return true;
    } catch (e) {
      if (noteSaved) { partial(); return true; }
      failed(e, id);
    }
    finally { finish(id); }
  }
  const companions = selected?.companions?.filter(item => !detached.has(item.relativePath)) ?? [];
  const locked = mediaBusy || activity === 'commit' || activity === 'prepare';
  const wide = expanded && !docked;
  const viewingShelf = shelf;
  const viewingPictures = pictures && !viewingShelf;
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, [docked]);
  const viewingSymbols = !viewingPictures && !viewingShelf && !media;
  const openQuick = (kind: 'view' | 'crop' = 'view', frame?: ReferenceFrame) => {
    setReference(frame);
    quickBasis.current = { label: frame?.label ?? '当前元件预览', replayable: !!frame,
      instance: editorProjectStore.getProjectInstanceId(), revision: editorProjectStore.getSnapshot()?.revision ?? -1 };
    previousFocus.current = document.activeElement as HTMLElement | null;
    setQuick(kind);
  };
  const closeQuick = () => {
    setQuick(undefined);
    setReference(undefined);
    quickBasis.current = undefined;
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    else input.current?.focus();
  };
  const move = (step: number, target?: HTMLElement) => {
    if (locked || (activity && activity !== 'preview')) return;
    const list = viewingPictures ? '.arsenal-tiles' : '.fla-symbol-list';
    const buttons = [...input.current!.closest('.fla-symbol-browser')!.querySelectorAll<HTMLElement>(
      actor ? '.arsenal-actor .arsenal-shelf-item' : viewingShelf ? '.arsenal-shelf-item' : list + ' > button[aria-pressed]')];
    const index = target ? buttons.indexOf(target) : buttons.findIndex(el => el.getAttribute('aria-pressed') === 'true');
    const dest = index === -1 ? 0 : index + step;
    const nextButton = buttons[dest];
    if (!nextButton) return;
    if (quick || trial) previousFocus.current = nextButton;
    else nextButton.focus({ preventScroll: true });
    nextButton.scrollIntoView({ block: 'nearest' });
    nextButton.click();
  };
  const draggable = !!(docked && onPlace && !activity && !quick && !trial);
  const stopDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopDrag.current?.(), [libraryToken, docked]);
  const scopeLocked = locked || activity === 'search';
  function selectScope(next: string) {
    // A frame request changes the active preview id. Finish it before a new
    // directory query can abort the response and leave a stale selection.
    if (activity === 'preview') queuedScope.current = next;
    else openScope(next);
  }
  function openScope(next: string) {
    setActor(undefined);
    if (next === 'media' || next === 'psd') openMedia(next === 'psd');
    else if (next === 'shelf') { setMedia(undefined); setPictures(false); setShelf(true); setKept(undefined); setError(''); }
    else if (next === 'pictures') switchTo(true);
    else browseTimelines(next === 'scenes');
  }
  const chooseMode = <div className="arsenal-modes">
    <Button variant={viewingSymbols && !scenes ? 'primary' : 'secondary'} aria-label="查找元件列表" disabled={scopeLocked}
      aria-pressed={viewingSymbols && !scenes} onClick={() => selectScope('symbols')}><FileStack size={16} />元件</Button>
    <Button variant={viewingSymbols && scenes ? 'primary' : 'secondary'} aria-label="整场" disabled={scopeLocked}
      aria-pressed={viewingSymbols && scenes} onClick={() => selectScope('scenes')}><Clapperboard size={16} />整场</Button>
    <Button variant={viewingPictures ? 'primary' : 'secondary'} aria-label="浏览图片" disabled={scopeLocked}
      aria-pressed={viewingPictures} onClick={() => selectScope('pictures')}><Images size={16} />图片</Button>
    <Button variant={layered ? 'primary' : 'secondary'} aria-label="分层" title="分层 PSD" disabled={scopeLocked}
      aria-pressed={layered} onClick={() => selectScope('psd')}><Layers size={16} />分层</Button>
    <Button variant={media && !layered ? 'primary' : 'secondary'} aria-label="影音" disabled={scopeLocked}
      aria-pressed={!!media && !layered} onClick={() => selectScope('media')}><Film size={16} />影音</Button>
    <Button variant={viewingShelf ? 'primary' : 'secondary'} aria-label="选集" disabled={scopeLocked}
      aria-pressed={viewingShelf} onClick={() => selectScope('shelf')}>
      <ListChecks size={16} />选集</Button>
  </div>;
  return <div className="fla-symbol-browser" data-wide={wide} data-docked={!!docked}
    onDragStart={event => {
      const source = (event.target as HTMLElement).closest<HTMLButtonElement>('.arsenal-shelf-item, .fla-symbol-list > button[aria-pressed]');
      if (!source || !draggable || !source.draggable) return;
      const identity = source.dataset.trialCandidate, sourceFrame = source.dataset.trialFrame;
      if (!identity || !canOpenTrialSource(source, identity, sourceFrame)) { event.preventDefault(); return; }
      const current = shotStore.getCurrentShotId();
      const instance = editorProjectStore.getProjectInstanceId();
      if (!current || instance === null) { event.preventDefault(); return; }
      stopDrag.current = beginTrialDrag(event.dataTransfer, { projectId: snapshot.project.id,
        projectInstanceId: instance, projectRevision: snapshot.revision, shotId: current }, destination => {
        if (!canOpenTrialSource(source, identity, sourceFrame) || snapshot !== editorProjectStore.getSnapshot() ||
          current !== shotStore.getCurrentShotId()) { setError('候选或镜头已变化，请重新拖入。'); return; }
        if (source.dataset.boardRow || !preview || source.getAttribute('aria-pressed') !== 'true') source.click();
        openTrial(destination.kind === 'timeline' ? undefined : destination.point, identity, destination);
      });
    }}
    onDragEnd={() => stopDrag.current?.()}
    onPaste={event => {
    if (media || mediaBusy || activity || trial || quick || (event.target as HTMLElement).closest('textarea, [contenteditable=true]')) return;
    const file = Array.from(event.clipboardData.files).find(f => f.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    event.stopPropagation();
    openQuick('crop', { label: '粘贴的图片', file });
  }} onKeyDown={event => {
    if (dockMedia && event.key === 'Escape' && !locked) { event.stopPropagation(); setMediaChoice(undefined); return; }
    if (trial || media) return;
    if (event.key === 'Escape' && activity && activity !== 'commit') { event.stopPropagation(); cancel(); return; }
    if (actor && !quick && event.key === 'Escape' && !locked) { event.stopPropagation(); closeActor(); return; }
    if (locked || quick || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>('.arsenal-tiles > button, .fla-symbol-list > button[aria-pressed], .arsenal-shelf-item');
    if (!row && (target !== input.current || event.key !== 'ArrowDown')) return;
    if (event.key === ' ' && row) {
      if (row.getAttribute('aria-pressed') !== 'true') row.click();
      openQuick();
    } else if (['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
      const down = event.key === 'ArrowDown';
      const columns = row && viewingPictures && view.layout === 'grid' && (down || event.key === 'ArrowUp')
        ? Math.max(1, getComputedStyle(row.parentElement!).gridTemplateColumns.split(' ').length) : 1;
      move(row ? (down || event.key === 'ArrowRight' ? columns : -columns) : 1, row ?? target);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    <form className="fla-symbol-search" onSubmit={event => {
      event.preventDefault();
      if (locked) return;
      if (actor || viewingShelf) return;
      if (media) setMedia({ ...media, search: mediaText.trim() });
      else if (viewingSymbols) void find(undefined, deep, source, search.trim(), scenes,
        hybridOpen && !scenes ? { ...(semanticText.trim() ? { text: semanticText.trim() } : {}),
          ...(semanticPath.trim() ? { pathFilter: semanticPath.trim() } : {}), ...(semanticReference ? { reference: semanticReference } : {}) } : undefined);
      else void look({ kind: 'visual', ...(restored || pictureRequest.current.historyGuard ? { historyGuard: true as const, pathFilter: pictureRequest.current.pathFilter } : {}), ...(description.trim() ? { text: description.trim() } : {}) });
    }}>
      <IconButton aria-label={wide ? '收起百宝阁' : '展开百宝阁'} title={wide ? '收起百宝阁' : '展开百宝阁'}
        disabled={locked} variant="secondary" icon={wide ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        onClick={() => { setExpanded(!wide); if (docked) onExpand?.(); }} />
      {dockMedia ? <>
        <IconButton aria-label={layered ? '返回分层列表' : '返回影音列表'} title="返回列表" variant="secondary" icon={<ArrowLeft size={16} />}
          disabled={locked} onClick={() => setMediaChoice(undefined)} />
        <strong className="arsenal-media-title" title={dockMedia.relativePath}>{leaf(dockMedia.relativePath)}</strong>
      </> : docked ? <select aria-label="浏览范围" value={layered ? 'psd' : media ? 'media' : viewingShelf ? 'shelf' : viewingPictures ? 'pictures' : scenes ? 'scenes' : 'symbols'}
        disabled={scopeLocked} onChange={event => selectScope(event.target.value)}>
        <option value="symbols">元件</option><option value="scenes">整场</option><option value="pictures">图片</option><option value="psd">分层</option><option value="media">影音</option><option value="shelf">选集</option>
      </select> : wide || !viewingSymbols ? chooseMode : <IconButton variant="secondary" aria-label="浏览图片" title="浏览图片"
        icon={<Images size={16} />} disabled={scopeLocked} onClick={() => selectScope('pictures')} />}
      {!docked && (viewingPictures ? <>
        <IconButton aria-label="从画布找图" title="从画布找图" disabled={!!activity} variant="secondary"
          icon={<Monitor size={16} />} onClick={() => {
            try { openQuick('crop', { label: '当前画布', png: stageReference() }); }
            catch { setError('请先打开可见的镜头。'); }
          }} />
        <IconButton aria-label="从图片或视频找图" title="从图片或视频找图 · 也可以粘贴图片" disabled={!!activity}
          variant="secondary" icon={<FileImage size={16} />} onClick={() => referenceInput.current?.click()} />
        <input hidden ref={referenceInput} type="file" accept={referenceTypes} onChange={event => {
          const file = event.currentTarget.files?.[0];
          if (file) openQuick('crop', { label: file.name, file });
          event.currentTarget.value = '';
        }} />
      </> : <Search size={16} aria-hidden="true" />)}
      {dockMedia ? null : media ? <>
        {!layered && <select aria-label="影音类型" value={media.filter ?? ''} disabled={locked} onChange={e =>
          setMedia({ search: mediaText.trim(), filter: e.target.value as MediaSearch['filter'] || undefined })}>
          <option value="">视频与声音</option><option value="video">视频与动图</option><option value="audio">声音</option>
            <option value="sequence">图片序列</option>
        </select>}
        <input ref={input} type="search" disabled={locked} maxLength={260} aria-label={layered ? '搜索分层画稿' : '搜索影音'}
          placeholder="文件名或路径" value={mediaText} onChange={e => setMediaText(e.target.value)} />
      </> : actor ? <input type="search" ref={input} disabled={locked} maxLength={260}
        aria-label="筛选造型" placeholder="动作、表情、部件" value={actorQuery} onChange={event => setActorQuery(event.target.value)} />
        : viewingShelf ? <input type="search" ref={input} disabled={locked} maxLength={260}
        aria-label="筛选选集" placeholder="名称、标签、批注" value={shelfQuery} onChange={event => setShelfQuery(event.target.value)} />
        : viewingPictures ? <input type="search" ref={input} disabled={locked} maxLength={260}
        aria-label="搜索图片" placeholder="描述画面" value={description} onChange={event => setDescription(event.target.value)} />
        : <input type="search" ref={input} disabled={locked} aria-label={scenes ? '搜索整场' : '搜索元件'}
          placeholder={scenes ? '文件名、场景名或 #短号' : '元件名或 #短号'}
          maxLength={260} value={search} onChange={event => setSearch(event.target.value)} />}
      {viewingSymbols && !actor && !scenes && <IconButton aria-label="深入元件库" title="含嵌套部件和未上台元件" aria-pressed={deep} disabled={locked}
        variant={deep ? 'primary' : 'secondary'} icon={<Layers size={16} />} onClick={() => void find(undefined, !deep)} />}
      {viewingSymbols && !actor && !scenes && <Button type="button" variant={hybridOpen ? 'primary' : 'secondary'}
        aria-pressed={hybridOpen} disabled={locked} onClick={() => setHybridOpen(!hybridOpen)}>原名＋外观</Button>}
      {viewingSymbols && !actor && !scenes && hybridOpen && <>
        <input type="search" aria-label="外观描述" placeholder="中文外观描述" maxLength={260} disabled={locked}
          value={semanticText} onChange={event => setSemanticText(event.target.value)} />
        <input type="search" aria-label="限制素材路径" placeholder="路径片段（可选）" maxLength={260} disabled={locked}
          value={semanticPath} onChange={event => setSemanticPath(event.target.value)} />
        {semanticReference ? <Button type="button" variant="secondary" title={semanticReference.relativePath} disabled={locked}
          onClick={() => setSemanticReference(undefined)}>清除参考图</Button> : chosen && !chosen.availability && <Button type="button"
          variant="secondary" disabled={locked} onClick={() => setSemanticReference(pictureFile(chosen))}>参考当前选图</Button>}
      </>}
      {!viewingShelf && !actor && !dockMedia && (docked
        ? <IconButton aria-label="搜索" title="搜索" type="submit" variant="secondary" icon={<Search size={16} />} disabled={locked} />
        : <Button type="submit" variant="secondary" disabled={locked}>搜索</Button>)}
      {docked && <IconButton aria-label="关闭百宝阁" title="关闭百宝阁" variant="secondary" icon={<X size={16} />}
        disabled={locked} onClick={onClose} />}
      {activity && <span role="status">{activities[activity]}</span>}
      {activity && activity !== 'commit' && <Button variant="secondary" onClick={cancel}>取消</Button>}
      {wide && !media && <PictureTools view={view} change={setView} pictures={viewingPictures} />}
    </form>
    {viewingPictures && !!rounds.length && <div className="arsenal-method" role="group" aria-label="本次查找历史">
      <strong>本次查找历史 · {rounds.length} 轮</strong>
      {rounds.length > VISIBLE_ROUNDS && <select aria-label="较早的查找轮次" value="" disabled={!!activity || locked}
        onChange={event => { const round = rounds.find(row => row.id === Number(event.currentTarget.value)); if (round) void restoreRound(round); }}>
        <option value="">回到较早轮次</option>
        {rounds.slice(0, -VISIBLE_ROUNDS).map(round => <option key={round.id} value={round.id}>第 {round.id} 轮</option>)}
      </select>}
      {rounds.slice(-VISIBLE_ROUNDS).map(round => <Button key={round.id} type="button" variant="secondary" disabled={!!activity || locked}
        onClick={() => void restoreRound(round)}>回到第 {round.id} 轮</Button>)}
    </div>}
    {viewingPictures && restored && <section aria-label="已恢复查询与候选" className="arsenal-method">
      <strong>第 {restored.round.id} 轮 · 历史候选仅作记录，当前状态已重新核对</strong>
      <div>{restored.round.directory} · {restored.round.request.text ?? '参考图查找'}{restored.round.request.pathFilter && ' · ' + restored.round.request.pathFilter}</div>
      {referenceGroup.map(ref => <div key={refKey(ref)} title={ref.relativePath + ' · ' + ref.sourceVersion}>{ref.avoid ? '反例' : '正例'} · {focusNames[ref.aspect]} · {leaf(ref.relativePath)} ·
        {historyNames[restored.checks[pictureKey(ref)] ?? 'unavailable']}{ref.region && ' · 选区 ' + [ref.region.x, ref.region.y, ref.region.width, ref.region.height].join(',')}{ref.weight && ' · 权重 ' + ref.weight}</div>)}
      {restored.round.truncated && <div>只保存当时最多 {MAX_ROUND_CANDIDATES} 项候选记录，更多范围需重新查找。</div>}
      {restored.round.temporary && <div>临时截帧 · {restored.round.temporary.label} ·
        {temporaryCurrent(restored.round) ? '本次会话取样可用' : restored.round.temporary.replayable ? '取样已失效，请重新截帧' : '原元件未固定可核对来源，请重新打开并截帧'}
        {restored.round.temporary.region && ' · 选区 ' + Object.values(restored.round.temporary.region).join(',')}</div>}
      <Button type="button" disabled={!!activity || (restored.round.temporary && !temporaryCurrent(restored.round)) ||
        queryReferences(restored.round.request).some(ref => restored.checks[pictureKey(ref)] !== 'current')}
        onClick={() => {
          if (restored.round.temporary) {
            if (!temporaryCurrent(restored.round)) return;
            temporaryBasis.current = restored.round.temporary;
            void look({ ...restored.round.request, pixels: temporarySamples.current.get(restored.round.id)!, historyGuard: true });
          } else void look({ ...restored.round.request, historyGuard: true });
        }}>按原条件重新查找</Button>
      <select aria-label="历史候选关注点" value={historyAspect} onChange={event => setHistoryAspect(event.currentTarget.value as LibraryAspect)}>
        {Object.entries(focusNames).map(([aspect, label]) => <option key={aspect} value={aspect}>{label}</option>)}
      </select>
      {restored.round.candidates.map(item => {
        const status = restored.checks[pictureKey(item)] ?? 'unavailable';
        return <div key={pictureKey(item)} title={item.relativePath}>{leaf(item.relativePath)} · {historyNames[status]} ·
          {choices[pictureKey(item)] === 'keep' ? '临时保留' : choices[pictureKey(item)] === 'exclude' ? '临时排除' : '未标记'}
          {item.score !== undefined && ' · 原轮相似度 ' + item.score.toFixed(2)}
          <Button type="button" variant="secondary" disabled={!!activity || status !== 'current'}
            onClick={() => markPicture(item, 'keep')}>临时保留</Button>
          <Button type="button" variant="secondary" disabled={!!activity || status !== 'current'}
            onClick={() => markPicture(item, 'exclude')}>临时排除</Button>
          <Button type="button" variant="secondary" disabled={!!activity || status !== 'current'}
            onClick={() => rememberReference({ ...pictureFile(item), aspect: historyAspect })}>设为正例</Button>
          <Button type="button" variant="secondary" disabled={!!activity || status !== 'current'}
            onClick={() => rememberReference({ ...pictureFile(item), aspect: historyAspect, avoid: true })}>设为反例</Button>
        </div>;
      })}
    </section>}
    {viewingPictures && !!referenceGroup.length && <div className="arsenal-method" role="group" aria-label="多图参考组">
      <strong>多图参考组 · 逐项圈选，同关注点与正反类型只替换一项</strong>
      {referenceGroup.map(row => <Button key={refKey(row)} type="button" variant="secondary"
        aria-label={`移除参考 · ${row.avoid ? '反例 · ' : ''}${focusNames[row.aspect]} · ${leaf(row.relativePath)}`}
        title={'移除参考 · ' + row.relativePath} disabled={locked || !!activity} onClick={() => changeReferenceGroup(referenceGroup.filter(ref => refKey(ref) !== refKey(row)))}>
        {row.avoid ? '反例 · ' : ''}{focusNames[row.aspect]} · {leaf(row.relativePath)}{row.region ? '（选区）' : ''} <X size={14} aria-hidden="true" />
      </Button>)}
      <Button type="button" variant="secondary" disabled={locked || !!activity || !referenceGroup.some(row => !row.avoid) ||
        !!restored && referenceGroup.some(row => restored.checks[pictureKey(row)] !== 'current')}
        onClick={() => void look({ kind: 'visual', references: referenceGroup, ...(restored || pictureRequest.current.historyGuard ? { historyGuard: true as const, pathFilter: pictureRequest.current.pathFilter } : {}), ...(description.trim() ? { text: description.trim() } : {}) })}>按参考组查找</Button>
      <Button type="button" variant="secondary" disabled={locked || !!activity} onClick={() => changeReferenceGroup([])}>清空参考组</Button>
    </div>}
    {media && <ArsenalMedia query={media} onSource={scopeTo} invoke={invoke} docked={docked} chosen={mediaChoice} setChosen={setMediaChoice} {...mediaScope} />}
    <div className="fla-symbol-content" hidden={!!media} data-left={wide && view.left} data-right={!docked && (!expanded || view.right)}
      style={{ '--arsenal-left': leftWidth + '%', '--arsenal-right': rightWidth + '%' } as CSSProperties}>
      {wide && view.left && <aside className="arsenal-sources">
        <Button variant="secondary" disabled={!!activity} title={directory}
          onClick={() => { if (viewingPictures) { setDescription(''); void look({ kind: 'visual' }); } else scopeTo(); }}>
          <Folder size={16} /><span>{directory}</span>
        </Button>
        {!viewingShelf && <Button variant="secondary" disabled={scopeLocked} onClick={() => selectScope('shelf')}><ListChecks size={16} /><span>选集与集合</span></Button>}
        {viewingShelf && <div className="arsenal-source-collections" ref={setShelfNavigation} />}
        {!!recent.length && <small>最近查看</small>}
        {recent.map(item => <Button key={item.code} title={item.libraryItemName}
          aria-label={'最近查看 ' + item.libraryItemName} aria-pressed={!viewingPictures && selectedSymbol(item, selected)} variant="secondary" disabled={locked}
          onClick={() => { setActor(undefined); setPictures(false); setShelf(false); void show(item); }}><span>{item.displayName || item.libraryItemName}</span></Button>)}
      </aside>}
      {wide && view.left && <ResourceBrowserDivider label="调整来源栏宽度" value={leftWidth} initial={14}
        min={10} max={25} onChange={setLeftWidth} />}
      <div className="arsenal-center" onDoubleClick={event => {
        if (!locked && (event.target as HTMLElement).closest('button[data-cover-index], button[data-trial-candidate], button.arsenal-shelf-item')) openQuick();
      }}>
        {actor && <ArsenalActor approvedActorCheck={approvedActorCheck} draggable={draggable} query={actorQuery} anchor={actor.anchor} selected={selected} preview={preview} busy={!!activity}
          workScope={!snapshot.dirty && editorProjectStore.getProjectInstanceId() !== null ? { projectRoot: snapshot.projectRoot,
            projectId: snapshot.project.id, openInstanceId: editorProjectStore.getProjectInstanceId()!, revision: snapshot.revision } : undefined}
          invoke={invoke} onClose={closeActor}
          onPick={item => void show(item, undefined, item.code === actor.anchor.code ? actor.frame : undefined)} />}
        {viewingShelf && <ArsenalShelf navigationTarget={wide && view.left && !narrow ? shelfNavigation : undefined} project={snapshot.project} libraryToken={libraryToken} onOpen={onOpenShelf} draggable={draggable} invoke={invoke} revision={shelfRevision} locked={locked} query={shelfQuery} onQuery={setShelfQuery}
          onGap={(candidate, frameIndex, digest) => void show(candidate, undefined, frameIndex, undefined, digest)}
          isSelected={(card, rowId) => selectedSymbol(card.candidate, selected) && (rowId ? rowId === boardPick?.id : frame === card.frameIndex)}
          onPick={(card, resolve, digest, pick) => resolve ? void show(card.candidate, undefined, card.frameIndex, resolve, digest, pick)
            : void showStored(card.candidate, card.id, card.frameIndex)} />}
        {viewingSymbols && source && <div className="arsenal-scope">
          <IconButton aria-label="返回图片" title="返回图片" icon={<ArrowLeft size={16} />} disabled={!!activity}
            variant="secondary" onClick={() => switchTo(true)} />
          <span title={source}>{fileCaption(source) || '当前文件'}</span>
          <IconButton aria-label="取消文件范围" title="取消文件范围" icon={<X size={16} />} variant="secondary"
            disabled={!!activity} onClick={() => scopeTo()} />
        </div>}
        {gallery && <FlaPictureGrid key={galleryEpoch} page={gallery} invoke={invoke} view={view} selected={chosen}
          select={item => void pick(item)} choices={choices} onRetrieve={item => void retrieve(item, true)} locked={locked} busy={!!activity} show={viewingPictures}
          more={() => void look({ ...pictureRequest.current, fileOffset: gallery.next! })} />}
        <div className="fla-symbol-list" ref={results} hidden={!viewingSymbols}>
        {hybridResult && <strong>原名精确命中</strong>}
        {items.map(item => <button type="button" draggable={draggable} data-trial-candidate={trialCandidateIdentity(item)}
          data-trial-frame={selectedSymbol(item, selected) ? preview?.target.selectedFrameIndex : undefined}
          key={JSON.stringify([item.relativePath, item.archiveEntry, item.code])}
          title={[item.relativePath, item.archiveEntry, item.libraryItemName, '#' + item.code, ...(item.parents ?? [])].filter(Boolean).join('\n')} aria-label={item.sourceTimelineIndex === undefined ? item.libraryItemName : item.displayName} aria-pressed={selectedSymbol(item, selected)} disabled={locked}
          onClick={() => void show(item)}>
          <span>{item.displayName || item.libraryItemName}</span>
          {(!expanded || (item.location && item.location !== 'stage')) && <small title={item.relativePath}>
            {[expanded ? '' : '#' + item.code, item.location === 'nested' ? item.stageOwner
              : item.location === 'unplaced' ? '未上台' : item.location === 'unknown' ? '归属待核对' : ''].filter(Boolean).join(' · ')}
          </small>}
        </button>)}
        {pendingSources.map(item => item.availability === 'unknown'
          ? <small key={item.relativePath + item.sourceVersion} role="status" title={item.relativePath}>到件待核对（内名待查） · {leaf(item.relativePath)}</small>
          : <Button key={item.relativePath + item.sourceVersion} variant="secondary"
            title={item.relativePath} disabled={!!activity || locked} onClick={() => void retrieve(item)}>
            取回云端素材（内名待查） · {leaf(item.relativePath)}
          </Button>)}
        {!activity && !items.length && !pendingSources.length && !error && <span>{next || (coverage && (coverage.outsideWindow === 'unknown' || coverage.partial || coverage.parseFailed || coverage.unavailable)) ? '本窗口没有命中，仍有未查或未能读取的来源' : hybridResult ? (lastSearch.current.phrase.trim() ? '没有原名命中' : '未指定原名') : scenes ? '没有匹配的场景' : '没有匹配的元件'}</span>}
        {coverage && <small title="本次来源窗口，按原件或 ZIP 成员去重；留存证据仅匹配记录版本，未重新验证媒体字节，非整库识图或验片。">
          本窗口已发现 {coverage.discovered} · 已解析 {coverage.parsed} · 解析未全 {coverage.partial} · 解析失败 {coverage.parseFailed} · 未能读取 {coverage.unavailable}
          <br />有留存画面 {coverage.visualObserved} · 有演员归认记录 {coverage.recognized} · 有原生试演成功记录 {coverage.actorTrialRecorded}
          {coverage.evidenceUnknown > 0 && ` · ${coverage.evidenceUnknown} 项证据待核对`}
          {coverage.outsideWindow === 'unknown' && ' · 窗口外范围待查'}
        </small>}
        {next && !activity && <Button variant="secondary" onClick={() => void find(next)}>继续查找</Button>}
        {skipped > 0 && <small>{coverage ? '累计读取提示 ' + skipped + ' 条' : '有 ' + skipped + ' 项未能读取'}</small>}
        {hybridResult && (hybridResult.text || hybridResult.reference) && <section aria-label="单列相似图片">
          <strong>相似图片（独立方案）</strong>
          {similarGallery ? <FlaPictureGrid page={similarGallery} invoke={invoke} view={{ ...view, size: Math.min(view.size, 104) }}
            select={item => openSimilar(item)} more={() => openSimilar()} locked={locked} busy={false} show={viewingSymbols} />
            : <><small>{similarError || (activity === 'search' ? '正在查找相似图片' : '相似图片尚未查完')}</small>
              {!activity && <Button variant="secondary" onClick={() => {
                const id = restart('search'); setSimilarError('');
                void loadSimilar(hybridResult, id).finally(() => finish(id));
              }}>继续查看相似图片</Button>}</>}
        </section>}
      </div>
      </div>
      {wide && view.right && <ResourceBrowserDivider label="调整预览栏宽度" value={rightWidth} initial={29}
        min={20} max={48} side="right" onChange={setRightWidth} />}
      {!docked && (!expanded || view.right) && (viewingPictures && sheet && chosen && cover ?
        <ArsenalSpriteSheet file={pictureFile(chosen)} src={'data:image/png;base64,' + cover} onBack={() => setSheet(false)}
          invoke={invoke} {...mediaScope} locked={locked || !!activity} /> : viewingPictures ?
        <section className="fla-symbol-detail" aria-label="图片预览">
          <div className={picturePreview?.frameCount ? 'fla-symbol-image arsenal-film' : 'fla-symbol-image'}
            onClick={() => { if (cover && !picturePreview?.frameCount) openQuick(); }}>
            {picturePreview?.frameCount && chosen ? <MotionPreview key={pictureKey(chosen)}
              item={{ ...pictureFile(chosen), kind: 'video' }} invoke={invoke} locked={locked || !!activity}
              preview={{ ...picturePreview, kind: 'media-preview' }} />
              : cover && chosen ? <img src={'data:image/png;base64,' + cover} alt={leaf(chosen.relativePath)} />
                : <Image size={36} aria-hidden="true" />}
          </div>
          {chosen && <>
            <span title={chosen.relativePath} className="arsenal-caption">{fileCaption(chosen.relativePath) || '图片'}{picturePreview?.sourceMimeType === 'image/webp' &&
              ' · WebP' + (picturePreview.width && picturePreview.height ? ' · ' + picturePreview.width + ' × ' + picturePreview.height : '')}</span>
            <div className="fla-symbol-adopt">
              <IconButton aria-label="放大查看" title="放大查看" variant="secondary" icon={<ZoomIn size={16} />}
                disabled={!cover} onClick={() => openQuick()} />
              <IconButton aria-label="圈选图片" title="圈选找图" variant="secondary" icon={<Crop size={16} />}
                disabled={!cover} onClick={() => openQuick('crop')} />
              <Button variant="secondary" aria-label="找相似" disabled={!!activity || !!chosen.availability} onClick={() => {
                setDescription('');
                void look({ kind: 'visual', reference: pictureFile(chosen) });
              }}><ScanSearch size={16} />找相似</Button>
              <Button type="button" variant="secondary" aria-pressed={choices[pictureKey(chosen)] === 'keep'} disabled={!!activity || !!chosen.availability}
                onClick={() => markPicture(chosen, 'keep')}>临时保留</Button>
              <Button type="button" variant="secondary" aria-pressed={choices[pictureKey(chosen)] === 'exclude'} disabled={!!activity || !!chosen.availability}
                onClick={() => markPicture(chosen, 'exclude')}>临时排除</Button>
              {cover && !picturePreview?.frameCount && picturePreview?.sourceMimeType !== 'image/webp' && /\.png$/iu.test(chosen.relativePath) &&
                <IconButton variant="secondary" aria-label="切分图集" title="切分图集" icon={<Grid2X2 size={16} />}
                  disabled={locked || !!activity} onClick={() => setSheet(true)} />}
              {cover && <AdoptMedia {...mediaScope} key={'adopt:' + pictureKey(chosen)} selection={pictureFile(chosen)}
                wholeSvg={editableSvg}
                timedVideo={!!picturePreview?.frameCount} animatedImage={!!picturePreview?.animatedImage} locked={locked || !!activity} />}
              {cover && editableSvg && <PlaceEditableSvg key={'svg:' + pictureKey(chosen)} file={pictureFile(chosen)}
                invoke={invoke} onBusy={mediaScope.onBusy} locked={locked || !!activity} />}
              <ArsenalMaterialLinks key={'links:' + pictureKey(chosen)} anchor={pictureFile(chosen)} invoke={invoke} locked={locked || !!activity}
                onSource={scopeTo} />
            </div>
          </>}
        </section> :
      <section className="fla-symbol-detail" aria-label="元件预览">
        <div className="fla-symbol-view" data-paired={!!(paired && preview)}>
          <div className="fla-symbol-image" onClick={() => { if (preview && !locked) openQuick(); }}>
            {preview && selected ? <img src={'data:image/png;base64,' + preview.pngBase64} alt={selected.libraryItemName} />
              : viewingShelf && savedStill && selected ? <img src={'data:image/png;base64,' + savedStill} alt={selected.libraryItemName} />
              : <Image size={36} aria-hidden="true" />}
            {preview?.target.isolatedHiddenLayer
              ? <small title="仅单独查看原画，原场景保持隐藏">隐藏层原画</small>
              : preview && paired && <small>{preview.target.kind === 'scene' ? '整场' : '元件'}</small>}
          </div>
          {preview && paired && <div className="fla-symbol-image" title={paired.relativePath}>
            {paired.frameCount ? <div className="arsenal-film fla-symbol-companion">
              <MotionPreview positionMs={pairedMs} key={paired.relativePath + paired.sourceVersion} invoke={invoke} locked={!!activity}
                item={{ kind: 'video', relativePath: paired.relativePath, sourceVersion: paired.sourceVersion }}
                preview={{ ...paired, kind: 'media-preview' }} />
            </div> : <img src={'data:image/png;base64,' + paired.pngBase64} alt={companionLabel(paired.relativePath)} />}
            <small>{companionLabel(paired.relativePath)}</small>
          </div>}
        </div>
        {preview && selected && <>
          <div className="fla-symbol-playhead">
            <IconButton aria-label="上一帧" variant="secondary" icon={<ChevronLeft size={16} />}
              disabled={!!activity || frame === 0} onClick={() => seek(frame - 1)} />
            <input type="range" aria-label="元件内部帧" min={0} max={preview.target.frameCount - 1}
              value={frame} disabled={!!activity || preview.target.frameCount < 2} onChange={event => setFrame(event.target.valueAsNumber)}
              onPointerUp={event => seek(event.currentTarget.valueAsNumber)}
              onKeyUp={event => seek(event.currentTarget.valueAsNumber)} onBlur={event => seek(event.currentTarget.valueAsNumber)} />
            <output>{frame + 1} / {preview.target.frameCount}</output>
            <IconButton aria-label="下一帧" variant="secondary" icon={<ChevronRight size={16} />}
              disabled={!!activity || frame + 1 >= preview.target.frameCount} onClick={() => seek(frame + 1)} />
            <IconButton aria-label="放大查看" title="放大查看" variant="secondary" icon={<ZoomIn size={16} />}
              disabled={!!activity} onClick={() => openQuick()} />
            {companions.length === 1 && <IconButton aria-label={'对照' + companionLabel(companions[0]!.relativePath)}
              title={'对照' + companionLabel(companions[0]!.relativePath)} aria-pressed={!!paired}
              disabled={!!activity} variant={paired ? 'primary' : 'secondary'} icon={<Columns2 size={16} />}
              onClick={() => void compare(paired ? undefined : companions[0]?.relativePath)} />}
            {companions.length > 1 && <select aria-label="选择同名预览" disabled={!!activity}
              value={paired?.relativePath ?? ''} onChange={event => void compare(event.target.value)}>
              <option value="">同名预览</option>
              {companions.map(file => <option key={file.relativePath} value={file.relativePath} title={file.relativePath}>{leaf(file.relativePath)}</option>)}
            </select>}
          </div>
          <div className="fla-symbol-adopt">
            <ArsenalMaterialLinks key={JSON.stringify([selected.relativePath, selected.sourceVersion, selected.archiveEntry])}
              anchor={selected} invoke={invoke} locked={!!activity} onCompare={file => void compare(file.relativePath, file)}
              onLinks={rows => {
                setDetached(previous => {
                  const current = new Set(previous);
                  for (const row of rows) {
                    if (row.detached) current.add(row.relativePath);
                    else current.delete(row.relativePath);
                  }
                  return current;
                });
                if (paired && rows.some(row => row.detached && row.relativePath === paired.relativePath)) setPaired(undefined);
              }} />
            {paired && <form className="fla-symbol-comparison" key={preview.previewId + paired.relativePath} onSubmit={event => {
              event.preventDefault();
              const field = event.currentTarget.elements.namedItem('difference') as HTMLInputElement;
              const text = field.value.trim();
              if (!text || activity || frame !== preview.target.selectedFrameIndex) return;
              void keep(text).then(saved => { if (saved) field.value = ''; });
            }}>
              <input name="difference" aria-label="对照差异" placeholder="对照差异" maxLength={400} required disabled={!!activity} />
              <Button type="submit" variant="secondary" disabled={!!activity || frame !== preview.target.selectedFrameIndex}
                title="保留当前帧并记录关联差异">记入选集</Button>
            </form>}
            {!trial && mode === 'sequence' && preview.target.frameCount > 1 &&
              <ArsenalFrameClip invoke={invoke} preview={preview} value={clip} onChange={setClip} onSeek={seek} disabled={!!activity} />}
            {onPlace && <IconButton aria-label="镜头试摆" title="在当前镜头试摆" variant="secondary"
              disabled={!!activity || frame !== preview.target.selectedFrameIndex || !snapshot.project.shots.length}
              icon={<Clapperboard size={16} />} onClick={() => openTrial()} />}
            {selected.sourceTimelineIndex === undefined && <IconButton aria-label="演员档案" title="演员档案" variant={actor ? 'primary' : 'secondary'}
              aria-pressed={!!actor} disabled={!!activity} icon={<UserRoundSearch size={16} />}
              onClick={() => { if (actor) closeActor(); else { setActorQuery(''); setActor({ anchor: selected, frame }); } }} />}
            <IconButton aria-label="加入选集" title={kept === preview.previewId ? '已保留' : '加入选集'}
              variant="secondary" aria-pressed={kept === preview.previewId} disabled={!!activity}
              icon={kept === preview.previewId ? <Check size={16} /> : <BookmarkPlus size={16} />} onClick={() => void keep()} />
            <select aria-label="目标镜头" value={shotId} disabled={!!activity} onChange={e => setShotId(e.target.value)}>
              {!snapshot.project.shots.length && <option value="">请先创建镜头</option>}
              {snapshot.project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
            </select>
            <select aria-label="采用方式" title={modeDetails[mode]} value={mode} disabled={!!activity} onChange={e => setMode(e.target.value as Mode)}>
              {availableModes.map(key => <option key={key} value={key} title={modeDetails[key]}>{names[key]}</option>)}
            </select>
            <Button disabled={!shotId || !!activity || !onPlace || invalidClip || frame !== preview.target.selectedFrameIndex}
              onClick={() => void place()}>放入镜头</Button>
          </div>
        </>}
      </section>)}
    </div>
    {error && <div role="alert">{error}</div>}
    {occurrences && preview && <FlaOccurrenceDialog {...occurrences} close={() => setOccurrences(undefined)} />}
    {trial && <ArsenalStage shot={trial} size={snapshot.project} fullscreen={docked} snapshot={trial.snapshot}
      label={[boardPick?.cue?.role, boardPick?.cue?.beat, selected?.displayName ?? selected?.libraryItemName].filter(Boolean).join(' · ')} invoke={invoke}
      mode={trialMode} onMode={setMode} incompatible={!trialModes.length} destination={trial.destination} preview={!trial.candidate || (selected && trialCandidateIdentity(selected) === trial.candidate) ? preview : undefined} onSeek={seek} range={clip} onRange={setClip}
      locked={locked} busy={!!activity} message={activity ? activities[activity] : error}
      onStep={delta => { setTrial(previous => previous && { ...previous, candidate: undefined }); move(delta); }} onClose={activity === 'commit' ? undefined : closeTrial} onPlace={box => void place(box)}
      modeOptions={trialModes.map(key =>
        <option key={key} value={key} title={modeDetails[key]}>{names[key]}</option>)} />}
    {quick && <ArsenalPreview fullscreen={docked} file={reference?.file}
      label={reference?.label ?? (viewingPictures ? fileCaption(chosen?.relativePath ?? '') : selected?.displayName ?? selected?.libraryItemName ?? '')}
      png={reference ? reference.png : viewingPictures ? cover : preview?.pngBase64} message={activity ? activities[activity] : error}
      onClose={closeQuick} onStep={reference ? undefined : move} cropping={quick === 'crop'}
      onRemember={!activity && viewingPictures && chosen && !reference && !chosen.availability ? (region, aspect, avoid) => {
        rememberReference({ ...pictureFile(chosen), aspect, region, ...(avoid && { avoid: true }) });
        closeQuick();
      } : undefined}
      onContrast={viewingPictures && chosen && !reference && !chosen.availability ? conditions => {
        const request: PictureRequest = { kind: 'visual', reference: pictureFile(chosen), contrast: conditions };
        closeQuick();
        setDescription('');
        setActor(undefined);
        setExpanded(true);
        setShelf(false);
        setPictures(true);
        void look(request);
      } : undefined}
      onFind={(region, image, aspect) => {
        const request: PictureRequest = viewingPictures && chosen && !reference
          ? { kind: 'visual', aspect, reference: { ...pictureFile(chosen), region } }
          : { kind: 'visual', aspect, pixels: framePixels(image, region, aspect) };
        if (request.pixels) {
          const basis = quickBasis.current;
          if (!basisCurrent(basis)) { setError('临时取样已失效，请重新截帧。'); return; }
          // FLA preview samples lack a native revalidatable history pin. Keep
          // their query/candidate record, but never replay the cached pixels.
          temporaryBasis.current = { ...basis!, region };
        }
        closeQuick();
        setDescription('');
        setActor(undefined);
        setExpanded(true);
        setShelf(false);
        setPictures(true);
        void look(request);
        requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
      }} />}
  </div>;
}
