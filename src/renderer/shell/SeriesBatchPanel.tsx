import { seriesQuotaMetricLabel } from './series-quota-view';
import { blankSeriesBrief, seriesAssistantModeLabels, seriesPolicyLabels, SeriesProductionBrief, SeriesProductionPlanSummary } from './SeriesProductionBrief';
import { exactSeriesHandoff, seriesHandoffQuotaMatches, seriesHandoffStamp, seriesPlanFocus, visibleSeriesPlan } from './series-production-view';
import { SeriesRoughCutReviewPanel } from './SeriesRoughCutReviewPanel';
import { SeriesDeliveryPanel } from './SeriesDeliveryPanel';
import { useEffect, useRef, useState } from 'react';
import type { SavedSeriesScene } from '../../shared/series-saved-scene';
import type { ProjectTemplateSummary } from '../../shared/project-api';
import type { SeriesEpisodeOptions } from '../../domain/models/seriesTemplate';
import type { SeriesBatchAction, SeriesBatchReceipt, SeriesEpisodeEditing, SeriesEpisodeTakeover, SeriesCutGap, SeriesContinuePreview, SeriesProductionPlan } from '../../shared/series-production-api';

function sceneSelection(preview: NonNullable<SeriesBatchReceipt['templateUpgrade']>, templateRoot: string,
  row: NonNullable<SeriesBatchReceipt['templateUpgrade']>['rows'][number],
  target: NonNullable<SeriesBatchReceipt['templateSceneCopy']>['target']) {
  const { shotId, layerId, dialogueId, slotId, oldAssetId, newAssetId } = target;
  return { episodeId: row.episodeId, templateRoot, expectedVersionId: preview.targetVersionId, shotId, layerId,
    dialogueId, slotId, oldAssetId, newAssetId, expectedSavedDigest: row.savedDigest!, expectedTargetSignature: preview.targetSignature };
}

type EpisodeDraft = {
  receiptAt?: string; editing: SeriesEpisodeEditing;
  script: string; shotId: string; dialogueId: string; recording: string;
  continuation?: { value: Extract<SeriesBatchAction, { kind: 'continue' }>['value'];
    result: SeriesContinuePreview; draftKey: string };
};

function episodeDraftKey(batchId: string, row: SeriesBatchReceipt['episodes'][number]) {
  return JSON.stringify([batchId, row.episodeId, row.projectId, row.projectRoot]);
}

export function SeriesBatchPanel({ template, directory, defaults, onOpen, onOpenScene }: {
  template: ProjectTemplateSummary; directory: string;
  defaults: Pick<SeriesEpisodeOptions, 'resourceMode' | 'bindings' | 'storyNote'>;
  onOpenScene?: (scene: SavedSeriesScene) => void;
  onOpen: (root: string, focus?: { projectId: string; shotId: string; layerId?: string }) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [batchId, setBatchId] = useState<string>(() => crypto.randomUUID());
  const [rows, storeRows] = useState(() => Array.from({ length: 12 }, (_, i) => ({
    episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), name: `第 ${i + 1} 集`, script: '', start: i, end: i + 1,
    bindings: {} as NonNullable<SeriesEpisodeOptions['bindings']>, productionPolicy: 'balanced' as keyof typeof seriesPolicyLabels,
  })));
  const [count, setCount] = useState(5);
  const [brief, setBrief] = useState(blankSeriesBrief);
  const [previewPlan, setPreviewPlan] = useState<{ input: string; plan: SeriesProductionPlan }>();
  const [savedPlan, setSavedPlan] = useState<SeriesProductionPlan>();
  const setRows = (next: typeof rows) => { storeRows(next); setPreviewPlan(undefined); };
  const [reviewSaved, setReviewSaved] = useState(false);
  const [savedBriefs, setSavedBriefs] = useState<Record<string, ReturnType<typeof blankSeriesBrief>>>({});
  const visible = rows.slice(0, count);
  const [receipt, setReceipt] = useState<SeriesBatchReceipt>();
  const savedBrief = (receipt && savedBriefs[receipt.batchId]) ?? blankSeriesBrief();
  const receiptRef = useRef(receipt);
  const receiptClock = useRef({ issued: 0, applied: 0 });
  function applyReceipt(value: SeriesBatchReceipt, order: number) {
    if (order < receiptClock.current.applied) return false;
    receiptClock.current.applied = order;
    receiptRef.current = value;
    setReceipt(value);
    return true;
  }
  const handoffRequest = useRef(0);
  const explicitBatchLookup = useRef<number | undefined>(undefined);
  const [handoff, setHandoff] = useState<{ stamp: string; value: SeriesEpisodeTakeover }>();
  const [drafts, setDrafts] = useState<Record<string, EpisodeDraft>>({});
  const [activeEpisodes, setActiveEpisodes] = useState<Record<string, string>>({});
  const selectedEpisode = receipt?.episodes.find(row => row.episodeId === activeEpisodes[receipt.batchId]);
  const draftId = receipt && selectedEpisode && episodeDraftKey(receipt.batchId, selectedEpisode);
  const stored = draftId ? drafts[draftId] : undefined;
  const draft = stored?.receiptAt === selectedEpisode?.projectUpdatedAt ? stored : undefined;
  const { editing, script = '', shotId = '', dialogueId = '', recording = '', continuation } = draft ?? {};
  function updateDraft(patch: Partial<EpisodeDraft>) {
    if (!draftId || !draft) return;
    setDrafts(current => current[draftId]?.editing === draft.editing
      ? { ...current, [draftId]: { ...current[draftId]!, ...patch } } : current);
  }
  const [upgradeRoot, setUpgradeRoot] = useState('');
  const [upgradeVersion, setUpgradeVersion] = useState('');
  const [upgradeSelection, setUpgradeSelection] = useState('');
  const [upgradeEpisodes, setUpgradeEpisodes] = useState<string[]>([]);
  const [candidateName, setCandidateName] = useState('');
  const [templateSceneCopy, setTemplateSceneCopy] = useState<NonNullable<SeriesBatchReceipt['templateSceneCopy']>>();
  const [upgradePreview, setUpgradePreview] = useState<{
    action: Extract<SeriesBatchAction, { kind: 'preview-template-upgrade' }>;
    value: NonNullable<SeriesBatchReceipt['templateUpgrade']>;
  }>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [statusIssue, setStatusIssue] = useState('');
  const [pausing, setPausing] = useState(false);
  const draftPlanInput = JSON.stringify([count, visible, brief, directory, defaults, template.templateRoot, template.series?.spec.versionId]);
  async function invoke(action: SeriesBatchAction, background = false) {
    if (background && (action.kind !== 'status' || explicitBatchLookup.current !== undefined ||
      receiptRef.current?.batchId !== action.batchId)) return;
    const order = ++receiptClock.current.issued;
    const lookup = action.kind === 'status' || action.kind === 'recover';
    if (lookup && !background) {
      explicitBatchLookup.current = order;
      receiptClock.current.applied = order;
      handoffRequest.current += 1;
      if (receiptRef.current && receiptRef.current.batchId.toLowerCase() !== action.batchId.toLowerCase()) {
        // The new lookup owns the screen, including while pending or failed.
        receiptRef.current = undefined;
        setReceipt(undefined);
        setHandoff(undefined);
        setPreviewPlan(undefined);
        setSavedPlan(undefined);
      }
    }
    if (!background) { setBusy(true); setIssue(''); setStatusIssue(''); }
    if (action.kind === 'pause') setPausing(true);
    const reportIssue = (message: string) => {
      if (action.kind !== 'status') setIssue(message);
      else if (order >= receiptClock.current.applied) setStatusIssue(message);
    };
    if (action.kind === 'continue' || action.kind === 'recover' || action.kind === 'submit') {
      handoffRequest.current += 1;
      setHandoff(undefined);
    }
    const handoffQuery = action.kind === 'takeover' ? {
      serial: ++handoffRequest.current, stamp: seriesHandoffStamp(receiptRef.current, action.episodeId),
    } : undefined;
    try {
      const response = await window.pandaStage.project.seriesProduction(action);
      if (response.ok) {
        if (action.kind === 'plan') {
          if (response.value.planning) setPreviewPlan({ input: draftPlanInput, plan: response.value.planning });
        } else if (action.kind === 'preview-template-upgrade') {
          if (response.value.batchId === receiptRef.current?.batchId && response.value.templateUpgrade)
            setUpgradePreview({ action, value: response.value.templateUpgrade });
        } else if (action.kind === 'copy-template-scene' || action.kind === 'adopt-template-scene' || action.kind === 'check-template-scene-import') {
          if (receiptRef.current?.batchId !== action.batchId || !applyReceipt(response.value, order)) return;
          if (response.value.templateSceneCopy) setTemplateSceneCopy(response.value.templateSceneCopy);
          if (response.value.templateSceneAdoption) {
            setUpgradePreview(undefined);
            setTemplateSceneCopy(undefined);
            setIssue('已存为新演法，可切回原版。');
          }
          if (response.value.templateSceneImportCheck) setIssue(response.value.templateSceneImportCheck.message);
        } else if (action.kind === 'plan-existing') setSavedPlan(response.value.planning);
        else if (action.kind === 'takeover') {
          const sameHandoffTarget = () => receiptRef.current?.batchId === action.batchId &&
            receiptRef.current.episodes.some(row => row.episodeId === action.episodeId &&
              row.projectRoot === action.projectRoot && row.projectId === action.projectId);
          const staleHandoff = () => {
            if (sameHandoffTarget()) {
              setHandoff(undefined);
              setIssue('这一集的接手记录已变化，请重新核对接手。');
            }
          };
          if (handoffQuery?.serial === handoffRequest.current) {
            const exact = exactSeriesHandoff(receiptRef.current, action, response.value);
            if (seriesHandoffStamp(receiptRef.current, action.episodeId) !== handoffQuery.stamp) {
              staleHandoff();
              return;
            }
            if (exact && seriesHandoffQuotaMatches(receiptRef.current, exact.value)) {
              receiptClock.current.applied = Math.max(order, receiptClock.current.applied);
              setHandoff(exact);
            } else {
              setHandoff(undefined);
              const refreshOrder = ++receiptClock.current.issued;
              const refreshed = await window.pandaStage.project.seriesProduction({ kind: 'status', batchId: action.batchId });
              if (handoffQuery.serial !== handoffRequest.current) return;
              if (seriesHandoffStamp(receiptRef.current, action.episodeId) !== handoffQuery.stamp) {
                staleHandoff();
                return;
              }
              if (!refreshed.ok || refreshed.value.batchId !== action.batchId) {
                setIssue('接手记录已变化，未能更新批次，请重新核对。');
                return;
              }
              if (!applyReceipt(refreshed.value, refreshOrder)) {
                staleHandoff();
                return;
              }
              const latest = exactSeriesHandoff(refreshed.value, action, response.value);
              if (exact && latest && seriesHandoffQuotaMatches(refreshed.value, latest.value)) {
                setHandoff(latest);
                setIssue('本集的额度记录已变化，已刷新批次。');
              } else setIssue('这一集的接手版本已变化，已刷新批次，请重新核对接手。');
            }
          }
        }
        else {
          if (lookup && (response.value.batchId.toLowerCase() !== action.batchId.toLowerCase() ||
            background && receiptRef.current?.batchId !== action.batchId)) return;
          const previousBatchId = receiptRef.current?.batchId;
          if (!applyReceipt(response.value, order)) return;
          if (action.kind === 'status') setStatusIssue('');
          if (action.kind === 'urgent-episode' || action.kind === 'apply-template-upgrade') setSavedPlan(undefined);
          if (action.kind === 'apply-template-upgrade' || previousBatchId !== response.value.batchId) setUpgradePreview(undefined);
          if (action.kind === 'upgrade-projects' || previousBatchId !== response.value.batchId) setUpgradeEpisodes([]);
          if (action.kind === 'submit' || previousBatchId !== response.value.batchId) {
            setPreviewPlan(undefined); setSavedPlan(undefined);
          }
        }
        return response.value;
      }
      reportIssue(response.message);
    } catch (error) {
      reportIssue(error instanceof Error ? error.message : String(error));
    } finally {
      if (explicitBatchLookup.current === order) explicitBatchLookup.current = undefined;
      if (action.kind === 'pause') setPausing(false);
      if (!background) setBusy(false);
    }
  }
  const outstanding = receipt?.episodes.some(row => row.state === 'running' || row.state === 'pending' || row.state === 'uncertain');
  const running = !receipt?.paused && receipt?.episodes.some(row => row.state === 'running' || row.state === 'pending');
  const pollingBatch = running && expanded && !busy ? receipt?.batchId : undefined;
  useEffect(() => {
    if (!pollingBatch) return;
    let active = true;
    const poll = async () => {
      await invoke({ kind: 'status', batchId: pollingBatch }, true);
      if (active) timer = window.setTimeout(poll, 900);
    };
    let timer = window.setTimeout(poll, 900);
    return () => { active = false; window.clearTimeout(timer); };
  }, [pollingBatch]);
  const handoffValue = handoff && handoff.stamp === seriesHandoffStamp(receipt, handoff.value.episodeId)
    ? handoff.value : undefined;
  useEffect(() => {
    if (handoff && !handoffValue) setHandoff(undefined);
  }, [handoff, handoffValue]);
  const selectedShot = editing?.shots.find(row => row.id === shotId);
  const selectedDialogue = selectedShot?.dialogues.find(row => row.id === dialogueId);
  const currentPlan = visibleSeriesPlan({ draftPlanInput, savedPlan, receipt });
  const draftPreview = visibleSeriesPlan({ draftPlanInput, previewPlan });
  const visibleResults = currentPlan && !receipt?.urgentEpisodeId ? [...receipt?.episodes ?? []].sort((a, b) =>
    currentPlan.episodes.findIndex(row => row.episodeId === a.episodeId) -
    currentPlan.episodes.findIndex(row => row.episodeId === b.episodeId)) : receipt?.episodes;
  const draftKey = JSON.stringify([receipt?.batchId, editing?.savedAt, editing?.episodeId, shotId, dialogueId, recording, script]);
  async function selectEpisode(episodeId: string, gap?: SeriesCutGap) {
    const target = receipt?.episodes.find(row => row.episodeId === episodeId);
    if (!receipt || !target?.projectId || !target.projectRoot) return;
    const { projectId, projectRoot } = target;
    const response = await invoke({ kind: 'inspect-episode', batchId: receipt.batchId, episodeId });
    const model = response?.editing;
    const confirmed = response?.episodes.find(row => row.episodeId === episodeId && row.projectId === projectId && row.projectRoot === projectRoot);
    if (!model || model.episodeId !== episodeId || response?.batchId !== receipt.batchId || !confirmed) return;
    const id = episodeDraftKey(receipt.batchId, confirmed);
    const prior = drafts[id];
    const restore = !gap && prior?.editing.sourceId === model.sourceId ? prior : undefined;
    const focus = seriesPlanFocus(currentPlan, target);
    const shot = model.shots.find(item => item.id === (gap?.shotId ?? restore?.shotId ?? focus?.shotId));
    const line = shot?.dialogues.find(item => item.id === (gap?.dialogueId ?? restore?.dialogueId));
    const audio = line && !line.hasRecording && model.recordings.find(item => item.id === restore?.recording);
    setActiveEpisodes(current => ({ ...current, [receipt.batchId]: episodeId }));
    setDrafts(current => ({ ...current, [id]: { receiptAt: confirmed.projectUpdatedAt, editing: model,
      shotId: shot?.id ?? '', dialogueId: line?.id ?? '', recording: audio ? audio.id : '', script: prior?.script ?? '' } }));
  }
  const request = (preview: boolean) => {
    const versionId = template.series?.spec.versionId;
    if (!versionId || (!preview && (brief.assistantMode === 'assist' || (brief.assistantMode && !brief.goal.trim())))) return;
    const value = { batchId, parentDirectory: directory, templateRoot: template.templateRoot,
      episodes: visible.map((row, order) => ({ name: row.name, productionPolicy: row.productionPolicy,
        episode: { ...defaults, episodeId: row.episodeId, operationId: row.operationId, templateVersionId: versionId,
          bindings: { ...defaults.bindings, ...row.bindings },
          productionOrder: order + 1, storyStart: row.start, storyEnd: row.end },
        input: { script: row.script, allowPartial: true },
      })) };
    if (preview) void invoke({ kind: 'plan', value: { ...value, brief } });
    else void invoke({ kind: 'submit', value: { ...value, brief: brief.goal.trim() ? brief : undefined } });
  };
  const canRequest = !!directory && visible.every(row => row.name.trim() && row.script.trim());
  return <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>分集制作</summary>
    {expanded && <>
      <fieldset disabled={busy || !!running}>
        <legend>每集脚本和剧情范围</legend>
        <label>分集数<select value={count} onChange={event => { setCount(Number(event.target.value)); setPreviewPlan(undefined); }}>
          {rows.map((_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
        </select></label>
        {visible.map((row, i) => <fieldset key={row.episodeId}>
          <legend>制作顺序 {i + 1}</legend>
          <label>工程名<input value={row.name} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, name: event.target.value } : value))} /></label>
          <label>制作策略<select value={row.productionPolicy} onChange={event => {
            const productionPolicy = event.currentTarget.value as keyof typeof seriesPolicyLabels;
            setRows(rows.map(value => value === row ? { ...value, productionPolicy } : value));
          }}>
            {Object.entries(seriesPolicyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>剧本<textarea rows={3} value={row.script} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, script: event.target.value } : value))} /></label>
          <label>剧情起点<input type="number" min={0} value={row.start} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, start: Number(event.target.value) } : value))} /></label>
          <label>剧情终点<input type="number" min={1} value={row.end} onChange={event => setRows(rows.map(value =>
            value === row ? { ...value, end: Number(event.target.value) } : value))} /></label>
          {!!template.series?.spec.slots.length && <details>
            <summary>只替换这一集的资源槽</summary>
            {template.series.spec.slots.map(slot => <label key={slot.id}>{slot.label}
              {slot.kind === 'voice' && slot.dialogueOrdinal ? ` · 第 ${slot.dialogueOrdinal} 句` : ''}
              <select value={row.bindings[slot.id] ?? ''} onChange={event => {
                const bindings = { ...row.bindings };
                if (event.target.value) bindings[slot.id] = event.target.value;
                else delete bindings[slot.id];
                setRows(rows.map(value => value === row ? { ...value, bindings } : value));
              }}>
                <option value="">沿用批次或模板默认</option>
                {template.seriesChoices?.find(choice => choice.slotId === slot.id)?.values.map(asset =>
                  <option key={asset.id} value={asset.id}>{asset.name}</option>)}
              </select>
            </label>)}
          </details>}
        </fieldset>)}
        <details>
          <summary>先拟可编辑的制作计划</summary>
          <SeriesProductionBrief value={brief} episodes={visible} saved={false}
            change={next => { setBrief(next); setPreviewPlan(undefined); }} />
          <button type="button" disabled={!canRequest || !brief.goal.trim() || brief.source !== 'authorized-text'}
            onClick={() => request(true)}>核对计划</button>
        </details>
        <button type="button" disabled={!canRequest || brief.assistantMode === 'assist' || (Boolean(brief.assistantMode) && !brief.goal.trim()) || !!brief.goal.trim() && brief.source !== 'authorized-text'}
          onClick={() => request(false)}>提交 {count} 集本地制作</button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>查询与恢复</legend>
        <label>批次 ID<input value={batchId} onChange={event => setBatchId(event.target.value)} /></label>
        <button type="button" onClick={() => void invoke({ kind: 'status', batchId })}>查询批次</button>
        <button type="button" onClick={() => void invoke({ kind: 'recover', batchId })}>恢复待运行分集</button>
        {receipt && outstanding && !receipt.paused && <button type="button" onClick={() => void invoke({
          kind: 'pause', batchId: receipt.batchId,
        })}>当前集结算后暂停</button>}
        {receipt?.urgentEpisodeId && <button type="button" onClick={() => void invoke({
          kind: 'urgent-episode', batchId: receipt.batchId, episodeId: null,
        })}>恢复原制作顺序</button>}
      </fieldset>
      {pausing && <p role="status">等待当前分集结算后确认暂停；不打断正在保存的工程。</p>}
      {receipt?.paused && <p role="status">原批次已暂停，保留现有工程与记录。
        <button type="button" disabled={busy} onClick={() => void invoke({ kind: 'recover', batchId: receipt.batchId })}>
          继续此批次
        </button>
      </p>}
      {receipt && <fieldset disabled={busy}>
        <legend>保留原稿并升级工程</legend>
        {receipt.episodes.map(row => <div key={row.episodeId}>
          <label><input type="checkbox" checked={upgradeEpisodes.includes(row.episodeId)}
            disabled={!row.projectRoot || !['completed', 'partial'].includes(row.state)}
            onChange={event => {
              const selected = event.target.checked;
              setUpgradeEpisodes(items => selected ? [...items, row.episodeId] : items.filter(id => id !== row.episodeId));
            }} />{row.name}</label>
          {row.projectUpgrade && <p>{row.projectUpgrade.state === 'blocked' ? '待处理：' + row.projectUpgrade.message
            : row.projectUpgrade.state === 'reused' ? '已复用' : '已升级'} · 原稿：{row.projectRoot}
            {row.projectUpgrade.destination && <> · 新版：{row.projectUpgrade.destination}</>}</p>}
        </div>)}
        <button type="button" disabled={!upgradeEpisodes.length}
          onClick={() => void invoke({ kind: 'upgrade-projects', batchId: receipt.batchId, episodeIds: upgradeEpisodes })}>
          仅升级选中 {upgradeEpisodes.length} 集
        </button>
      </fieldset>}
      {receipt && <fieldset disabled={busy}>
        <legend>系列模板升级与试用</legend>
        {!upgradePreview && receipt.sceneComparisons?.map(proof => <button type="button" key={proof.candidateProjectId}
          onClick={() => {
            setUpgradeRoot(proof.templateRoot);
            setUpgradeVersion(proof.targetVersionId);
            setUpgradeSelection(proof.episodeId);
            setTemplateSceneCopy(proof);
            void invoke({ kind: 'preview-template-upgrade', batchId: receipt.batchId, templateRoot: proof.templateRoot,
              expectedVersionId: proof.targetVersionId, scope: { kind: 'selected', episodeIds: [proof.episodeId] } });
          }}>
          {proof.target.resourceKind === 'actor' ? '继续试角' : '继续试声'} · {receipt.episodes.find(e => e.episodeId === proof.episodeId)?.name} · {proof.target.shotName} · {proof.target.layerName}
        </button>)}
        {receipt.pendingTemplateSceneImports?.map(operation => <div key={operation.operationId} role="status">
          <p>素材导入待核对：{operation.destination}；原操作 {operation.operationId}。未重新执行。</p>
          <button type="button" disabled={busy} onClick={() => void invoke({ kind: 'check-template-scene-import',
            batchId: receipt.batchId, operationId: operation.operationId })}>核对原素材导入操作</button>
        </div>)}
        {!upgradePreview && templateSceneCopy && !templateSceneCopy.target.resourceKind && receipt.episodes.some(episode => episode.episodeId === templateSceneCopy.episodeId && episode.projectId === templateSceneCopy.originalProjectId) &&
          <button type="button" onClick={() => onOpen(templateSceneCopy.candidateProjectRoot,
            { projectId: templateSceneCopy.candidateProjectId, shotId: templateSceneCopy.target.shotId, layerId: templateSceneCopy.target.layerId })}>打开已核对的比较副本</button>}
        <label>新版模板目录<input value={upgradeRoot} onChange={event => { setUpgradeRoot(event.target.value); setUpgradePreview(undefined); }} /></label>
        <label>新版模板版本 ID<input value={upgradeVersion} onChange={event => { setUpgradeVersion(event.target.value); setUpgradePreview(undefined); }} /></label>
        <label>分集范围<select value={upgradeSelection} onChange={event => { setUpgradeSelection(event.target.value); setUpgradePreview(undefined); }}>
          <option value="">全部未开始分集</option>
          {receipt.episodes.map(row => <option key={row.episodeId} value={row.episodeId}>{row.name}</option>)}
        </select></label>
        <button type="button" disabled={!upgradeRoot.trim() || !upgradeVersion.trim()} onClick={() => {
          setUpgradePreview(undefined);
          setTemplateSceneCopy(undefined);
          void invoke({ kind: 'preview-template-upgrade', batchId: receipt.batchId, templateRoot: upgradeRoot.trim(),
            expectedVersionId: upgradeVersion.trim(), scope: upgradeSelection ? { kind: 'selected', episodeIds: [upgradeSelection] } : { kind: 'all-unstarted' } });
        }}>预览模板差异</button>
        {upgradePreview?.action.batchId === receipt.batchId && <section aria-label="模板升级预览">
          <p>新版：{upgradePreview.value.targetVersionId}</p>
          <ul>{upgradePreview.value.rows.map(row => <li key={row.episodeId}>
            {receipt.episodes.find(item => item.episodeId === row.episodeId)?.name} · {row.fromVersionId} · {row.disposition === 'eligible' ? '可升级' : row.disposition === 'read-only' ? '只比较' : '缺项或版本相同'}
            <ul>{row.slotComparisons.map(slot => <li key={slot.slotId}>
              {slot.label} · {slot.original?.mediaDigest && slot.proposed?.mediaDigest &&
                slot.original.resourceId === slot.proposed.resourceId && slot.original.mediaDigest !== slot.proposed.mediaDigest
                ? '编号相同，素材不同'
                : slot.status === 'changed' ? '资源或定义变化' : slot.status === 'unchanged' ? '已核对一致' : '证据不足'}
              <p>原版：{slot.original?.name ?? '未核对'}；新版：{slot.proposed?.name ?? '未核对'}</p>
              <details><summary>查看版本与哈希证据</summary>
                {([slot.original, slot.proposed] as const).map((evidence, index) => <p key={index}>
                  {index === 0 ? '原版' : '新版'}：{evidence ? <>
                    资源 ID {evidence.resourceId}；库版本 {evidence.libraryVersionId ?? '未登记'}；
                    定义摘要 {evidence.definitionDigest}；素材 {evidence.media === 'verified' ? evidence.mediaDigest : evidence.media === 'not-required' ? '不需媒体' : '未核对'}
                  </> : '未核对'}
                </p>)}
              </details>
            </li>)}</ul>
            {row.notices.join('；')}
            {!!row.comparisonTargets?.length && row.savedDigest && <details>
              <summary>建立比较副本</summary>
              <label>副本名称<input value={candidateName} onChange={event => setCandidateName(event.target.value)} /></label>
              {row.comparisonTargets.map(target => <button key={target.slotId + target.shotId + (target.dialogueId ?? target.layerId)} type="button"
                disabled={busy || !candidateName.trim() || receipt.pendingTemplateSceneImports?.some(operation => operation.episodeId === row.episodeId)} onClick={() => {
                  setTemplateSceneCopy(undefined);
                  void invoke({ kind: 'copy-template-scene', batchId: receipt.batchId,
                    ...sceneSelection(upgradePreview.value, upgradePreview.action.templateRoot, row, target),
                    candidateName: candidateName.trim() });
                }}>
                  {target.resourceKind === 'actor' ? '试角' : target.resourceKind === 'voice' ? '试声' : '试换图片'} · {target.shotName} · {target.layerName}
                  {target.voiceClock && `（${target.voiceClock.startMs}–${target.voiceClock.endMs} ms）`}
                </button>)}
            </details>}
            {templateSceneCopy?.episodeId === row.episodeId && templateSceneCopy.originalSavedDigest === row.savedDigest &&
              templateSceneCopy.targetSignature === upgradePreview.value.targetSignature &&
              row.comparisonTargets?.some(t => t.shotId === templateSceneCopy.target.shotId && t.slotId === templateSceneCopy.target.slotId &&
                t.layerId === templateSceneCopy.target.layerId && t.dialogueId === templateSceneCopy.target.dialogueId) && <div>
              <button type="button" onClick={() => {
                const original = receipt.episodes.find(item => item.episodeId === row.episodeId);
                if (original?.projectRoot && original.projectId === templateSceneCopy.originalProjectId)
                  onOpen(original.projectRoot, { projectId: original.projectId, shotId: templateSceneCopy.target.shotId, layerId: templateSceneCopy.target.layerId });
              }}>原版镜头</button>
              <button type="button" onClick={() => onOpen(templateSceneCopy.candidateProjectRoot,
                { projectId: templateSceneCopy.candidateProjectId, shotId: templateSceneCopy.target.shotId, layerId: templateSceneCopy.target.layerId })}>打开比较副本</button>
              <strong>{templateSceneCopy.target.shotName} · {templateSceneCopy.target.layerName}</strong>
              <button type="button" disabled={busy || receipt.pendingTemplateSceneImports?.some(operation => operation.episodeId === row.episodeId)} onClick={() => {
                void invoke({ kind: 'adopt-template-scene', batchId: receipt.batchId,
                  ...sceneSelection(upgradePreview.value, upgradePreview.action.templateRoot, row, templateSceneCopy.target),
                  ...(templateSceneCopy.target.resourceKind && { candidateProjectId: templateSceneCopy.candidateProjectId }) });
              }}>{templateSceneCopy.target.resourceKind === 'voice' ? '仅采用这句配音' :
                templateSceneCopy.target.resourceKind === 'actor' ? '仅采用此角色出场' : '仅采用此图层素材'}（存为新演法）</button>

            </div>}
          </li>)}</ul>
          <p>只升级标为可升级的未开始分集，缺项和已开始分集保持原版。</p>
          <button type="button" disabled={!upgradePreview.value.rows.some(row => row.disposition === 'eligible')}
            onClick={() => void invoke({ ...upgradePreview.action, kind: 'apply-template-upgrade', token: upgradePreview.value.token })}>确认仅升级未开始分集</button>
          <button type="button" onClick={() => { setUpgradePreview(undefined); setTemplateSceneCopy(undefined); }}>取消预览（保留原版）</button>
        </section>}
      </fieldset>}
      {receipt?.episodes.some(row => row.projectId) && <details onToggle={event => setReviewSaved(event.currentTarget.open)}>
        <summary>基于已保存分集重排计划</summary>
        {reviewSaved && <SeriesProductionBrief key={receipt.batchId} value={savedBrief} episodes={receipt.episodes} saved
          change={next => { setSavedBriefs(current => ({ ...current, [receipt.batchId]: next })); setSavedPlan(undefined); }} />}
        <button type="button" disabled={busy || !!running || !savedBrief.goal.trim()}
          onClick={() => void invoke({ kind: 'plan-existing', batchId: receipt.batchId,
            brief: { ...savedBrief, source: 'saved-episodes' } })}>核对现有粗剪与续作顺序</button>
      </details>}
      {draftPreview && <SeriesProductionPlanSummary plan={draftPreview} />}
      {currentPlan && !draftPreview && <SeriesProductionPlanSummary plan={currentPlan} />}
      {receipt?.urgentEpisodeId && <p>临时优先只影响待运行分集，不打断当前集，不改变制作策略。</p>}
      {receipt && <p aria-label="分集制作进度">
        共 {receipt.episodes.length} 集：{receipt.episodes.filter(row => row.state === 'completed').length} 集完成，
        {receipt.episodes.filter(row => row.state === 'partial').length} 集部分完成，
        {receipt.episodes.filter(row => row.state === 'failed').length} 集有缺项，
        {receipt.episodes.filter(row => row.state === 'uncertain').length} 集待核对，
        {receipt.episodes.filter(row => row.state === 'running').length} 集记录为正在生产，
        {receipt.episodes.filter(row => row.state === 'pending').length} 集待开始。
      </p>}
      {visibleResults && <ul>{visibleResults.map(row => {
        const focus = seriesPlanFocus(currentPlan, row);
        return <li key={row.episodeId}>{row.name} · {({
        pending: '待开始', running: '正在生产', uncertain: '保存待核对', partial: '部分完成', completed: '完成', failed: '有缺项',
      })[row.state]} · {seriesPolicyLabels[row.productionPolicy ?? 'balanced']}
        {row.episodeId === receipt?.urgentEpisodeId ? <span> · 临时优先</span> : receipt &&
          (row.state === 'pending' || row.state === 'partial' || row.state === 'failed') &&
          <button type="button" disabled={busy} onClick={() => void invoke({
            kind: 'urgent-episode', batchId: receipt.batchId, episodeId: row.episodeId,
          })}>临时优先本集</button>}
        {row.templateVersionId && <span> · 模板版本 {row.templateVersionId}</span>}
        {row.notices?.length ? <span> · {row.notices.join('；')}</span> : null}
        {focus && <button type="button" disabled={busy || !!running} onClick={() => onOpen(focus.projectRoot, focus)}>先看优先镜头</button>}
        {row.projectRoot && <button type="button" onClick={() => onOpen(row.projectRoot!)}>打开此集</button>}
        {row.projectRoot && row.projectId && receipt && <button type="button" disabled={busy} onClick={() => {
          setHandoff(undefined);
          void invoke({ kind: 'takeover', batchId: receipt.batchId, episodeId: row.episodeId,
            projectId: row.projectId!, projectRoot: row.projectRoot! });
        }}>查看本集交接</button>}
        {row.projectUpdatedAt && row.state !== 'uncertain' && <button type="button" disabled={busy || !!running || !!receipt?.paused}
          onClick={() => void selectEpisode(row.episodeId)}>局部续作</button>}
      </li>})}</ul>}
      {handoffValue && <section aria-label="本集交接">
        <h3>{receipt?.episodes.find(row => row.episodeId === handoffValue.episodeId)?.name} · 本集交接（只读）</h3>
        <p>{{
          'verify-original-first': '原操作结果待核对，不要重发。',
          'await-running': '该操作尚未结算，先查询原操作。',
          'review-saved-edits': '保存版本或正式来源已有变化，续作前先核对手改。',
          'review-local-gaps': '先核对缺项，再选择需要局部续作的内容。',
          'skip-completed': '已有正式保存结果，不重复提交原要求。',
          'review-pending': '尚无可确认的正式结果，先检查原请求。',
        }[handoffValue.next]}</p>
        {handoffValue.brief && <p>导演目标：{handoffValue.brief.goal}{handoffValue.brief.assistantMode && ' · ' + seriesAssistantModeLabels[handoffValue.brief.assistantMode]}</p>}
        <p>原操作：{handoffValue.originalOperationId}；已保存：{handoffValue.saved.updatedAt}</p>
        <details><summary>原剧本</summary><pre>{handoffValue.originalInput.script}</pre></details>
        {handoffValue.latestRequest && <details><summary>最近续作请求</summary>
          <p>{handoffValue.latestRequest.operationId}</p><pre>{handoffValue.latestRequest.input.script}</pre>
        </details>}
        {handoffValue.historicalGaps.length > 0 && <details><summary>历史缺项（以最新粗剪核对为准）</summary>
          <ul>{handoffValue.historicalGaps.map((gap, index) => <li key={index}>{gap.label}：{gap.detail ?? gap.status}</li>)}</ul>
        </details>}
        {handoffValue.candidates && <details><summary>保留排练（采纳状态未核对）· {handoffValue.candidates.total}</summary>
          <ul>{handoffValue.candidates.entries.map(item => <li key={item.id}>{item.label} · {item.id}
            {item.source && ` · 原候选 ${item.source.candidateId}／v${item.source.candidateVersion}`}</li>)}</ul>
          {handoffValue.candidates.unreadableCount > 0 && <p>有 {handoffValue.candidates.unreadableCount} 条未能读取。</p>}
        </details>}
        {handoffValue.directorChoices && <details><summary>原导演采纳记录（只读核对）</summary>
          {handoffValue.directorChoices.status === 'unavailable' ? <p>原采纳记录不可读，不能据此认领或重发。</p> :
            <>
              <ul>{handoffValue.directorChoices.entries.map(item => <li key={item.reviewId}>{item.title} ·
                {item.savedTargets === 'match' ? '查询时保存版的改动目标匹配' : '保存目标未核实（可能未保存或后来修改）'} ·
                候选 {item.selection.candidateId}／v{item.selection.candidateVersion} · 回执 {item.reviewId}
                {item.deferredCount > 0 && ` · 原待补项 ${item.deferredCount}`}
                {item.deferredBeats?.map((beat, i) => <p key={i}>原待补：{beat.label}（{beat.startMs}–{beat.endMs}ms） · {beat.reason}</p>)}</li>)}</ul>
              {handoffValue.directorChoices.unreadableCount > 0 && <p>有 {handoffValue.directorChoices.unreadableCount} 条未能读取。</p>}
              {handoffValue.directorChoices.nextReviewId && <p>还有其他记录，可打开本集的采纳历史继续核对。</p>}
            </>}
        </details>}
      </section>}
      {receipt?.quota && <details>
        <summary>批次本地额度</summary>
        <p>只记录当前桌面主进程内的额度分配，不是外部服务许可，不会发出调用或收费。</p>
        <ul>{receipt.quota.batch.map(row => {
          const label = seriesQuotaMetricLabel(row.metric);
          return <li key={label}>{label}：已用 {row.used}，预留 {row.reserved}，未决 {row.unknown}，
            可分配 {row.available} / {row.limit}</li>;
        })}</ul>
        {receipt.quota.episodes.map(episode => <p key={episode.episodeId}>
          {receipt.episodes.find(item => item.episodeId === episode.episodeId)?.name ?? episode.episodeId}：
          {episode.totals.map(row => seriesQuotaMetricLabel(row.metric) + ` 可分配 ${row.available} / ${row.limit}`).join('；')}
        </p>)}
        <details><summary>按操作追溯（{receipt.quota.operations.length}）</summary>
          <ul>{receipt.quota.operations.map(row => <li key={row.operationId}>
            {receipt.episodes.find(item => item.episodeId === row.episodeId)?.name ?? row.episodeId}
            {' · '}{row.operationId}{' · '}{row.executorId}{' · '}
            {{ reserved: '预留', unknown: '结果待核对', released: '未用释放', settled: '已结算' }[row.state]}
            {' · '}{(row.charged ?? row.amounts).map(amount => seriesQuotaMetricLabel(amount.metric) + ' ' + amount.units).join('、')}
          </li>)}</ul>
        </details>
      </details>}
      {receipt && <SeriesRoughCutReviewPanel key={receipt.batchId} batchId={receipt.batchId} episodes={receipt.episodes}
        busy={busy} invoke={invoke} onOpen={onOpen} onOpenScene={onOpenScene} onContinue={(episodeId, gap) => void selectEpisode(episodeId, gap)} />}
      {selectedEpisode && editing && <fieldset disabled={busy || !!running || !!receipt?.paused}>
        <legend>续作 {selectedEpisode.name}</legend>
        {editing.sourceId && <>
          <label>镜头<select value={shotId} onChange={event => {
            updateDraft({ shotId: event.target.value, dialogueId: '', recording: '' });
          }}>
            <option value="">选择本次修改的镜头</option>
            {editing.shots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          {selectedShot && <label>对白<select value={dialogueId} onChange={event => {
            updateDraft({ dialogueId: event.target.value, recording: '' });
          }}>
            <option value="">选择本次修改的一句对白</option>
            {selectedShot.dialogues.map(line => <option key={line.id} value={line.id}>{line.text}</option>)}
          </select></label>}
          {selectedDialogue?.recordingIssue && <p>{selectedDialogue.recordingIssue}</p>}
          {selectedDialogue && !selectedDialogue.hasRecording && <label>补录音频<select value={recording}
            onChange={event => updateDraft({ recording: event.target.value })}>
            <option value="">不附录音</option>
            {editing.recordings.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
          </select></label>}
        </>}
        <label>补充剧本<textarea rows={4} value={script} onChange={event => updateDraft({ script: event.target.value })} /></label>
        <button type="button" disabled={!script.trim() || !!editing.sourceId && !selectedDialogue} onClick={() => {
          const operationId = crypto.randomUUID();
          const update = editing.sourceId && selectedShot && selectedDialogue ? { sourceId: editing.sourceId,
            blocks: { '1': selectedShot.id }, dialogues: { '1': selectedDialogue.id },
            scope: { shotIds: [selectedShot.id], dialogueIds: [selectedDialogue.id], properties: ['dialogue' as const], operationId },
          } : undefined;
          const value = { batchId: receipt!.batchId, episodeId: selectedEpisode.episodeId,
            operationId, expectedProjectUpdatedAt: editing.savedAt, input: { script, update, allowPartial: false,
              ...(recording ? { audioByOrdinal: { '1': { audioAssetId: recording } } } : {}) } };
          updateDraft({ continuation: undefined });
          if (!update) { void invoke({ kind: 'continue', value }); return; }
          void invoke({ kind: 'preview-continue', value }).then(result => {
            if (result?.continuation) updateDraft({ continuation: { value, result: result.continuation, draftKey } });
          });
        }}>{editing.sourceId ? '预览这句局部回填' : '只续作这一集'}</button>
        {continuation?.draftKey === draftKey && <>
          <ul>{continuation.result.rows.filter(row => row.status !== 'noop').map((row, index) => <li key={index}>
            {row.label} {row.details?.join('；')}
          </li>)}</ul>
          {continuation.result.hasConflicts && <p>原手调内容已保留。先处理冲突，再重新预览。</p>}
          <button type="button" disabled={!continuation.result.changed || continuation.result.hasConflicts} onClick={() => {
            const value = continuation.value;
            updateDraft({ continuation: undefined });
            void invoke({ kind: 'continue', value });
          }}>保存本次回填</button>
        </>}
      </fieldset>}
      {receipt?.episodes.some(row => row.state === 'completed') && <SeriesDeliveryPanel key={'delivery-' + receipt.batchId} onOpenScene={onOpenScene}
        roots={receipt.episodes.flatMap(row => row.state === 'completed' && row.projectRoot ? [row.projectRoot] : [])} />}
      {(statusIssue || issue) && <p role="alert">{statusIssue || issue}</p>}
    </>}
  </details>;
}
