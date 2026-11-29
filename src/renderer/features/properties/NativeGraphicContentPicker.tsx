import { useCallback, useEffect, useMemo, useState } from 'react';
import { Diamond, Image as ImageIcon } from 'lucide-react';
import type { ImageAsset, NativeGraphicNodeSource, NativeGraphicNodeSourceSummary, Project } from '../../../domain';
import { describeNativeGraphicNodeSource } from '../../../domain';
import { ImageAssetPicker } from '../characters/ImageAssetPicker';
import {
  thumbnailStateFromResponse,
  type ThumbnailState,
} from '../assets/AssetCard';
import { Button, DecorativeIcon, SegmentedTabs } from '../../ui';
import {
  listNativeGraphicMediaAssets,
  listNativeGraphicNodeCandidates,
  listNativeGraphicSourceDefinitions,
} from './nativeGraphicContentSources';
import './nativeGraphicContentPicker.css';

export interface NativeGraphicContentPickerProps {
  readonly project: Project;
  readonly projectRoot: string;
  readonly mode: 'add' | 'replace';
  readonly targetDefinitionId: string;
  /** Authored frame ordinal the write will target (never a held cell). */
  readonly targetFrameOrdinal: number;
  readonly targetLayerName: string;
  /** Replace mode: label of the native leaf node being replaced. */
  readonly targetNodeLabel?: string;
  /** Parent re-resolution failure shown without closing the draft. */
  readonly error?: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: (source: NativeGraphicNodeSource) => void;
}

/**
 * Issue #1510 U7 — one page of rendered node candidates. Every candidate stays
 * reachable; the previous/next controls page through them without truncating
 * the candidate data. 120 keeps one page's DOM bounded like the media picker.
 */
const SOURCE_CANDIDATE_PAGE_SIZE = 120;

function usePickerThumbnails(
  projectRoot: string,
  assets: readonly ImageAsset[],
): {
  readonly thumbnails: Readonly<Record<string, ThumbnailState>>;
  readonly onThumbnailError: (assetId: string) => void;
} {
  const [thumbnails, setThumbnails] = useState<Record<string, ThumbnailState>>({});
  const assetIdsKey = assets.map((asset) => `${asset.id}:${asset.sha256 ?? ''}`).join('|');
  useEffect(() => {
    let active = true;
    setThumbnails({});
    const assetsApi =
      typeof window === 'undefined' ? undefined : window.pandaStage?.assets;
    if (!assetsApi) return () => { active = false; };
    void Promise.all(
      assets.map(async (asset): Promise<readonly [string, ThumbnailState] | null> => {
        if (asset.kind !== 'image' || !asset.sha256) return null;
        try {
          const response = await assetsApi.readThumbnail({
            projectRoot,
            assetId: asset.id,
            sha256: asset.sha256,
          });
          return [asset.id, thumbnailStateFromResponse(response)] as const;
        } catch {
          return [asset.id, { status: 'missing', reason: 'error' }] as const;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      const next: Record<string, ThumbnailState> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setThumbnails(next);
    });
    return () => { active = false; };
    // The key captures the identity/bytes of the candidate media set.
  }, [assetIdsKey, projectRoot]);
  const onThumbnailError = useCallback((assetId: string): void => {
    setThumbnails((current) => ({
      ...current,
      [assetId]: { status: 'missing', reason: 'error' },
    }));
  }, []);
  return { thumbnails, onThumbnailError };
}

interface SourceDescription {
  readonly summary: NativeGraphicNodeSourceSummary | null;
  readonly reason: string | null;
}

function describeSource(
  project: Project,
  source: NativeGraphicNodeSource | null,
): SourceDescription {
  if (!source) return { summary: null, reason: null };
  try {
    return { summary: describeNativeGraphicNodeSource(project, source), reason: null };
  } catch (error) {
    return {
      summary: null,
      reason: error instanceof Error ? error.message : '所选内容不可用，请重新选择。',
    };
  }
}

/**
 * Issue #1488 — pick a real editable vector node / already-bound media for the
 * authored frame's selected content layer, or for replacing a native leaf.
 * Selection is a session draft only: the parent re-resolves the target against
 * the live Project on confirm, and cancel never writes.
 */
export function NativeGraphicContentPicker({
  project,
  projectRoot,
  mode,
  targetDefinitionId,
  targetFrameOrdinal,
  targetLayerName,
  targetNodeLabel,
  error,
  onCancel,
  onConfirm,
}: NativeGraphicContentPickerProps): React.JSX.Element {
  const definitions = useMemo(
    () => listNativeGraphicSourceDefinitions(project),
    [project],
  );
  const [sourceKind, setSourceKind] = useState<'nodes' | 'media'>('nodes');
  const [definitionId, setDefinitionId] = useState(targetDefinitionId);
  const [frameOrdinal, setFrameOrdinal] = useState(targetFrameOrdinal);
  const [candidateKey, setCandidateKey] = useState<string | null>(null);
  const [candidatePage, setCandidatePage] = useState(1);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  const selectedDefinition = definitions.find((entry) => entry.id === definitionId) ?? null;
  const frameOrdinals = selectedDefinition?.authoredFrameOrdinals ?? [];
  const effectiveFrameOrdinal = frameOrdinals.includes(frameOrdinal)
    ? frameOrdinal
    : (frameOrdinals[0] ?? targetFrameOrdinal);
  const candidates = useMemo(
    () =>
      listNativeGraphicNodeCandidates(project, definitionId, effectiveFrameOrdinal),
    [definitionId, effectiveFrameOrdinal, project],
  );
  const candidatePageCount = Math.max(
    1,
    Math.ceil(candidates.length / SOURCE_CANDIDATE_PAGE_SIZE),
  );
  // A Project/source change may shrink the candidate set while the picker is
  // open; clamping keeps the rendered page and its selection consistent.
  const effectiveCandidatePage = Math.min(
    Math.max(1, candidatePage),
    candidatePageCount,
  );
  const visibleCandidates = candidates.slice(
    (effectiveCandidatePage - 1) * SOURCE_CANDIDATE_PAGE_SIZE,
    effectiveCandidatePage * SOURCE_CANDIDATE_PAGE_SIZE,
  );
  const selectedCandidate =
    candidates.find((candidate) => candidate.key === candidateKey) ?? null;
  const mediaAssets = useMemo(() => listNativeGraphicMediaAssets(project), [project]);
  const { thumbnails, onThumbnailError } = usePickerThumbnails(projectRoot, mediaAssets);

  const draftSource = useMemo<NativeGraphicNodeSource | null>(() => {
    if (sourceKind === 'nodes') return selectedCandidate?.source ?? null;
    return selectedAssetId ? { kind: 'media-asset', assetId: selectedAssetId } : null;
  }, [selectedAssetId, selectedCandidate, sourceKind]);
  const description = useMemo(
    () => describeSource(project, draftSource),
    [draftSource, project],
  );
  const draftLabel =
    sourceKind === 'nodes'
      ? selectedCandidate?.label ?? null
      : mediaAssets.find((asset) => asset.id === selectedAssetId)?.name ?? null;
  const blockedReason =
    description.reason ??
    (mode === 'replace' && description.summary && description.summary.leafCount !== 1
      ? '替换仅支持单个形状或媒体，请选择单个节点内容。'
      : null);
  const canConfirm = Boolean(draftSource) && !blockedReason;

  const hint = (() => {
    if (!draftSource) {
      return mode === 'add'
        ? `将添加到「${targetLayerName}」；选择真实矢量节点或素材库图片。`
        : `将替换「${targetNodeLabel ?? '所选节点'}」；选择真实矢量节点或素材库图片。`;
    }
    if (description.summary) {
      const kindLabel = description.summary.kinds.includes('vector')
        ? description.summary.kinds.includes('bitmap')
          ? '矢量与媒体'
          : '矢量'
        : '媒体';
      return `将${mode === 'add' ? '添加' : '替换'}：${draftLabel ?? '内容'}（${description.summary.leafCount} 个${kindLabel}节点）。`;
    }
    return '正在解析所选内容…';
  })();

  return (
    <section
      aria-label={mode === 'add' ? '添加原生内容' : '替换原生内容'}
      className="native-content-picker"
      data-native-content-picker={mode}
      data-testid="native-content-picker"
    >
      <div className="native-content-picker-head">
        <strong>{mode === 'add' ? '添加内容' : '替换内容'}</strong>
        <span className="native-content-picker-target" data-testid="native-content-picker-target">
          作者帧 {targetFrameOrdinal + 1} · {targetLayerName}
          {mode === 'replace' && targetNodeLabel ? ` · ${targetNodeLabel}` : ''}
        </span>
        <Button
          data-testid="native-content-picker-cancel"
          onClick={onCancel}
          variant="secondary"
        >
          取消
        </Button>
      </div>
      <SegmentedTabs
        aria-label="内容来源"
        onChange={(value) => setSourceKind(value === 'media' ? 'media' : 'nodes')}
        options={[
          { value: 'nodes', label: '元件节点' },
          { value: 'media', label: '图片素材' },
        ]}
        value={sourceKind}
      />
      {sourceKind === 'nodes' ? (
        <div className="native-content-picker-body">
          <div
            aria-label="来源元件"
            className="native-content-picker-chip-row"
            role="group"
          >
            {definitions.map((definition) => (
              <button
                aria-pressed={definition.id === definitionId}
                className={`native-content-picker-chip${definition.id === definitionId ? ' is-selected' : ''}`}
                data-testid={`native-source-definition-${definition.id}`}
                key={definition.id}
                onClick={() => {
                  setDefinitionId(definition.id);
                  setCandidateKey(null);
                  setCandidatePage(1);
                }}
                type="button"
              >
                {definition.name}
                {definition.isNative ? <small>原生</small> : null}
              </button>
            ))}
          </div>
          {frameOrdinals.length > 1 ? (
            <div
              aria-label="来源帧"
              className="native-content-picker-chip-row"
              role="group"
            >
              {frameOrdinals.map((ordinal) => (
                <button
                  aria-pressed={ordinal === effectiveFrameOrdinal}
                  className={`native-content-picker-chip${ordinal === effectiveFrameOrdinal ? ' is-selected' : ''}`}
                  data-testid={`native-source-frame-${ordinal}`}
                  key={ordinal}
                  onClick={() => {
                    setFrameOrdinal(ordinal);
                    setCandidateKey(null);
                    setCandidatePage(1);
                  }}
                  type="button"
                >
                  帧 {ordinal + 1}
                </button>
              ))}
            </div>
          ) : null}
          <div
            aria-label="可选内容节点"
            className="native-content-picker-candidates"
            data-testid="native-source-node-list"
            role="listbox"
          >
            {candidates.length === 0 ? (
              <p className="native-content-picker-empty">
                该帧没有真实可用的矢量形状或已绑定媒体。
              </p>
            ) : (
              visibleCandidates.map((candidate) => {
                const selected = candidate.key === candidateKey;
                return (
                  <button
                    aria-selected={selected}
                    className={`native-content-picker-candidate${selected ? ' is-selected' : ''}`}
                    data-source-kind={candidate.kind}
                    data-testid="native-source-node"
                    key={candidate.key}
                    onClick={() => setCandidateKey(candidate.key)}
                    role="option"
                    title={`${candidate.definitionName} · 帧 ${candidate.frameOrdinal + 1} · ${candidate.label}`}
                    type="button"
                  >
                    <DecorativeIcon
                      icon={candidate.kind === 'media' ? ImageIcon : Diamond}
                      size={14}
                    />
                    <span className="native-content-picker-candidate-label">{candidate.label}</span>
                    <small>
                      {candidate.kind === 'media'
                        ? candidate.assetName ?? '已绑定媒体'
                        : '矢量'}
                    </small>
                  </button>
                );
              })
            )}
          </div>
          {candidatePageCount > 1 ? (
            <div
              aria-label="来源节点分页"
              className="native-content-picker-pagination"
            >
              <button
                data-testid="native-source-node-previous"
                disabled={effectiveCandidatePage === 1}
                onClick={() => setCandidatePage(effectiveCandidatePage - 1)}
                type="button"
              >
                上一页
              </button>
              <span data-testid="native-source-node-page">
                {effectiveCandidatePage} / {candidatePageCount}
              </span>
              <button
                data-testid="native-source-node-next"
                disabled={effectiveCandidatePage === candidatePageCount}
                onClick={() => setCandidatePage(effectiveCandidatePage + 1)}
                type="button"
              >
                下一页
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="native-content-picker-body">
          <ImageAssetPicker
            assets={mediaAssets}
            emptyState={{ label: '未选择图片', description: '从素材库选择已有图片' }}
            label="图片素材"
            onChange={(assetId) => setSelectedAssetId(assetId)}
            onThumbnailError={onThumbnailError}
            searchAndPaginate
            selectedAssetId={selectedAssetId}
            testId="native-media-asset-picker"
            thumbnails={thumbnails}
          />
          <p className="native-content-picker-empty">
            使用素材库中已有的图片，不会生成新的 FLA 或空媒体。
          </p>
        </div>
      )}
      <p className="native-content-picker-hint" data-testid="native-content-picker-hint" role="status">
        {hint}
      </p>
      {blockedReason ? (
        <p className="native-content-picker-error" role="alert">
          {blockedReason}
        </p>
      ) : null}
      {error ? (
        <p className="native-content-picker-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="native-content-picker-actions">
        <span className="native-content-picker-draft" title={draftLabel ?? undefined}>
          {draftLabel ?? '尚未选择内容'}
        </span>
        <Button
          data-testid="native-content-picker-confirm"
          disabled={!canConfirm}
          onClick={() => {
            if (draftSource) onConfirm(draftSource);
          }}
        >
          {mode === 'add' ? '添加' : '替换'}
        </Button>
      </div>
    </section>
  );
}
