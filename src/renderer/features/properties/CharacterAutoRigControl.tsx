import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Grid3x3,
  Lock,
  Move,
  Paintbrush,
  Plus,
  RefreshCw,
  RotateCcw,
  Scissors,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  applyAutoRigPlan,
  CHARACTER_SEMANTIC_SLOTS,
  CharacterBitmapSkinService,
  characterBoneWorldRestTransforms,
  planPartAutoRig,
  pointInTriangleBarycentric,
  ProjectSchema,
  semanticSlotLabel,
  type AdaptivePartsCharacter,
  type AutoRigApplyMode,
  type AutoRigTemplateId,
  type CharacterBitmapSkin,
  type CharacterSemanticSlot,
  type Layer,
  type Project,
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

/** R016: Lightweight deterministic identity fingerprint for a source image asset. */
export function imageAssetFingerprint(project: Project, assetId: string | undefined): string {
  if (!assetId) return 'none';
  const asset = project.assets.find((a) => a.id === assetId && a.kind === 'image');
  if (!asset || asset.kind !== 'image') return `missing:${assetId}`;
  return `${asset.id}|${asset.sha256 ?? ''}|${asset.relativePath}|${asset.width}x${asset.height}`;
}

/** R016: Lightweight deterministic identity fingerprint for a target character's rig, parts & skins. */
export function characterRigFingerprint(project: Project, characterId: string | undefined): string {
  if (!characterId) return 'none';
  const c = project.characters.find((item) => item.id === characterId);
  if (!c) return `missing:${characterId}`;
  if (c.mode === 'single-image') {
    return `single|${c.baseAssetId}`;
  }
  if (c.mode !== 'adaptive-parts') {
    return `${c.mode}|${c.id}`;
  }
  const partsFp = c.parts
    .map((p) => {
      const aId = p.visualSource?.kind === 'image' ? p.visualSource.assetId : (p.assetId ?? '');
      const rt = p.restTransform;
      return `${p.partId}:${aId}:${rt.a.toFixed(3)},${rt.b.toFixed(3)},${rt.tx.toFixed(2)},${rt.ty.toFixed(2)}:${p.drawOrder}`;
    })
    .join(';');
  const bonesFp = (c.bones ?? [])
    .map(
      (b) =>
        `${b.id}:${b.parentBoneId ?? ''}:${b.partId ?? ''}:${b.restLocal.x.toFixed(2)},${b.restLocal.y.toFixed(2)},${b.restLocal.rotationDeg.toFixed(2)}:${b.length ?? 0}`,
    )
    .join(';');
  const hashBoneId = (id: string): number => {
    let h = 2166136261;
    for (let i = 0; i < id.length; i += 1) {
      h ^= id.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 9973 + 1;
  };
  const skinsFp = (c.bitmapSkins ?? [])
    .map((s) => {
      const weightHash = s.weights.reduce(
        (acc, w) =>
          acc +
          w.influences.reduce(
            (s2, inf) => s2 + inf.weight * hashBoneId(inf.boneId) * ((w.vertexIndex % 31) + 1),
            0,
          ),
        0,
      );
      const vSum = s.vertices.reduce((acc, v, idx) => acc + (v.x * 1.13 + v.y * 0.79) * ((idx % 17) + 1), 0);
      return `${s.id}:${s.partId}:${s.vertices.length}:${s.triangles.length}:${vSum.toFixed(3)}:${weightHash.toFixed(4)}`;
    })
    .join(';');
  const bindFp = Object.entries(c.bindPose ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v.x.toFixed(2)},${v.y.toFixed(2)},${v.rotationDeg.toFixed(2)}`)
    .join(';');
  return `adaptive|${partsFp}|${bonesFp}|${skinsFp}|${bindFp}`;
}

type DraftCanvasTool = 'joint-drag' | 'split-mask';
type SkinCanvasTool = 'paint' | 'move-vertex' | 'add-vertex' | 'remove-vertex';

interface Point2D {
  readonly x: number;
  readonly y: number;
}

interface ViewBounds {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

function computeDraftBounds(bones: AutoRigDraftSummary['bones']): ViewBounds {
  if (bones.length === 0) return { minX: -120, minY: -180, width: 240, height: 360 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of bones) {
    minX = Math.min(minX, b.worldHead.x, b.worldTail.x);
    minY = Math.min(minY, b.worldHead.y, b.worldTail.y);
    maxX = Math.max(maxX, b.worldHead.x, b.worldTail.x);
    maxY = Math.max(maxY, b.worldHead.y, b.worldTail.y);
  }
  const pad = Math.max(24, Math.max(maxX - minX, maxY - minY) * 0.16);
  return {
    minX: minX - pad,
    minY: minY - pad,
    width: Math.max(40, maxX - minX + pad * 2),
    height: Math.max(40, maxY - minY + pad * 2),
  };
}

function computeSkinBounds(skin: CharacterBitmapSkin): ViewBounds {
  if (skin.vertices.length === 0) return { minX: -120, minY: -180, width: 240, height: 360 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const v of skin.vertices) {
    if (v.x < minX) minX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.x > maxX) maxX = v.x;
    if (v.y > maxY) maxY = v.y;
  }
  const pad = Math.max(18, Math.max(maxX - minX, maxY - minY) * 0.14);
  return {
    minX: minX - pad,
    minY: minY - pad,
    width: Math.max(40, maxX - minX + pad * 2),
    height: Math.max(40, maxY - minY + pad * 2),
  };
}

function clientToSvgPoint(svg: SVGSVGElement, bounds: ViewBounds, clientX: number, clientY: number): Point2D {
  const rect = svg.getBoundingClientRect();
  const rw = Math.max(1, rect.width);
  const rh = Math.max(1, rect.height);
  const scale = Math.min(rw / bounds.width, rh / bounds.height);
  const offsetX = (rw - bounds.width * scale) / 2;
  const offsetY = (rh - bounds.height * scale) / 2;
  return {
    x: bounds.minX + (clientX - rect.left - offsetX) / scale,
    y: bounds.minY + (clientY - rect.top - offsetY) / scale,
  };
}

function weightHeatColor(weight: number): string {
  const w = Math.max(0, Math.min(1, weight));
  if (w < 0.02) return '#64748b';
  if (w < 0.5) {
    const t = w / 0.5;
    const r = Math.round(37 + (234 - 37) * t);
    const g = Math.round(99 + (179 - 99) * t);
    const b = Math.round(235 + (8 - 235) * t);
    return `rgb(${r},${g},${b})`;
  }
  const t = (w - 0.5) / 0.5;
  const r = Math.round(234 + (239 - 234) * t);
  const g = Math.round(179 + (68 - 179) * t);
  const b = Math.round(8 + (68 - 8) * t);
  return `rgb(${r},${g},${b})`;
}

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
  const [draftTool, setDraftTool] = useState<DraftCanvasTool>('joint-drag');
  const [maskBrushMode, setMaskBrushMode] = useState<'include' | 'exclude'>('include');
  const [maskSlot, setMaskSlot] = useState<CharacterSemanticSlot>('upperArm.L');

  // Direct drag states for draft canvas (R019)
  const [draggingJoint, setDraggingJoint] = useState<{ key: string; x: number; y: number } | null>(null);
  const [maskDragRect, setMaskDragRect] = useState<{ start: Point2D; current: Point2D } | null>(null);

  // R019: Direct skin & mesh editor controls (selectable skin, bone, tool, radius, strength)
  const [selectedSkinPartId, setSelectedSkinPartId] = useState<string>('');
  const [selectedSkinBoneId, setSelectedSkinBoneId] = useState<string>('');
  const [skinTool, setSkinTool] = useState<SkinCanvasTool>('paint');
  const [brushMode, setBrushMode] = useState<'add' | 'subtract' | 'smooth'>('add');
  const [brushRadius, setBrushRadius] = useState<number>(36);
  const [brushStrength, setBrushStrength] = useState<number>(0.4);
  const [activeStrokePoints, setActiveStrokePoints] = useState<Point2D[]>([]);
  const [draggingVertex, setDraggingVertex] = useState<{ index: number; x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draftOpIdRef = useRef<string>(crypto.randomUUID());
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const draftSvgRef = useRef<SVGSVGElement | null>(null);
  const skinSvgRef = useRef<SVGSVGElement | null>(null);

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

  const bones = character.mode === 'adaptive-parts' ? (character.bones ?? []) : [];
  const bitmapSkins = character.mode === 'adaptive-parts' ? (character.bitmapSkins ?? []) : [];
  const boneCount = bones.length;
  const skinCount = bitmapSkins.length;
  const hasBindPose = character.mode === 'adaptive-parts' && Boolean(character.bindPose && Object.keys(character.bindPose).length > 0);
  const projectRoot = snapshot.projectRoot;
  const isDraftRunning = draft?.status === 'queued' || draft?.status === 'running';

  const activeSkin: CharacterBitmapSkin | undefined =
    bitmapSkins.find((s) => s.partId === selectedSkinPartId) ?? bitmapSkins[0];
  const activeSkinBoneId =
    bones.some((b) => b.id === selectedSkinBoneId) ? selectedSkinBoneId : (bones[0]?.id ?? '');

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
              if (latest.splitParts && latest.splitParts.length > 0) {
                setMaskSlot((prev) =>
                  latest.splitParts!.some((p) => p.slot === prev) ? prev : latest.splitParts![0]!.slot,
                );
              }
            }
          }
        } catch (err) {
          stopPolling();
          setBusy(false);
          setError(err instanceof Error ? err.message : '查询后台任务失败');
        }
      })();
    }, 180);
  };

  const runApplyPartAutoRig = (): void => {
    if (!partPlan) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const applied = applyAutoRigPlan(project, character.id, partPlan.bones, {
          preserveExistingBindPose: applyMode !== 'rebind',
        });
        return {
          project: applied.project,
          label: '应用拆件自动骨骼绑定',
          value: applied,
        };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动绑定失败');
    }
  };

  // R013 + R020: Start real background job (Worker-backed in Main) returning immediate `queued` draftId
  const runRecognizeImage = async (includeSplitPreview: boolean): Promise<void> => {
    if (!effectiveSourceAssetId || !projectRoot) return;
    const live = editorProjectStore.getSnapshot();
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!live || startInstanceId === null) return;
    setBusy(true);
    setError(null);
    draftOpIdRef.current = crypto.randomUUID();
    try {
      const started = await window.pandaStage.autorig.startImageJob({
        projectRoot,
        project: live.project,
        sourceAssetId: effectiveSourceAssetId,
        characterId: character.id,
        expectedRevision: live.revision,
        template,
        personIndex,
        includeSplitPreview,
        ...(includeSplitPreview ? { enableInpainting: true } : {}),
      });
      setDraft(started);
      setDraftTool('joint-drag');
      if (started.status === 'queued' || started.status === 'running') {
        pollDraftUntilSettled(started.draftId, live.project.id, startInstanceId);
      } else {
        setBusy(false);
        if (started.bones.length > 0) setSelectedBoneKey(started.bones[0]!.key);
      }
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : '图片骨骼识别失败');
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
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!live || startInstanceId === null) return;
    setBusy(true);
    setError(null);
    try {
      const restarted = await window.pandaStage.autorig.retryJob({
        draftId: draft.draftId,
        project: live.project,
      });
      setDraft(restarted);
      if (restarted.status === 'queued' || restarted.status === 'running') {
        pollDraftUntilSettled(restarted.draftId, live.project.id, startInstanceId);
      } else {
        setBusy(false);
      }
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : '重试识别失败');
    }
  };

  const runSwitchPerson = async (nextIndex: number): Promise<void> => {
    setPersonIndex(nextIndex);
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        personIndex: nextIndex,
        recomputeSplit: Boolean(draft.splitParts),
      });
      setDraft(updated);
      if (updated.bones.length > 0) setSelectedBoneKey(updated.bones[0]!.key);
    } catch (e) {
      setError(e instanceof Error ? e.message : '切换人物目标失败');
    } finally {
      setBusy(false);
    }
  };

  const runEditDraftBone = async (
    boneKey: string,
    patch: {
      worldHead?: Point2D;
      worldTail?: Point2D;
      semanticSlot?: CharacterSemanticSlot;
      skip?: boolean;
    },
  ): Promise<void> => {
    if (!draft) return;
    const bone = draft.bones.find((b) => b.key === boneKey);
    if (!bone) return;
    setBusy(true);
    setError(null);
    try {
      const jointEdits: {
        key: string;
        worldHead?: Point2D;
        worldTail?: Point2D;
        semanticSlot?: CharacterSemanticSlot;
        skip?: boolean;
      }[] = [
        {
          key: bone.key,
          ...(patch.worldHead ? { worldHead: patch.worldHead } : {}),
          ...(patch.worldTail ? { worldTail: patch.worldTail } : {}),
          ...(patch.semanticSlot ? { semanticSlot: patch.semanticSlot } : {}),
          ...(patch.skip !== undefined ? { skip: patch.skip } : {}),
        },
      ];
      // When dragging a child joint's worldHead, keep parent's worldTail snapped smoothly if previously coincident!
      if (patch.worldHead && bone.parentKey) {
        const parent = draft.bones.find((b) => b.key === bone.parentKey);
        if (
          parent &&
          Math.hypot(parent.worldTail.x - bone.worldHead.x, parent.worldTail.y - bone.worldHead.y) <= 12
        ) {
          jointEdits.push({ key: parent.key, worldTail: patch.worldHead });
        }
      }
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        jointEdits,
        recomputeSplit: Boolean(draft.splitParts),
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '修改候选骨骼失败');
    } finally {
      setBusy(false);
    }
  };

  // R019: Paint include/exclude split mask region directly on canvas
  const runCommitSplitMaskRect = async (slot: CharacterSemanticSlot, p1: Point2D, p2: Point2D): Promise<void> => {
    if (!draft) return;
    const sourceAsset = imageAssets.find((a) => a.id === (draft.sourceAssetId ?? effectiveSourceAssetId));
    const imgW = sourceAsset?.width ?? 300;
    const imgH = sourceAsset?.height ?? 420;
    // Convert character-centered coordinates -> image pixel coordinates
    const x0 = Math.max(0, Math.min(imgW - 1, Math.min(p1.x, p2.x) + imgW / 2));
    const y0 = Math.max(0, Math.min(imgH - 1, Math.min(p1.y, p2.y) + imgH / 2));
    const w = Math.max(8, Math.abs(p2.x - p1.x));
    const h = Math.max(8, Math.abs(p2.y - p1.y));
    const rect = { x: Math.round(x0), y: Math.round(y0), width: Math.round(w), height: Math.round(h) };
    setBusy(true);
    setError(null);
    try {
      const targetSlot: CharacterSemanticSlot =
        maskBrushMode === 'include' ? slot : (slot === 'torso' ? 'hips' : 'torso');
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        recomputeSplit: true,
        maskOverrides: {
          [targetSlot]: [rect],
        },
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新拆件蒙版失败');
    } finally {
      setBusy(false);
    }
  };

  const runUpdatePartDrawOrder = async (slot: CharacterSemanticSlot, delta: number): Promise<void> => {
    if (!draft?.splitParts) return;
    const currentPart = draft.splitParts.find((p) => p.slot === slot);
    if (!currentPart) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await window.pandaStage.autorig.editDraft({
        draftId: draft.draftId,
        recomputeSplit: true,
        drawOrderOverrides: {
          [slot]: Math.max(0, currentPart.drawOrder + delta),
        },
      });
      setDraft(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '调整拆件层级失败');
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

  // R015 + R016: Single identity allocation from Main + live revision/asset/character conflict protection!
  const runApplyImageRig = async (): Promise<void> => {
    if (!draft) return;
    const startSnapshot = editorProjectStore.getSnapshot();
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!startSnapshot || startInstanceId === null) return;
    const startProjectId = startSnapshot.project.id;
    const startRevision = startSnapshot.revision;
    const trackedAssetId = draft.sourceAssetId ?? effectiveSourceAssetId;
    const startAssetFp = imageAssetFingerprint(startSnapshot.project, trackedAssetId);
    const startCharFp = characterRigFingerprint(startSnapshot.project, draft.characterId ?? character.id);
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
      const liveInstanceId = editorProjectStore.getProjectInstanceId();
      if (!live || live.project.id !== startProjectId || liveInstanceId !== startInstanceId) {
        setError('工程在识别应用期间已切换或关闭，未覆盖当前工程。');
        return;
      }
      // R016: Guard against concurrent edits to the same source asset or target character during await!
      if (live.revision !== startRevision) {
        const liveAssetFp = imageAssetFingerprint(live.project, trackedAssetId);
        if (liveAssetFp !== startAssetFp) {
          setError('源图片素材在应用期间已发生变更，未覆盖当前工程；请重新识别后再应用。');
          return;
        }
        const liveCharFp = characterRigFingerprint(live.project, res.characterId);
        if (liveCharFp !== startCharFp) {
          setError('目标角色的骨架、蒙皮或装配在应用期间已被修改，已保留草稿未静默覆盖；请确认后重试。');
          return;
        }
      }
      if (!res.alreadyCommitted) {
        // R015: Consume Main's EXACT single-allocated Character (exact primaryPartId, boneIds,
        // bindPose, bitmapSkins) — NEVER re-run applyAutoRigPlan in Renderer!
        editorProjectStore.editProjectWithResult((latestProject) => {
          const updatedChar = res.project.characters.find((c) => c.id === res.characterId);
          if (!updatedChar) throw new Error('未能定位自动绑定提交的目标角色。');
          const existingChar = latestProject.characters.find((c) => c.id === res.characterId);
          const createdVoice = res.project.voiceProfiles.find(
            (vp) => vp.id === updatedChar.defaultVoiceProfileId,
          );
          const nextVoiceProfiles =
            createdVoice && !latestProject.voiceProfiles.some((vp) => vp.id === createdVoice.id)
              ? [...latestProject.voiceProfiles, createdVoice]
              : latestProject.voiceProfiles;
          const nextCharacters = existingChar
            ? latestProject.characters.map((c) => (c.id === res.characterId ? updatedChar : c))
            : [...latestProject.characters, updatedChar];
          const validActionIds = new Set(
            updatedChar.mode === 'adaptive-parts' ? (updatedChar.actions ?? []).map((a) => a.id) : [],
          );
          const validBoneIds = new Set(
            updatedChar.mode === 'adaptive-parts' ? (updatedChar.bones ?? []).map((b) => b.id) : [],
          );
          const nextShots =
            res.mode === 'rebind' && existingChar
              ? latestProject.shots.map((s) => {
                  const charLayerIds = new Set(
                    s.layers
                      .filter((l) => l.source.kind === 'character' && l.source.characterId === res.characterId)
                      .map((l) => l.id),
                  );
                  if (charLayerIds.size === 0 || !s.timelineEvents?.length) return s;
                  const nextEvents = s.timelineEvents.flatMap((ev) => {
                    if (ev.type !== 'character-action' || !charLayerIds.has(ev.layerId)) return [ev];
                    if (!validActionIds.has(ev.actionId)) return [];
                    if (!ev.mask?.boneIds) return [ev];
                    const keptMaskBones = ev.mask.boneIds.filter((id) => validBoneIds.has(id));
                    return [
                      {
                        ...ev,
                        mask: keptMaskBones.length > 0 ? { ...ev.mask, boneIds: keptMaskBones } : undefined,
                      },
                    ];
                  });
                  return { ...s, timelineEvents: nextEvents };
                })
              : latestProject.shots;

          const nextProj = ProjectSchema.parse({
            ...latestProject,
            updatedAt: new Date().toISOString(),
            voiceProfiles: nextVoiceProfiles,
            characters: nextCharacters,
            shots: nextShots,
          });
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

  // R001 + R002 + R003: Atomic lease-guarded disk + store commit with Undo/Redo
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

  // R014 + R021: Single-part in-place formal replacement preserving manual assembly, partId, boneId, actions & skin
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

  // R016: Generate bitmap skin off-store with live revision + target character/asset identity protection!
  const runGenerateBitmapSkin = async (): Promise<void> => {
    if (!projectRoot || character.mode !== 'adaptive-parts') return;
    const startSnapshot = editorProjectStore.getSnapshot();
    const startInstanceId = editorProjectStore.getProjectInstanceId();
    if (!startSnapshot || startInstanceId === null) return;
    const startProjectId = startSnapshot.project.id;
    const startRevision = startSnapshot.revision;
    const targetPartId = activeSkin?.partId ?? character.parts[0]?.partId;
    const targetPart = character.parts.find((p) => p.partId === targetPartId);
    const targetAssetId =
      targetPart?.visualSource?.kind === 'image' ? targetPart.visualSource.assetId : targetPart?.assetId;
    const startAssetFp = imageAssetFingerprint(startSnapshot.project, targetAssetId);
    const startCharFp = characterRigFingerprint(startSnapshot.project, character.id);
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.generateBitmapSkin({
        projectRoot,
        project: startSnapshot.project,
        characterId: character.id,
        ...(targetPartId ? { partId: targetPartId } : {}),
        mode: 'flexible',
      });
      const live = editorProjectStore.getSnapshot();
      const liveInstanceId = editorProjectStore.getProjectInstanceId();
      if (!live || live.project.id !== startProjectId || liveInstanceId !== startInstanceId) {
        setError('工程在生成蒙皮期间已切换或关闭，未覆盖当前工程。');
        return;
      }
      if (live.revision !== startRevision) {
        if (imageAssetFingerprint(live.project, targetAssetId) !== startAssetFp) {
          setError('部件源图片在生成蒙皮期间已被替换，未覆盖当前工程；请重新生成。');
          return;
        }
        if (characterRigFingerprint(live.project, character.id) !== startCharFp) {
          setError('目标角色的骨架或蒙皮在生成期间已被修改，未静默覆盖；请重新生成。');
          return;
        }
      }
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.attachSkin(latestProject, character.id, res.skin),
        label: '生成位图蒙皮网格',
        value: res,
      }));
      setSelectedSkinPartId(res.partId);
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成网格失败');
    } finally {
      setBusy(false);
    }
  };

  // R019: Commit a full pointer brush stroke in ONE single Undo/Redo history transaction!
  const commitWeightBrushStroke = (points: readonly Point2D[]): void => {
    if (!activeSkin || !activeSkinBoneId || points.length === 0) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => {
        let nextProj = latestProject;
        for (const pt of points) {
          nextProj = bitmapSkinService.editSkin(nextProj, character.id, activeSkin.partId, {
            kind: 'paint-weights',
            boneId: activeSkinBoneId,
            mode: brushMode,
            center: pt,
            radius: brushRadius,
            strength: brushStrength,
          });
        }
        return {
          project: nextProj,
          label: '绘制蒙皮权重',
          value: { skinId: activeSkin.id, strokes: points.length },
        };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '绘制权重失败');
    }
  };

  const runSetRigidBone = (): void => {
    if (!activeSkin || !activeSkinBoneId) return;
    const boneWorld = boneRestWorlds?.get(activeSkinBoneId);
    const center: Point2D = boneWorld ? { x: boneWorld.tx, y: boneWorld.ty } : { x: 0, y: 0 };
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.editSkin(latestProject, character.id, activeSkin.partId, {
          kind: 'set-rigid-region',
          boneId: activeSkinBoneId,
          center,
          radius: brushRadius * 1.4,
          rigid: true,
        }),
        label: '设为刚性区域',
        value: { skinId: activeSkin.id, boneId: activeSkinBoneId },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '设置刚性区失败');
    }
  };

  const runMoveVertex = (vertexIndex: number, x: number, y: number): void => {
    if (!activeSkin) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.editSkin(latestProject, character.id, activeSkin.partId, {
          kind: 'move-vertex',
          vertexIndex,
          x,
          y,
        }),
        label: '移动蒙皮顶点',
        value: { skinId: activeSkin.id, vertexIndex },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '移动顶点失败');
    }
  };

  const runAddVertexAtPoint = (pt: Point2D): void => {
    if (!activeSkin) return;
    const triIdx = activeSkin.triangles.findIndex(([a, b, c]) => {
      const va = activeSkin.vertices[a];
      const vb = activeSkin.vertices[b];
      const vc = activeSkin.vertices[c];
      return Boolean(va && vb && vc && pointInTriangleBarycentric(pt, va, vb, vc) !== null);
    });
    if (triIdx < 0) {
      setError('请在网格三角形内部点击以添加顶点。');
      return;
    }
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.editSkin(latestProject, character.id, activeSkin.partId, {
          kind: 'add-vertex',
          triangleIndex: triIdx,
          x: pt.x,
          y: pt.y,
          u: Number.NaN,
          v: Number.NaN,
        }),
        label: '添加蒙皮顶点',
        value: { skinId: activeSkin.id, triIdx },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '添加顶点失败');
    }
  };

  const runRemoveVertex = (vertexIndex: number): void => {
    if (!activeSkin) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.editSkin(latestProject, character.id, activeSkin.partId, {
          kind: 'remove-vertex',
          vertexIndex,
        }),
        label: '删除蒙皮顶点',
        value: { skinId: activeSkin.id, vertexIndex },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除顶点失败');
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
  const draftBounds = draft?.bones ? computeDraftBounds(draft.bones) : null;
  const skinBounds = activeSkin ? computeSkinBounds(activeSkin) : null;
  const boneRestWorlds =
    character.mode === 'adaptive-parts' && bones.length > 0
      ? characterBoneWorldRestTransforms(character as AdaptivePartsCharacter)
      : null;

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

              {/* R019: Direct-manipulation SVG interactive draft canvas (drag joints directly / paint split mask) */}
              {draft.status === 'completed' && draftBounds ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {draft.splitParts ? (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                      <Button
                        variant={draftTool === 'joint-drag' ? 'primary' : 'secondary'}
                        type="button"
                        onClick={() => setDraftTool('joint-drag')}
                      >
                        <DecorativeIcon icon={Move} size={12} />
                        拖动关节
                      </Button>
                      <Button
                        variant={draftTool === 'split-mask' ? 'primary' : 'secondary'}
                        type="button"
                        onClick={() => setDraftTool('split-mask')}
                      >
                        <DecorativeIcon icon={Scissors} size={12} />
                        修正蒙版
                      </Button>
                    </div>
                  ) : null}

                  <svg
                    ref={draftSvgRef}
                    data-testid="autorig-draft-canvas"
                    viewBox={`${draftBounds.minX} ${draftBounds.minY} ${draftBounds.width} ${draftBounds.height}`}
                    style={{
                      width: '100%',
                      height: 196,
                      background: 'var(--ui-color-surface-sunken, rgba(15,23,42,0.45))',
                      borderRadius: 6,
                      border: '1px solid var(--ui-color-separator)',
                      touchAction: 'none',
                      cursor: draftTool === 'split-mask' ? 'crosshair' : draggingJoint ? 'grabbing' : 'grab',
                    }}
                    onPointerDown={(e) => {
                      if (busy || !draftSvgRef.current) return;
                      const pt = clientToSvgPoint(draftSvgRef.current, draftBounds, e.clientX, e.clientY);
                      if (draftTool === 'split-mask') {
                        e.currentTarget.setPointerCapture?.(e.pointerId);
                        setMaskDragRect({ start: pt, current: pt });
                        return;
                      }
                      // Pick nearest joint handle within 16% of view width
                      const hitThreshold = Math.max(12, draftBounds.width * 0.08);
                      let bestKey: string | null = null;
                      let bestDist = hitThreshold;
                      for (const b of draft.bones) {
                        const d = Math.hypot(b.worldHead.x - pt.x, b.worldHead.y - pt.y);
                        if (d < bestDist) {
                          bestDist = d;
                          bestKey = b.key;
                        }
                      }
                      if (bestKey) {
                        e.currentTarget.setPointerCapture?.(e.pointerId);
                        setSelectedBoneKey(bestKey);
                        setDraggingJoint({ key: bestKey, x: pt.x, y: pt.y });
                      }
                    }}
                    onPointerMove={(e) => {
                      if (!draftSvgRef.current) return;
                      if (maskDragRect) {
                        const pt = clientToSvgPoint(draftSvgRef.current, draftBounds, e.clientX, e.clientY);
                        setMaskDragRect((prev) => (prev ? { ...prev, current: pt } : null));
                        return;
                      }
                      if (draggingJoint) {
                        const pt = clientToSvgPoint(draftSvgRef.current, draftBounds, e.clientX, e.clientY);
                        setDraggingJoint((prev) => (prev ? { ...prev, x: pt.x, y: pt.y } : null));
                      }
                    }}
                    onPointerUp={() => {
                      if (maskDragRect) {
                        const rect = maskDragRect;
                        setMaskDragRect(null);
                        void runCommitSplitMaskRect(maskSlot, rect.start, rect.current);
                        return;
                      }
                      if (draggingJoint) {
                        const finished = draggingJoint;
                        setDraggingJoint(null);
                        void runEditDraftBone(finished.key, { worldHead: { x: finished.x, y: finished.y } });
                      }
                    }}
                  >
                    {draft.bones.map((b) => {
                      const isDraggingThis = draggingJoint?.key === b.key;
                      const head = isDraggingThis ? { x: draggingJoint.x, y: draggingJoint.y } : b.worldHead;
                      const childBeingDragged = draggingJoint
                        ? draft.bones.find((child) => child.key === draggingJoint.key && child.parentKey === b.key)
                        : undefined;
                      const tail = childBeingDragged
                        ? { x: draggingJoint!.x, y: draggingJoint!.y }
                        : b.worldTail;
                      const selected = b.key === activeBone?.key;
                      const strokeColor = b.skipped
                        ? '#64748b'
                        : selected
                          ? '#38bdf8'
                          : b.status === 'manual'
                            ? '#22c55e'
                            : b.status === 'uncertain' || b.status === 'inferred'
                              ? '#f59e0b'
                              : '#e2e8f0';
                      const r = Math.max(3.5, draftBounds.width * 0.022);
                      return (
                        <g key={b.key}>
                          <line
                            x1={head.x}
                            y1={head.y}
                            x2={tail.x}
                            y2={tail.y}
                            stroke={strokeColor}
                            strokeWidth={selected ? r * 0.7 : r * 0.45}
                            strokeDasharray={b.skipped ? '4 3' : undefined}
                            strokeLinecap="round"
                          />
                          <circle
                            data-testid={`draft-joint-${b.semanticSlot ?? b.key}`}
                            cx={head.x}
                            cy={head.y}
                            r={selected ? r * 1.25 : r}
                            fill={strokeColor}
                            stroke="#0f172a"
                            strokeWidth={r * 0.25}
                          />
                        </g>
                      );
                    })}
                    {maskDragRect ? (
                      <rect
                        x={Math.min(maskDragRect.start.x, maskDragRect.current.x)}
                        y={Math.min(maskDragRect.start.y, maskDragRect.current.y)}
                        width={Math.abs(maskDragRect.current.x - maskDragRect.start.x)}
                        height={Math.abs(maskDragRect.current.y - maskDragRect.start.y)}
                        fill={maskBrushMode === 'include' ? 'rgba(34,197,94,0.28)' : 'rgba(239,68,68,0.28)'}
                        stroke={maskBrushMode === 'include' ? '#22c55e' : '#ef4444'}
                        strokeWidth={Math.max(1.5, draftBounds.width * 0.008)}
                      />
                    ) : null}
                  </svg>

                  {draftTool === 'joint-drag' && activeBone ? (
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        aria-label="当前选中候选骨骼"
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
                      <Button variant="secondary" type="button" onClick={() => void runEditDraftBone(activeBone.key, { skip: !activeBone.skipped })} disabled={busy}>
                        {activeBone.skipped ? '恢复' : '跳过'}
                      </Button>
                    </div>
                  ) : null}

                  {draftTool === 'split-mask' && draft.splitParts ? (
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        aria-label="蒙版目标部位"
                        className="ui-select"
                        value={maskSlot}
                        onChange={(e) => setMaskSlot(e.target.value as CharacterSemanticSlot)}
                        disabled={busy}
                      >
                        {draft.splitParts.map((p) => (
                          <option key={p.slot} value={p.slot}>
                            {semanticSlotLabel(p.slot)} (z:{p.drawOrder})
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="蒙版修正模式"
                        className="ui-select"
                        value={maskBrushMode}
                        onChange={(e) => setMaskBrushMode(e.target.value as 'include' | 'exclude')}
                        disabled={busy}
                      >
                        <option value="include">框选纳入</option>
                        <option value="exclude">框选排除</option>
                      </select>
                      <Button variant="secondary" type="button" onClick={() => void runUpdatePartDrawOrder(maskSlot, 1)} disabled={busy}>
                        上移层
                      </Button>
                      <Button variant="secondary" type="button" onClick={() => void runUpdatePartDrawOrder(maskSlot, -1)} disabled={busy}>
                        下移层
                      </Button>
                    </div>
                  ) : null}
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
                  {(draftTool === 'split-mask' ? maskSlot : activeBone?.semanticSlot) ? (() => {
                    const targetSlot = draftTool === 'split-mask' ? maskSlot : activeBone!.semanticSlot!;
                    return (
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                        <Button variant="secondary" type="button" onClick={() => void runSinglePartDraftAction(targetSlot, false)} disabled={busy}>
                          <DecorativeIcon icon={RefreshCw} size={12} />
                          重生成单件
                        </Button>
                        <Button variant="secondary" type="button" onClick={() => void runSinglePartDraftAction(targetSlot, true)} disabled={busy}>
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
                            <Button variant="secondary" type="button" onClick={() => void runReplaceSinglePart(targetSlot, false)} disabled={busy}>
                              原地换源
                            </Button>
                          </>
                        ) : null}
                      </div>
                    );
                  })() : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* R019: Direct Bitmap Skin Weight Brush & Mesh Topology Editor */}
      {character.mode === 'adaptive-parts' && boneCount > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <Button variant="secondary" type="button" onClick={() => void runGenerateBitmapSkin()} disabled={busy || !projectRoot}>
              <DecorativeIcon icon={Grid3x3} size={14} />
              {skinCount > 0 ? '重建蒙皮网格' : '生成蒙皮网格'}
            </Button>
            {hasBindPose ? (
              <Button variant="secondary" type="button" onClick={runRestoreBindPose} disabled={busy}>
                <DecorativeIcon icon={RotateCcw} size={14} />
                恢复绑定姿势
              </Button>
            ) : null}
          </div>

          {activeSkin && skinBounds ? (
            <div data-testid="autorig-skin-editor" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                {bitmapSkins.length > 1 ? (
                  <select
                    aria-label="目标蒙皮部件"
                    className="ui-select"
                    value={activeSkin.partId}
                    onChange={(e) => setSelectedSkinPartId(e.target.value)}
                    disabled={busy}
                  >
                    {bitmapSkins.map((s) => {
                      const pName = character.parts.find((p) => p.partId === s.partId)?.displayName ?? s.partId;
                      return <option key={s.id} value={s.partId}>{pName}</option>;
                    })}
                  </select>
                ) : null}
                <select
                  aria-label="目标权重骨骼"
                  className="ui-select"
                  value={activeSkinBoneId}
                  onChange={(e) => setSelectedSkinBoneId(e.target.value)}
                  disabled={busy}
                >
                  {bones.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
              </div>

              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <Button variant={skinTool === 'paint' ? 'primary' : 'secondary'} type="button" onClick={() => setSkinTool('paint')}>
                  <DecorativeIcon icon={Paintbrush} size={12} />
                  笔刷
                </Button>
                <Button variant={skinTool === 'move-vertex' ? 'primary' : 'secondary'} type="button" onClick={() => setSkinTool('move-vertex')}>
                  <DecorativeIcon icon={Move} size={12} />
                  移点
                </Button>
                <Button variant={skinTool === 'add-vertex' ? 'primary' : 'secondary'} type="button" onClick={() => setSkinTool('add-vertex')}>
                  <DecorativeIcon icon={Plus} size={12} />
                  加点
                </Button>
                <Button variant={skinTool === 'remove-vertex' ? 'primary' : 'secondary'} type="button" onClick={() => setSkinTool('remove-vertex')}>
                  <DecorativeIcon icon={Trash2} size={12} />
                  删点
                </Button>
                <Button variant="secondary" type="button" onClick={runSetRigidBone} disabled={!activeSkinBoneId}>
                  <DecorativeIcon icon={Lock} size={12} />
                  刚性区
                </Button>
              </div>

              {skinTool === 'paint' ? (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11 }}>
                  <select
                    aria-label="权重笔刷模式"
                    className="ui-select"
                    value={brushMode}
                    onChange={(e) => setBrushMode(e.target.value as 'add' | 'subtract' | 'smooth')}
                  >
                    <option value="add">增加</option>
                    <option value="subtract">减少</option>
                    <option value="smooth">平滑</option>
                  </select>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span>半径 {brushRadius}</span>
                    <input
                      aria-label="权重笔刷半径"
                      type="range"
                      min={12}
                      max={120}
                      value={brushRadius}
                      onChange={(e) => setBrushRadius(Number(e.target.value))}
                      style={{ width: 64 }}
                    />
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span>强度 {Math.round(brushStrength * 100)}%</span>
                    <input
                      aria-label="权重笔刷强度"
                      type="range"
                      min={5}
                      max={100}
                      value={Math.round(brushStrength * 100)}
                      onChange={(e) => setBrushStrength(Number(e.target.value) / 100)}
                      style={{ width: 64 }}
                    />
                  </label>
                </div>
              ) : null}

              <svg
                ref={skinSvgRef}
                data-testid="autorig-skin-canvas"
                viewBox={`${skinBounds.minX} ${skinBounds.minY} ${skinBounds.width} ${skinBounds.height}`}
                style={{
                  width: '100%',
                  height: 196,
                  background: 'var(--ui-color-surface-sunken, rgba(15,23,42,0.45))',
                  borderRadius: 6,
                  border: '1px solid var(--ui-color-separator)',
                  touchAction: 'none',
                  cursor: skinTool === 'move-vertex' ? 'grab' : 'crosshair',
                }}
                onPointerDown={(e) => {
                  if (busy || !skinSvgRef.current) return;
                  const pt = clientToSvgPoint(skinSvgRef.current, skinBounds, e.clientX, e.clientY);
                  if (skinTool === 'paint') {
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    setActiveStrokePoints([pt]);
                    return;
                  }
                  if (skinTool === 'add-vertex') {
                    runAddVertexAtPoint(pt);
                    return;
                  }
                  // Pick nearest mesh vertex for move-vertex or remove-vertex
                  const hitTol = Math.max(10, skinBounds.width * 0.06);
                  let bestIdx = -1;
                  let bestDist = hitTol;
                  activeSkin.vertices.forEach((v, idx) => {
                    const d = Math.hypot(v.x - pt.x, v.y - pt.y);
                    if (d < bestDist) {
                      bestDist = d;
                      bestIdx = idx;
                    }
                  });
                  if (bestIdx >= 0) {
                    if (skinTool === 'remove-vertex') {
                      runRemoveVertex(bestIdx);
                    } else if (skinTool === 'move-vertex') {
                      e.currentTarget.setPointerCapture?.(e.pointerId);
                      setDraggingVertex({ index: bestIdx, x: pt.x, y: pt.y });
                    }
                  }
                }}
                onPointerMove={(e) => {
                  if (!skinSvgRef.current) return;
                  if (activeStrokePoints.length > 0 && skinTool === 'paint') {
                    const pt = clientToSvgPoint(skinSvgRef.current, skinBounds, e.clientX, e.clientY);
                    const last = activeStrokePoints[activeStrokePoints.length - 1]!;
                    if (Math.hypot(pt.x - last.x, pt.y - last.y) >= Math.max(4, brushRadius * 0.25)) {
                      setActiveStrokePoints((prev) => [...prev, pt]);
                    }
                    return;
                  }
                  if (draggingVertex) {
                    const pt = clientToSvgPoint(skinSvgRef.current, skinBounds, e.clientX, e.clientY);
                    setDraggingVertex((prev) => (prev ? { ...prev, x: pt.x, y: pt.y } : null));
                  }
                }}
                onPointerUp={() => {
                  if (activeStrokePoints.length > 0) {
                    const pts = activeStrokePoints;
                    setActiveStrokePoints([]);
                    commitWeightBrushStroke(pts);
                    return;
                  }
                  if (draggingVertex) {
                    const moved = draggingVertex;
                    setDraggingVertex(null);
                    runMoveVertex(moved.index, moved.x, moved.y);
                  }
                }}
              >
                {activeSkin.triangles.map(([a, b, c], idx) => {
                  const va = draggingVertex?.index === a ? draggingVertex : activeSkin.vertices[a];
                  const vb = draggingVertex?.index === b ? draggingVertex : activeSkin.vertices[b];
                  const vc = draggingVertex?.index === c ? draggingVertex : activeSkin.vertices[c];
                  if (!va || !vb || !vc) return null;
                  return (
                    <polygon
                      key={idx}
                      points={`${va.x},${va.y} ${vb.x},${vb.y} ${vc.x},${vc.y}`}
                      fill="rgba(148,163,184,0.12)"
                      stroke="rgba(148,163,184,0.35)"
                      strokeWidth={Math.max(0.6, skinBounds.width * 0.003)}
                    />
                  );
                })}
                {boneRestWorlds
                  ? bones.map((b) => {
                      const w = boneRestWorlds.get(b.id);
                      if (!w) return null;
                      const len = b.length ?? 24;
                      const isSel = b.id === activeSkinBoneId;
                      return (
                        <line
                          key={b.id}
                          x1={w.tx}
                          y1={w.ty}
                          x2={w.tx + w.a * len}
                          y2={w.ty + w.b * len}
                          stroke={isSel ? '#38bdf8' : 'rgba(226,232,240,0.45)'}
                          strokeWidth={Math.max(1.5, skinBounds.width * (isSel ? 0.012 : 0.006))}
                          strokeLinecap="round"
                        />
                      );
                    })
                  : null}
                {activeSkin.vertices.map((v, idx) => {
                  const pos = draggingVertex?.index === idx ? draggingVertex : v;
                  const entry = activeSkin.weights.find((w) => w.vertexIndex === idx);
                  const boneW = entry?.influences.find((inf) => inf.boneId === activeSkinBoneId)?.weight ?? 0;
                  const r = Math.max(2, skinBounds.width * 0.011);
                  return (
                    <circle
                      key={idx}
                      cx={pos.x}
                      cy={pos.y}
                      r={draggingVertex?.index === idx ? r * 1.5 : r}
                      fill={weightHeatColor(boneW)}
                    />
                  );
                })}
                {activeStrokePoints.length > 0 ? (
                  <circle
                    cx={activeStrokePoints[activeStrokePoints.length - 1]!.x}
                    cy={activeStrokePoints[activeStrokePoints.length - 1]!.y}
                    r={brushRadius}
                    fill="rgba(56,189,248,0.12)"
                    stroke="#38bdf8"
                    strokeWidth={Math.max(1, skinBounds.width * 0.006)}
                  />
                ) : null}
              </svg>
            </div>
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
