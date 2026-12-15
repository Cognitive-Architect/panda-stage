import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Grid3x3,
  Paintbrush,
  RefreshCw,
  RotateCcw,
  Scissors,
  Wand2,
  X,
} from 'lucide-react';
import {
  applyAutoRigPlan,
  CHARACTER_SEMANTIC_SLOTS,
  CharacterBitmapSkinService,
  convertSingleImageCharacterToAdaptiveParts,
  mergePlannedBonesWithExistingSkeleton,
  planPartAutoRig,
  ProjectSchema,
  semanticSlotLabel,
  type AdaptivePartsCharacter,
  type AutoRigApplyMode,
  type AutoRigPlannedBone,
  type AutoRigTemplateId,
  type CharacterSemanticSlot,
  type Layer,
  type Shot,
} from '../../../domain';
import type { AutoRigDraftSummary } from '../../../shared/ipc/invoke/autorig';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon } from '../../ui';

interface CharacterAutoRigControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  embedded?: boolean;
}

const bitmapSkinService = new CharacterBitmapSkinService();

const PHASE_LABELS: Record<string, string> = {
  queued: '排队中…',
  decoding: '读取图片…',
  recognizing: '识别骨骼…',
  splitting: '拆分部件…',
  done: '已完成',
};

export function CharacterAutoRigControl({
  snapshot,
  shot,
  layer,
}: CharacterAutoRigControlProps): React.JSX.Element | null {
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find((c) => c.id === characterId);

  const [template, setTemplate] = useState<AutoRigTemplateId>('standard-humanoid');
  const [applyMode, setApplyMode] = useState<AutoRigApplyMode>('supplement');
  const [selectedSourceAssetId, setSelectedSourceAssetId] = useState<string>('');
  const [personIndex, setPersonIndex] = useState(0);
  const [attachSkin, setAttachSkin] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<AutoRigDraftSummary | null>(null);
  const [selectedBoneKey, setSelectedBoneKey] = useState<string>('');
  const [selectedReplacePartId, setSelectedReplacePartId] = useState<string>('');
  const [brushMode, setBrushMode] = useState<'add' | 'subtract' | 'smooth'>('smooth');
  const [error, setError] = useState<string | null>(null);
  const draftOpIdRef = useRef<string>(crypto.randomUUID());
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const imageAssets = useMemo(
    () => snapshot.project.assets.filter((a): a is Extract<typeof a, { kind: 'image' }> => a.kind === 'image'),
    [snapshot.project.assets],
  );

  const partPlan = useMemo(() => {
    if (!character || character.mode !== 'adaptive-parts' || character.parts.length < 2) return null;
    try {
      return planPartAutoRig(snapshot.project, character.id, { template, mode: applyMode });
    } catch {
      return null;
    }
  }, [snapshot.project, character, template, applyMode]);

  // Stop background polling on unmount or project switch (R001/R013)
  useEffect(() => {
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (draft && draft.projectId !== snapshot.project.id) {
      setDraft(null);
      setSelectedBoneKey('');
    }
  }, [draft, snapshot.project.id]);

  if (!character || character.mode === 'composite') return null;

  const isMultiPart = character.mode === 'adaptive-parts' && character.parts.length >= 2;
  const defaultSourceAssetId = character.mode === 'single-image'
    ? character.baseAssetId
    : character.parts[0]?.visualSource?.kind === 'image'
      ? character.parts[0].visualSource.assetId
      : character.parts[0]?.assetId ?? imageAssets[0]?.id;
  const effectiveSourceAssetId =
    (selectedSourceAssetId && imageAssets.some((a) => a.id === selectedSourceAssetId)
      ? selectedSourceAssetId
      : defaultSourceAssetId) ?? '';

  const boneCount = character.mode === 'adaptive-parts' ? (character.bones?.length ?? 0) : 0;
  const skinCount = character.mode === 'adaptive-parts' ? (character.bitmapSkins?.length ?? 0) : 0;
  const hasBindPose = character.mode === 'adaptive-parts' && Boolean(character.bindPose && Object.keys(character.bindPose).length > 0);
  const projectRoot = snapshot.projectRoot;
  const isDraftRunning = draft?.status === 'queued' || draft?.status === 'running';

  const stopPolling = (): void => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const pollDraftUntilSettled = (draftId: string, startProjectId: string, startInstanceId: number | null): void => {
    stopPolling();
    pollTimerRef.current = setInterval(() => {
      void (async () => {
        const live = editorProjectStore.getSnapshot();
        if (!live || live.project.id !== startProjectId || editorProjectStore.getProjectInstanceId() !== startInstanceId) {
          stopPolling();
          setBusy(false);
          return;
        }
        try {
          const latest = await window.pandaStage.autorig.inspectDraft({ draftId });
          if (!latest) {
            stopPolling();
            setBusy(false);
            return;
          }
          setDraft(latest);
          if (latest.selectedPersonIndex !== undefined) setPersonIndex(latest.selectedPersonIndex);
          if (latest.status !== 'queued' && latest.status !== 'running') {
            stopPolling();
            setBusy(false);
            if (latest.status === 'failed') {
              setError(latest.error ?? '识别失败，可点击重试。');
            } else if (latest.bones.length > 0) {
              setSelectedBoneKey((prev) => prev || latest.bones[0]!.key);
            }
          }
        } catch (err) {
          stopPolling();
          setBusy(false);
          setError(err instanceof Error ? err.message : '读取识别状态失败');
        }
      })();
    }, 180);
  };

  const runApplyPartAutoRig = (): void => {
    if (!partPlan) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const applied = applyAutoRigPlan(project, character.id, partPlan.bones);
        return { project: applied.project, label: '应用拆件自动绑定', value: applied };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动绑定失败');
    }
  };

  const runRecognizeImage = async (includeSplitPreview: boolean): Promise<void> => {
    if (!effectiveSourceAssetId || !projectRoot) return;
    const startProjectId = snapshot.project.id;
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    setBusy(true);
    setError(null);
    draftOpIdRef.current = crypto.randomUUID();
    try {
      const started = await window.pandaStage.autorig.startImageJob({
        projectRoot,
        project: snapshot.project,
        sourceAssetId: effectiveSourceAssetId,
        characterId: character.id,
        expectedRevision: snapshot.revision,
        personIndex,
        template,
        includeSplitPreview,
        enableInpainting: true,
      });
      setDraft(started);
      if (started.status === 'queued' || started.status === 'running') {
        pollDraftUntilSettled(started.draftId, startProjectId, startInstanceId);
      } else {
        setBusy(false);
      }
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : '启动骨骼识别失败');
    }
  };

  const runCancelJob = async (): Promise<void> => {
    if (!draft) return;
    stopPolling();
    try {
      await window.pandaStage.autorig.cancelJob({ jobId: draft.draftId });
      const latest = await window.pandaStage.autorig.inspectDraft({ draftId: draft.draftId });
      if (latest) setDraft(latest);
    } catch (e) {
      setError(e instanceof Error ? e.message : '取消任务失败');
    } finally {
      setBusy(false);
    }
  };

  const runRetryJob = async (): Promise<void> => {
    if (!draft) return;
    const live = editorProjectStore.getSnapshot();
    if (!live) return;
    const startProjectId = live.project.id;
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    setBusy(true);
    setError(null);
    try {
      const restarted = await window.pandaStage.autorig.retryJob({
        draftId: draft.draftId,
        project: live.project,
      });
      setDraft(restarted);
      if (restarted.status === 'queued' || restarted.status === 'running') {
        pollDraftUntilSettled(restarted.draftId, startProjectId, startInstanceId);
      } else {
        setBusy(false);
      }
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : '重试任务失败');
    }
  };

  const runSwitchPerson = async (nextPersonIndex: number): Promise<void> => {
    setPersonIndex(nextPersonIndex);
    if (!draft) return;
    setBusy(true);
    setError(null);
    draftOpIdRef.current = crypto.randomUUID();
    try {
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        personIndex: nextPersonIndex,
        recomputeSplit: Boolean(draft.splitParts),
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '切换目标人物失败');
    } finally {
      setBusy(false);
    }
  };

  const runEditDraftBone = async (
    boneKey: string,
    patch: { dx?: number; dy?: number; semanticSlot?: CharacterSemanticSlot; skip?: boolean },
  ): Promise<void> => {
    if (!draft) return;
    const target = draft.bones.find((b) => b.key === boneKey);
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        jointEdits: [{
          key: target.key,
          ...(patch.dx !== undefined || patch.dy !== undefined
            ? {
                worldHead: { x: target.worldHead.x + (patch.dx ?? 0), y: target.worldHead.y + (patch.dy ?? 0) },
                worldTail: { x: target.worldTail.x + (patch.dx ?? 0), y: target.worldTail.y + (patch.dy ?? 0) },
              }
            : {}),
          ...(patch.semanticSlot !== undefined ? { semanticSlot: patch.semanticSlot } : {}),
          ...(patch.skip !== undefined ? { skip: patch.skip } : {}),
        }],
        recomputeSplit: Boolean(draft.splitParts),
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '修正候选骨骼失败');
    } finally {
      setBusy(false);
    }
  };

  const runSinglePartDraftAction = async (slot: CharacterSemanticSlot, restore: boolean): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        ...(restore ? { restorePartSlot: slot } : { regeneratePartSlot: slot }),
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '单部件操作失败');
    } finally {
      setBusy(false);
    }
  };

  // R001 + R002 + R005: Verify live project/instance after await & apply onto live latestProject!
  const runApplyImageRig = async (): Promise<void> => {
    if (!draft) return;
    const startSnapshot = editorProjectStore.getSnapshot();
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!startSnapshot || startInstanceId === null) return;
    const startProjectId = startSnapshot.project.id;
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.applyImage({
        draftId: draft.draftId,
        project: startSnapshot.project,
        attachBitmapSkin: attachSkin,
        bitmapSkinMode: 'flexible',
        mode: applyMode,
        operationId: draftOpIdRef.current,
      });
      const live = editorProjectStore.getSnapshot();
      if (!live || live.project.id !== startProjectId || editorProjectStore.getProjectInstanceId() !== startInstanceId) {
        setError('工程在识别应用期间已切换或关闭，未覆盖当前工程。');
        return;
      }
      if (!res.alreadyCommitted) {
        editorProjectStore.editProjectWithResult((latestProject) => {
          let nextProj = latestProject;
          const existingChar = nextProj.characters.find((c) => c.id === res.characterId);
          if (!existingChar) {
            const createdChar = res.project.characters.find((c) => c.id === res.characterId);
            const createdVoice = createdChar
              ? res.project.voiceProfiles.find((vp) => vp.id === createdChar.defaultVoiceProfileId)
              : undefined;
            if (!createdChar) throw new Error('未能定位新创建的角色。');
            nextProj = ProjectSchema.parse({
              ...nextProj,
              updatedAt: new Date().toISOString(),
              voiceProfiles: createdVoice && !nextProj.voiceProfiles.some((vp) => vp.id === createdVoice.id)
                ? [...nextProj.voiceProfiles, createdVoice]
                : nextProj.voiceProfiles,
              characters: [...nextProj.characters, createdChar],
            });
          } else {
            const converted = convertSingleImageCharacterToAdaptiveParts(nextProj, res.characterId);
            nextProj = converted.project;
            const targetChar = nextProj.characters.find((c) => c.id === res.characterId) as AdaptivePartsCharacter;
            const merged = mergePlannedBonesWithExistingSkeleton(
              targetChar,
              res.plannedBones as unknown as AutoRigPlannedBone[],
              res.mode,
            );
            nextProj = applyAutoRigPlan(nextProj, res.characterId, merged.bones).project;
            if (res.generatedSkin) {
              nextProj = bitmapSkinService.attachSkin(nextProj, res.characterId, res.generatedSkin);
            }
          }
          return {
            project: nextProj,
            label: '应用图片自动骨骼绑定',
            value: res,
          };
        });
      }
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '应用骨骼失败');
    } finally {
      setBusy(false);
    }
  };

  // R001 + R002 + R003: Atomic lease-guarded disk + store commit with Undo/Redo!
  const runApplySplit = async (extractOnly: boolean): Promise<void> => {
    if (!draft || !projectRoot) return;
    const live = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!live || openInstanceId === null) return;
    setBusy(true);
    setError(null);
    const lease = editorProjectStore.acquireProjectOperationLease({
      projectRoot,
      projectId: live.project.id,
      revision: live.revision,
      openInstanceId,
    });
    try {
      const res = await window.pandaStage.autorig.materializeSplit({
        draftId: draft.draftId,
        projectRoot,
        project: live.project,
        baseRevision: lease.revision,
        openInstanceId: lease.openInstanceId,
        operationId: draftOpIdRef.current,
        characterName: `${character.name}·拆件`,
        extractOnly,
        bindSkeleton: !extractOnly,
      });
      if (!res.alreadyCommitted) {
        editorProjectStore.acceptSavedProjectCommand(
          lease,
          res.project,
          res.savedRevision,
          extractOnly ? '提取独立部件' : '应用自动拆件绑定',
        );
      }
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动拆件失败');
    } finally {
      editorProjectStore.releaseProjectOperationLease(lease);
      setBusy(false);
    }
  };

  // R014: Single-part in-place formal replacement preserving partId/boneId/actions!
  const runReplaceSinglePart = async (slot: CharacterSemanticSlot, restoreOriginal: boolean): Promise<void> => {
    if (!draft || !projectRoot || character.mode !== 'adaptive-parts') return;
    const partId = selectedReplacePartId || character.parts[0]?.partId;
    if (!partId) return;
    const live = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!live || openInstanceId === null) return;
    setBusy(true);
    setError(null);
    const lease = editorProjectStore.acquireProjectOperationLease({
      projectRoot,
      projectId: live.project.id,
      revision: live.revision,
      openInstanceId,
    });
    try {
      const res = await window.pandaStage.autorig.replaceSplitPart({
        draftId: draft.draftId,
        projectRoot,
        project: live.project,
        baseRevision: lease.revision,
        openInstanceId: lease.openInstanceId,
        characterId: character.id,
        partId,
        slot,
        operationId: crypto.randomUUID(),
        restoreOriginal,
      });
      if (!res.alreadyCommitted) {
        editorProjectStore.acceptSavedProjectCommand(lease, res.project, res.savedRevision, '单部件重生成与换源');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '单部件替换失败');
    } finally {
      editorProjectStore.releaseProjectOperationLease(lease);
      setBusy(false);
    }
  };

  // R001: Generate skin off-store, verify live project/instance, then attach onto LIVE latestProject!
  const runGenerateBitmapSkin = async (): Promise<void> => {
    if (!projectRoot || character.mode !== 'adaptive-parts') return;
    const startSnapshot = editorProjectStore.getSnapshot();
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!startSnapshot || startInstanceId === null) return;
    const startProjectId = startSnapshot.project.id;
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.generateBitmapSkin({
        projectRoot,
        project: startSnapshot.project,
        characterId: character.id,
        mode: 'flexible',
      });
      const live = editorProjectStore.getSnapshot();
      if (!live || live.project.id !== startProjectId || editorProjectStore.getProjectInstanceId() !== startInstanceId) {
        setError('工程在生成蒙皮期间已切换或关闭，未覆盖当前工程。');
        return;
      }
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.attachSkin(latestProject, character.id, res.skin),
        label: '生成位图蒙皮网格',
        value: res,
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成网格失败');
    } finally {
      setBusy(false);
    }
  };

  const runQuickWeightBrush = (): void => {
    if (character.mode !== 'adaptive-parts' || !character.bitmapSkins?.length || !character.bones?.length) return;
    const skin = character.bitmapSkins[0]!;
    const bone = character.bones[0]!;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.editSkin(latestProject, character.id, skin.partId, {
          kind: 'paint-weights',
          boneId: bone.id,
          mode: brushMode,
          center: { x: bone.restLocal.x, y: bone.restLocal.y },
          radius: 48,
          strength: 0.35,
        }),
        label: '调整蒙皮权重',
        value: { skinId: skin.id },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '调整权重失败');
    }
  };

  const runRestoreBindPose = (): void => {
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => ({
        project: bitmapSkinService.restoreBindPose(project, character.id, {
          shotId: shot.id,
          layerId: layer.id,
        }),
        label: '恢复绑定姿势',
        value: { characterId: character.id },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '恢复绑定姿势失败');
    }
  };

  const activeBone = draft?.bones.find((b) => b.key === selectedBoneKey) ?? draft?.bones[0];

  return (
    <div className="autorig-panel" data-testid="character-autorig-control" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <select
          aria-label="骨架模板"
          className="ui-select"
          value={template}
          onChange={(e) => setTemplate(e.target.value as AutoRigTemplateId)}
          disabled={busy}
        >
          <option value="standard-humanoid">标准人形</option>
          <option value="chibi">Q版比例</option>
          <option value="custom">自定义</option>
        </select>

        {boneCount > 0 ? (
          <select
            aria-label="绑定策略"
            className="ui-select"
            value={applyMode}
            onChange={(e) => setApplyMode(e.target.value as AutoRigApplyMode)}
            disabled={busy}
          >
            <option value="supplement">补齐现有骨架</option>
            <option value="rebind">重新绑定骨架</option>
          </select>
        ) : null}

        {imageAssets.length > 1 ? (
          <select
            aria-label="识别源图"
            className="ui-select"
            value={effectiveSourceAssetId}
            onChange={(e) => {
              setSelectedSourceAssetId(e.target.value);
              setDraft(null);
            }}
            disabled={busy}
          >
            {imageAssets.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        ) : null}
      </div>

      {isMultiPart && partPlan ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
            已规划 {partPlan.bones.length} 根骨骼
            {partPlan.preservedBoneIds.length > 0 ? `（保留 ${partPlan.preservedBoneIds.length} 根）` : ''}
            {partPlan.detectedChibi ? ' · Q版' : ''}
          </div>
          {partPlan.ambiguities.length > 0 ? (
            <div style={{ fontSize: 11, color: 'var(--ui-color-error-text)', display: 'flex', gap: 4, alignItems: 'center' }}>
              <DecorativeIcon icon={AlertTriangle} size={12} />
              <span>{partPlan.ambiguities.length} 处语义冲突，可在骨骼列表微调</span>
            </div>
          ) : null}
          <Button variant="primary" type="button" onClick={runApplyPartAutoRig} disabled={busy}>
            <DecorativeIcon icon={Wand2} size={14} />
            应用拆件自动绑定
          </Button>
        </div>
      ) : null}

      {effectiveSourceAssetId ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Button variant={isMultiPart ? 'secondary' : 'primary'} type="button" onClick={() => void runRecognizeImage(false)} disabled={busy || !projectRoot}>
              <DecorativeIcon icon={Wand2} size={14} />
              识别骨骼
            </Button>
            <Button variant="secondary" type="button" onClick={() => void runRecognizeImage(true)} disabled={busy || !projectRoot}>
              <DecorativeIcon icon={Scissors} size={14} />
              自动拆件
            </Button>
            {isDraftRunning ? (
              <Button variant="secondary" type="button" onClick={() => void runCancelJob()}>
                <DecorativeIcon icon={X} size={14} />
                取消
              </Button>
            ) : null}
            {draft && (draft.status === 'failed' || draft.status === 'cancelled') ? (
              <Button variant="secondary" type="button" onClick={() => void runRetryJob()} disabled={busy}>
                <DecorativeIcon icon={RefreshCw} size={14} />
                重试
              </Button>
            ) : null}
          </div>

          {draft ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
              <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
                {isDraftRunning
                  ? (PHASE_LABELS[draft.progressPhase ?? 'running'] ?? '处理中…')
                  : `${draft.bones.length} 根骨骼 · ${draft.detectedChibi ? 'Q版' : '标准'}${draft.backend === 'onnx+silhouette' ? ' · CPU模型' : ''}${draft.splitParts ? ` · ${draft.splitParts.length} 部件` : ''}`}
              </div>

              {draft.status === 'completed' && draft.detectedPersons && draft.detectedPersons.length > 1 ? (
                <select
                  aria-label="选择人物"
                  className="ui-select"
                  value={personIndex}
                  onChange={(e) => void runSwitchPerson(Number(e.target.value))}
                  disabled={busy}
                >
                  {draft.detectedPersons.map((p) => (
                    <option key={p.personIndex} value={p.personIndex}>
                      人物 {p.personIndex + 1} ({Math.round(p.bounds.width)}×{Math.round(p.bounds.height)})
                    </option>
                  ))}
                </select>
              ) : null}

              {draft.status === 'completed' && activeBone ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      aria-label="微调候选骨骼"
                      className="ui-select"
                      value={activeBone.key}
                      onChange={(e) => setSelectedBoneKey(e.target.value)}
                      disabled={busy}
                    >
                      {draft.bones.map((b) => (
                        <option key={b.key} value={b.key}>
                          {b.skipped ? '[已跳过] ' : ''}{b.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="语义槽位"
                      className="ui-select"
                      value={activeBone.semanticSlot ?? ''}
                      onChange={(e) => {
                        if (e.target.value) {
                          void runEditDraftBone(activeBone.key, { semanticSlot: e.target.value as CharacterSemanticSlot });
                        }
                      }}
                      disabled={busy}
                    >
                      {CHARACTER_SEMANTIC_SLOTS.map((slot) => (
                        <option key={slot} value={slot}>{semanticSlotLabel(slot)}</option>
                      ))}
                    </select>
                  </div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { dx: -4 })} disabled={busy}>←</Button>
                    <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { dx: 4 })} disabled={busy}>→</Button>
                    <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { dy: -4 })} disabled={busy}>↑</Button>
                    <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { dy: 4 })} disabled={busy}>↓</Button>
                    <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { skip: !activeBone.skipped })} disabled={busy}>
                      {activeBone.skipped ? '恢复骨骼' : '跳过骨骼'}
                    </Button>
                  </div>
                </div>
              ) : null}

              {draft.status === 'completed' && !draft.splitParts ? (
                <>
                  <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={attachSkin}
                      onChange={(e) => setAttachSkin(e.target.checked)}
                    />
                    <span>同步生成柔性蒙皮网格</span>
                  </label>
                  <Button variant="primary" type="button" onClick={() => void runApplyImageRig()} disabled={busy}>
                    <DecorativeIcon icon={Check} size={14} />
                    确认应用骨架
                  </Button>
                </>
              ) : null}

              {draft.status === 'completed' && draft.splitParts ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <Button variant="primary" type="button" onClick={() => void runApplySplit(false)} disabled={busy}>
                      <DecorativeIcon icon={Check} size={14} />
                      生成拆件角色
                    </Button>
                    <Button variant="secondary" type="button" onClick={() => void runApplySplit(true)} disabled={busy}>
                      仅提取部件
                    </Button>
                  </div>
                  {activeBone?.semanticSlot ? (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                      <Button variant="secondary" type="button" onClick={() => void runSinglePartDraftAction(activeBone.semanticSlot!, false)} disabled={busy}>
                        <DecorativeIcon icon={RefreshCw} size={12} />
                        重生成该部件
                      </Button>
                      <Button variant="secondary" type="button" onClick={() => void runSinglePartDraftAction(activeBone.semanticSlot!, true)} disabled={busy}>
                        恢复原件
                      </Button>
                      {character.mode === 'adaptive-parts' && character.parts.length > 0 ? (
                        <>
                          <select
                            aria-label="替换目标部件"
                            className="ui-select"
                            value={selectedReplacePartId || character.parts[0]!.partId}
                            onChange={(e) => setSelectedReplacePartId(e.target.value)}
                            disabled={busy}
                          >
                            {character.parts.map((p) => (
                              <option key={p.partId} value={p.partId}>{p.displayName}</option>
                            ))}
                          </select>
                          <Button variant="secondary" type="button" onClick={() => void runReplaceSinglePart(activeBone.semanticSlot!, false)} disabled={busy}>
                            原地换源
                          </Button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {character.mode === 'adaptive-parts' && boneCount > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6, alignItems: 'center' }}>
          <Button variant="secondary" type="button" onClick={() => void runGenerateBitmapSkin()} disabled={busy || !projectRoot}>
            <DecorativeIcon icon={Grid3x3} size={14} />
            {skinCount > 0 ? '重建蒙皮网格' : '生成蒙皮网格'}
          </Button>
          {skinCount > 0 ? (
            <>
              <select
                aria-label="权重笔刷模式"
                className="ui-select"
                value={brushMode}
                onChange={(e) => setBrushMode(e.target.value as 'add' | 'subtract' | 'smooth')}
                disabled={busy}
              >
                <option value="smooth">平滑权重</option>
                <option value="add">增加权重</option>
                <option value="subtract">减少权重</option>
              </select>
              <Button variant="secondary" type="button" onClick={runQuickWeightBrush} disabled={busy}>
                <DecorativeIcon icon={Paintbrush} size={14} />
                微调权重
              </Button>
            </>
          ) : null}
          {hasBindPose ? (
            <Button variant="secondary" type="button" onClick={runRestoreBindPose} disabled={busy}>
              <DecorativeIcon icon={RotateCcw} size={14} />
              恢复绑定姿势
            </Button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--ui-color-error-text)' }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
