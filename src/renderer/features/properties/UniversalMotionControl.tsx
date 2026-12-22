import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  Eye,
  Layers,
  Pause,
  Play,
  Repeat,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import {
  applyUniversalMotionRetarget,
  captureUniversalMotion,
  listAllUniversalMotions,
  planUniversalMotionRetarget,
  resolveTimelineFrameTime,
  semanticSlotLabel,
  type BodyMaskPreset,
  type CharacterSemanticSlot,
  type Layer,
  type Project,
  type Shot,
  type UniversalMotionRetargetRule,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { AnimationCurveDraftDispatch } from '../timeline/AnimationCurveDraft';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button, DecorativeIcon } from '../../ui';
import { useExportForegroundPlayback } from '../../shell/exportForegroundPlayback';

interface UniversalMotionControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  embedded?: boolean;
}

interface PreviewDraftState {
  readonly snapshot: EditorProjectSnapshot;
  readonly instance: number | null;
  readonly project: Project;
  readonly startMs: number;
  readonly endMs: number;
  readonly motionId: string;
}

export function UniversalMotionControl({
  snapshot,
  shot,
  layer,
}: UniversalMotionControlProps): React.JSX.Element | null {
  const onDraft = useContext(AnimationCurveDraftDispatch);
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find((c) => c.id === characterId);

  const motions = useMemo(
    () => listAllUniversalMotions(snapshot.project.universalMotions),
    [snapshot.project.universalMotions],
  );
  const [selectedMotionId, setSelectedMotionId] = useState<string>(() => motions[0]?.id ?? '');
  const [bodyMask, setBodyMask] = useState<BodyMaskPreset>('full');
  const [rootMotionMode, setRootMotionMode] = useState<'preserve' | 'in-place'>('preserve');
  const [mirror, setMirror] = useState(false);
  const [loop, setLoop] = useState(false);
  const [allowExaggeration, setAllowExaggeration] = useState(false);
  const [stabilizeFeet, setStabilizeFeet] = useState(false);
  const [blendMode, setBlendMode] = useState<'override' | 'additive'>('override');
  const [fadeInMs, setFadeInMs] = useState<number>(80);
  const [customDurationMs, setCustomDurationMs] = useState<string>('');
  const [showMappingEditor, setShowMappingEditor] = useState(false);
  // Keyed by Character, Motion and source slot -> '' (auto) | '__skip__' | boneId
  const [mappingOverrides, setMappingOverrides] = useState<Record<string, string>>({});
  const [captureName, setCaptureName] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Non-mutating Stage live preview state (renders through AnimationCurveDraftDispatch)
  const [preview, setPreview] = useState<PreviewDraftState | null>(null);
  const [previewTimeMs, setPreviewTimeMs] = useState<number>(0);
  const [isPlayingPreview, setIsPlayingPreview] = useState(false);
  const draftActiveRef = useRef(false);
  const instance = editorProjectStore.getProjectInstanceId();

  const activeMotionId = motions.some((m) => m.id === selectedMotionId)
    ? selectedMotionId
    : (motions[0]?.id ?? '');
  const activeMotion = motions.find((m) => m.id === activeMotionId);

  const parsedDurationMs = useMemo(() => {
    const num = Number(customDurationMs);
    return Number.isFinite(num) && num >= 100 ? Math.round(num) : undefined;
  }, [customDurationMs]);

  const customMappingRules = useMemo((): UniversalMotionRetargetRule[] | undefined => {
    if (!activeMotion) return undefined;
    const prefix = `${characterId}:${activeMotion.id}:`;
    const entries = Object.entries(mappingOverrides).filter(([k, v]) => k.startsWith(prefix) && v !== '');
    if (entries.length === 0) return undefined;
    return entries.map(([key, value]) => {
      const sourceSlot = key.slice(prefix.length) as CharacterSemanticSlot;
      if (value === '__skip__') {
        return {
          sourceSlot,
          mirror,
          translationScale: 1,
          translationScaleMode: 'auto-proportion' as const,
          amplitudeScale: 1,
        };
      }
      return {
        sourceSlot,
        targetBoneId: value,
        mirror,
        translationScale: 1,
        translationScaleMode: 'auto-proportion' as const,
        amplitudeScale: 1,
      };
    });
  }, [activeMotion, characterId, mappingOverrides, mirror]);

  const previewPlan = useMemo(() => {
    if (!character || character.mode !== 'adaptive-parts' || !character.bones?.length || !activeMotionId) return null;
    try {
      return planUniversalMotionRetarget(snapshot.project, activeMotionId, character.id, {
        bodyMask,
        rootMotionMode,
        mirror,
        allowExaggeration,
        ...(customMappingRules ? { rules: customMappingRules } : {}),
      });
    } catch {
      return null;
    }
  }, [snapshot.project, character, activeMotionId, bodyMask, rootMotionMode, mirror, allowExaggeration, customMappingRules]);

  const activePreview =
    preview && preview.snapshot === snapshot && preview.instance === instance ? preview : null;
  useExportForegroundPlayback(Boolean(activePreview && isPlayingPreview));

  // Cleanup non-mutating Stage preview draft on unmount or project/layer switch
  useEffect(() => {
    return () => {
      if (draftActiveRef.current) {
        onDraft?.(null);
        draftActiveRef.current = false;
      }
    };
  }, [onDraft, snapshot, instance, shot.id, layer.id]);

  // Real playback loop on the target character via formal Stage draft evaluator (never mutates Project!)
  useEffect(() => {
    if (!activePreview || !isPlayingPreview) return;
    let rafId = 0;
    const spanMs = Math.max(80, activePreview.endMs - activePreview.startMs);
    const startedAt = performance.now();
    const baseOffset = Math.max(0, Math.min(spanMs, previewTimeMs - activePreview.startMs));

    const tick = (now: number): void => {
      const elapsed = now - startedAt;
      const offset = (baseOffset + elapsed) % spanMs;
      const nextTimeMs = Math.round(activePreview.startMs + offset);
      setPreviewTimeMs(nextTimeMs);
      draftActiveRef.current = Boolean(onDraft);
      onDraft?.({
        project: activePreview.project,
        projectInstanceId: activePreview.instance,
        revision: activePreview.snapshot.revision,
        shotId: shot.id,
        layerId: layer.id,
        timeMs: nextTimeMs,
      });
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [activePreview, isPlayingPreview, layer.id, onDraft, previewTimeMs, shot.id]);

  if (!character || character.mode !== 'adaptive-parts' || !character.bones?.length) return null;

  const bones = character.bones;
  const currentTimeMs = resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs);

  const stopPreview = (): void => {
    setIsPlayingPreview(false);
    setPreview(null);
    if (draftActiveRef.current) {
      onDraft?.(null);
      draftActiveRef.current = false;
    }
  };

  const pushPreviewFrame = (draft: PreviewDraftState, timeMs: number): void => {
    setPreviewTimeMs(timeMs);
    draftActiveRef.current = Boolean(onDraft);
    onDraft?.({
      project: draft.project,
      projectInstanceId: draft.instance,
      revision: draft.snapshot.revision,
      shotId: shot.id,
      layerId: layer.id,
      timeMs,
    });
  };

  const startLivePreview = (motionIdOverride?: string): void => {
    const targetMotionId = motionIdOverride ?? activeMotionId;
    const targetMotion = motions.find((m) => m.id === targetMotionId);
    if (!targetMotion) return;
    setError(null);
    try {
      const endMs = Math.min(
        shot.durationMs,
        currentTimeMs + (parsedDurationMs ?? targetMotion.durationMs),
      );
      const res = applyUniversalMotionRetarget(snapshot.project, targetMotion.id, {
        shotId: shot.id,
        layerId: layer.id,
        startMs: currentTimeMs,
        endMs: Math.max(currentTimeMs + 80, endMs),
        bodyMask,
        rootMotionMode,
        mirror,
        loop,
        allowExaggeration,
        stabilizeFeet,
        blendMode,
        fadeInMs,
        priority: bodyMask === 'full' ? 0 : 10,
        bakeToKeyframes: false,
        ...(customMappingRules ? { rules: customMappingRules } : {}),
      });
      const draft: PreviewDraftState = {
        snapshot,
        instance,
        project: res.project,
        startMs: currentTimeMs,
        endMs: Math.max(currentTimeMs + 80, endMs),
        motionId: targetMotion.id,
      };
      setPreview(draft);
      const midTime = Math.round((draft.startMs + draft.endMs) / 2);
      pushPreviewFrame(draft, midTime);
      setIsPlayingPreview(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '预览通用动作失败');
    }
  };

  const runApply = (bakeToKeyframes: boolean, motionIdOverride?: string): void => {
    const targetMotionId = motionIdOverride ?? activeMotionId;
    const targetMotion = motions.find((m) => m.id === targetMotionId);
    if (!targetMotion) return;
    stopPreview();
    setError(null);
    try {
      const endMs = parsedDurationMs !== undefined
        ? Math.min(shot.durationMs, currentTimeMs + parsedDurationMs)
        : undefined;
      editorProjectStore.editProjectWithResult((project) => {
        const res = applyUniversalMotionRetarget(project, targetMotion.id, {
          shotId: shot.id,
          layerId: layer.id,
          startMs: currentTimeMs,
          ...(endMs !== undefined ? { endMs } : {}),
          bodyMask,
          rootMotionMode,
          mirror,
          loop,
          allowExaggeration,
          stabilizeFeet,
          blendMode,
          fadeInMs,
          priority: bodyMask === 'full' ? 0 : 10,
          bakeToKeyframes,
          ...(customMappingRules ? { rules: customMappingRules } : {}),
        });
        return {
          project: res.project,
          label: bakeToKeyframes ? '关键帧化通用动作' : '应用通用动作',
          value: res,
        };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '应用通用动作失败');
    }
  };

  const runCapture = (): void => {
    const trimmed = captureName.trim() || `${character.name} 动作`;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const res = captureUniversalMotion(project, {
          name: trimmed,
          sourceCharacterId: character.id,
          shotId: shot.id,
          layerId: layer.id,
        });
        return { project: res.project, label: '保存通用动作', value: res };
      });
      setCaptureName('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '捕获通用动作失败');
    }
  };

  const uniqueSourceSlots = activeMotion
    ? Array.from(new Set(activeMotion.channels.map((c) => c.slot)))
    : [];

  return (
    <div className="universal-motion-panel" data-testid="universal-motion-control" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div
        role="listbox"
        aria-label="通用动作列表"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          maxHeight: 132,
          overflowY: 'auto',
          border: '1px solid var(--ui-color-separator)',
          borderRadius: 6,
          padding: 4,
        }}
      >
        {motions.map((m) => {
          const selected = m.id === activeMotionId;
          return (
            <button
              key={m.id}
              type="button"
              role="option"
              aria-selected={selected}
              onClick={() => {
                setSelectedMotionId(m.id);
                if (activePreview) stopPreview();
              }}
              onDoubleClick={() => {
                setSelectedMotionId(m.id);
                startLivePreview(m.id);
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '4px 6px',
                borderRadius: 4,
                border: 'none',
                cursor: 'pointer',
                fontSize: 12,
                textAlign: 'left',
                background: selected ? 'var(--ui-color-accent-subtle, rgba(59,130,246,0.16))' : 'transparent',
                color: 'var(--ui-color-text-primary)',
              }}
            >
              <span>{m.name}</span>
              <span style={{ fontSize: 11, color: 'var(--ui-color-text-secondary)' }}>
                {Math.round(m.durationMs)}ms
              </span>
            </button>
          );
        })}
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <select aria-label="作用部位" className="ui-select" value={bodyMask} onChange={(e) => setBodyMask(e.target.value as BodyMaskPreset)}>
          <option value="full">全身</option>
          <option value="upperBody">仅上半身</option>
          <option value="lowerBody">仅下半身</option>
          <option value="leftArm">仅左臂</option>
          <option value="rightArm">仅右臂</option>
          <option value="headOnly">仅头部</option>
        </select>

        <select aria-label="根运动" className="ui-select" value={rootMotionMode} onChange={(e) => setRootMotionMode(e.target.value as 'preserve' | 'in-place')}>
          <option value="preserve">保留根位移</option>
          <option value="in-place">原地循环</option>
        </select>

        <select aria-label="混合模式" className="ui-select" value={blendMode} onChange={(e) => setBlendMode(e.target.value as 'override' | 'additive')}>
          <option value="override">覆盖</option>
          <option value="additive">叠加</option>
        </select>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={mirror} onChange={(e) => setMirror(e.target.checked)} />
          <span>左右镜像</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} />
          <span>循环</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={stabilizeFeet} onChange={(e) => setStabilizeFeet(e.target.checked)} />
          <span>落脚稳定</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={allowExaggeration} onChange={(e) => setAllowExaggeration(e.target.checked)} />
          <span>允许夸张</span>
        </label>
      </div>

      <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
          <span style={{ color: 'var(--ui-color-text-secondary)', whiteSpace: 'nowrap' }}>时长(ms)</span>
          <input
            type="number"
            min={100}
            step={50}
            aria-label="自定义时长毫秒"
            className="ui-input"
            placeholder={activeMotion ? String(Math.round(activeMotion.durationMs)) : '默认'}
            value={customDurationMs}
            onChange={(e) => setCustomDurationMs(e.target.value)}
            style={{ width: 76 }}
          />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{ color: 'var(--ui-color-text-secondary)', whiteSpace: 'nowrap' }}>过渡(ms)</span>
          <input
            type="number"
            min={0}
            max={1000}
            step={20}
            aria-label="淡入过渡毫秒"
            className="ui-input"
            value={fadeInMs}
            onChange={(e) => setFadeInMs(Math.max(0, Number(e.target.value) || 0))}
            style={{ width: 64 }}
          />
        </label>
      </div>

      {previewPlan ? (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
          <span>
            匹配 {previewPlan.matchedSlots.length} 部位
            {previewPlan.skippedSlots.length > 0 ? ` · 跳过 ${previewPlan.skippedSlots.length}` : ''}
            {previewPlan.ambiguousSlots.length > 0 ? ` · 待选择 ${previewPlan.ambiguousSlots.length}` : ''}
          </span>
          <Button
            variant="secondary"
            type="button"
            onClick={() => setShowMappingEditor((v) => !v)}
          >
            <DecorativeIcon icon={SlidersHorizontal} size={13} />
            骨骼映射
          </Button>
        </div>
      ) : null}

      {!!previewPlan?.translationBakeSlots.length && <p role="status">
        {previewPlan.translationBakeSlots.map(semanticSlotLabel).join('、')}的位移混合了不同缓动。展开所选区间为关键帧可保留逐帧结果。
      </p>}

      {showMappingEditor && activeMotion && previewPlan ? (
        <div
          data-testid="universal-motion-mapping-editor"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            maxHeight: 148,
            overflowY: 'auto',
            borderTop: '1px solid var(--ui-color-separator)',
            paddingTop: 6,
          }}
        >
          {uniqueSourceSlots.map((slot) => {
            const key = `${characterId}:${activeMotion.id}:${slot}`;
            const plannedRule = previewPlan.rules.find((r) => r.sourceSlot === slot);
            const currentVal = mappingOverrides[key] ?? '';
            return (
              <div key={slot} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                <span style={{ minWidth: 84, color: 'var(--ui-color-text-secondary)' }}>{semanticSlotLabel(slot)}</span>
                <select
                  aria-label={`映射 ${slot}`}
                  className="ui-select"
                  value={currentVal}
                  onChange={(e) => setMappingOverrides((prev) => ({ ...prev, [key]: e.target.value }))}
                  style={{ flex: 1, minWidth: 0, fontSize: 11 }}
                >
                  <option value="">
                    自动 ({!plannedRule?.targetBoneId ? (previewPlan.ambiguousSlots.includes(slot) ? '待选择' : '未匹配') : (bones.find((b) => b.id === plannedRule.targetBoneId)?.name ?? '未匹配')})
                  </option>
                  {bones.map((bone) => (
                    <option key={bone.id} value={bone.id}>
                      {bone.name}
                    </option>
                  ))}
                  <option value="__skip__">跳过此部位</option>
                </select>
              </div>
            );
          })}
        </div>
      ) : null}

      {activePreview ? (
        <div
          data-testid="universal-motion-live-preview"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            borderTop: '1px solid var(--ui-color-separator)',
            paddingTop: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button
              variant="secondary"
              type="button"
              onClick={() => setIsPlayingPreview((p) => !p)}
            >
              <DecorativeIcon icon={isPlayingPreview ? Pause : Play} size={13} />
              {isPlayingPreview ? '暂停' : '播放'}
            </Button>
            <input
              type="range"
              aria-label="预览进度"
              min={activePreview.startMs}
              max={activePreview.endMs}
              value={Math.max(activePreview.startMs, Math.min(activePreview.endMs, previewTimeMs))}
              onChange={(e) => {
                setIsPlayingPreview(false);
                pushPreviewFrame(activePreview, Number(e.target.value));
              }}
              style={{ flex: 1 }}
            />
            <Button variant="secondary" type="button" onClick={stopPreview}>
              <DecorativeIcon icon={Square} size={12} />
            </Button>
          </div>
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <Button
          variant="secondary"
          type="button"
          onClick={() => (activePreview ? stopPreview() : startLivePreview())}
          disabled={!previewPlan || previewPlan.boneTracks.length === 0}
        >
          <DecorativeIcon icon={Eye} size={14} />
          {activePreview ? '结束预览' : '舞台预览'}
        </Button>
        <Button variant="primary" type="button" onClick={() => runApply(false)} disabled={!previewPlan || previewPlan.boneTracks.length === 0}>
          <DecorativeIcon icon={Check} size={14} />
          应用动作
        </Button>
        <Button variant="secondary" type="button" onClick={() => runApply(true)} disabled={!previewPlan || previewPlan.boneTracks.length === 0}>
          <DecorativeIcon icon={Layers} size={14} />
          展开为关键帧
        </Button>
      </div>

      <div style={{ display: 'flex', gap: 6, borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
        <input
          type="text"
          aria-label="保存当前骨骼动作为通用动作名称"
          className="ui-input"
          placeholder="保存当前动作为通用动作…"
          value={captureName}
          onChange={(e) => setCaptureName(e.target.value)}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Button variant="secondary" type="button" onClick={runCapture}>
          <DecorativeIcon icon={BookmarkPlus} size={14} />
          保存
        </Button>
      </div>

      {error ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--ui-color-error-text)', display: 'flex', gap: 4, alignItems: 'center' }}>
          <DecorativeIcon icon={Repeat} size={12} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}
