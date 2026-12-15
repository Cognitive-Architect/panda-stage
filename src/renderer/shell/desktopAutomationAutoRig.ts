import {
  applyAutoRigPlan,
  applyUniversalMotionRetarget,
  batchRetargetUniversalMotion,
  captureUniversalMotion,
  CharacterBitmapSkinService,
  deleteUniversalMotion,
  listAllUniversalMotions,
  planPartAutoRig,
  planUniversalMotionRetarget,
  ProjectSchema,
  resolveCharacterSemanticBoneSlots,
  suggestLoosePartsTemplateLayout,
  type Project,
} from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';

const bitmapSkinService = new CharacterBitmapSkinService();

export type AutoRigDesktopCommand = Extract<
  DesktopAutomationRendererRequest['command'],
  {
    name:
      | 'character.autorig.prepare'
      | 'character.autorig.inspect'
      | 'character.autorig.edit'
      | 'character.autorig.apply'
      | 'character.skin.mesh.generate'
      | 'motion.universal.list'
      | 'motion.universal.capture'
      | 'motion.universal.retarget.plan'
      | 'motion.universal.retarget.apply'
      | 'motion.universal.batch'
      | 'motion.universal.delete';
  }
>;

const AUTORIG_COMMAND_NAMES = new Set<string>([
  'character.autorig.prepare',
  'character.autorig.inspect',
  'character.autorig.edit',
  'character.autorig.apply',
  'character.skin.mesh.generate',
  'motion.universal.list',
  'motion.universal.capture',
  'motion.universal.retarget.plan',
  'motion.universal.retarget.apply',
  'motion.universal.batch',
  'motion.universal.delete',
]);

export function isAutoRigDesktopCommand(
  command: DesktopAutomationRendererRequest['command'],
): command is AutoRigDesktopCommand {
  return AUTORIG_COMMAND_NAMES.has(command.name);
}

function fail(code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult {
  return { ok: false, code, message };
}

function outcome(previousRevision: number, data: Record<string, unknown>): DesktopAutomationResult {
  const after = editorProjectStore.getSnapshot();
  if (!after) return fail('NO_PROJECT', 'The Project closed while executing the command.');
  return { ok: true, data: { ...data, revision: after.revision, changed: after.revision !== previousRevision } };
}

export async function runDesktopAutoRigCommand(
  command: AutoRigDesktopCommand,
): Promise<DesktopAutomationResult> {
  const current = editorProjectStore.getSnapshot();
  if (!current) return fail('NO_PROJECT', 'No Project is currently open.');
  const projectRoot = current.projectRoot;

  try {
    if (command.name === 'motion.universal.list') {
      const motions = listAllUniversalMotions(current.project.universalMotions);
      return {
        ok: true,
        data: {
          command: command.name,
          revision: current.revision,
          total: motions.length,
          items: motions.map((m) => ({
            id: m.id,
            name: m.name,
            category: m.category,
            durationMs: m.durationMs,
            fps: m.fps,
            builtIn: Boolean(m.builtInKey),
            builtInKey: m.builtInKey ?? null,
            sourceCharacterId: m.sourceCharacterId ?? null,
            sourceCharacterName: m.sourceCharacterName ?? null,
            rootMotion: m.rootMotion,
            channelCount: m.channels.length,
            slots: [...new Set(m.channels.map((c) => c.slot))],
          })),
        },
      };
    }

    if (command.name === 'motion.universal.retarget.plan') {
      const plan = planUniversalMotionRetarget(
        current.project,
        command.universalMotionId,
        command.targetCharacterId,
        {
          ...(command.mirror !== undefined ? { mirror: command.mirror } : {}),
          ...(command.bodyMask !== undefined ? { bodyMask: command.bodyMask } : {}),
          ...(command.rootMotionMode !== undefined ? { rootMotionMode: command.rootMotionMode } : {}),
          ...(command.allowExaggeration !== undefined ? { allowExaggeration: command.allowExaggeration } : {}),
          ...(command.amplitudeScale !== undefined ? { amplitudeScale: command.amplitudeScale } : {}),
          ...(command.rules ? { rules: command.rules } : {}),
        },
      );
      return {
        ok: true,
        data: {
          command: command.name,
          revision: current.revision,
          universalMotionId: plan.universalMotionId,
          universalMotionName: plan.universalMotionName,
          targetCharacterId: plan.targetCharacterId,
          durationMs: plan.durationMs,
          matchedSlots: plan.matchedSlots,
          skippedSlots: plan.skippedSlots,
          ambiguousSlots: plan.ambiguousSlots,
          maskedBoneIds: plan.maskedBoneIds,
          trackCount: plan.boneTracks.length,
          rules: plan.rules,
          warnings: plan.warnings,
        },
      };
    }

    if (command.name === 'character.autorig.inspect') {
      const op = command.operation;
      if (op.kind === 'runtime-status') {
        const status = await window.pandaStage.autorig.runtimeStatus();
        return { ok: true, data: { command: command.name, revision: current.revision, runtime: status } };
      }
      if (op.kind === 'draft') {
        const draft = await window.pandaStage.autorig.inspectDraft({ draftId: op.draftId });
        if (!draft) return fail('NOT_FOUND', `AutoRig draft not found: ${op.draftId}`);
        return { ok: true, data: { command: command.name, revision: current.revision, draft } };
      }
      const char = current.project.characters.find((c) => c.id === op.characterId);
      if (!char) return fail('NOT_FOUND', `Character not found: ${op.characterId}`);
      if (char.mode !== 'adaptive-parts') {
        return {
          ok: true,
          data: {
            command: command.name,
            revision: current.revision,
            characterId: char.id,
            mode: char.mode,
            bones: [],
            bitmapSkins: [],
            universalMotionMappings: [],
          },
        };
      }
      const slots = resolveCharacterSemanticBoneSlots(char);
      return {
        ok: true,
        data: {
          command: command.name,
          revision: current.revision,
          characterId: char.id,
          mode: char.mode,
          partCount: char.parts.length,
          bones: (char.bones ?? []).map((b) => ({
            id: b.id,
            name: b.name ?? null,
            parentBoneId: b.parentBoneId,
            partId: b.partId ?? null,
            semanticSlot: b.semanticSlot ?? slots.get(b.id)?.slot ?? null,
            rigMeta: b.rigMeta ?? null,
            restLocal: b.restLocal,
            length: b.length ?? null,
            minDeg: b.minDeg ?? null,
            maxDeg: b.maxDeg ?? null,
          })),
          bitmapSkins: (char.bitmapSkins ?? []).map((s) => ({
            id: s.id,
            partId: s.partId,
            mode: s.mode,
            vertexCount: s.vertices.length,
            triangleCount: s.triangles.length,
            bindBoneCount: s.bindBones.length,
            manualVertexCount: s.manualVertexIndices?.length ?? 0,
          })),
          hasBindPose: Boolean(char.bindPose && Object.keys(char.bindPose).length > 0),
          universalMotionMappings: char.universalMotionMappings ?? [],
        },
      };
    }

    if (command.name === 'character.autorig.prepare') {
      const op = command.operation;
      if (op.kind === 'parts') {
        const plan = planPartAutoRig(current.project, op.characterId, {
          ...(op.mode ? { mode: op.mode } : {}),
          ...(op.template ? { template: op.template } : {}),
          ...(op.facing ? { facing: op.facing } : {}),
          ...(op.partSlotOverrides ? { partSlotOverrides: op.partSlotOverrides } : {}),
        });
        return { ok: true, data: { command: command.name, revision: current.revision, plan } };
      }
      if (op.kind === 'loose-parts-layout') {
        const assets = op.assetIds.map((id) => {
          const asset = current.project.assets.find((a) => a.id === id && a.kind === 'image');
          if (!asset || asset.kind !== 'image') throw new Error(`找不到图片素材：${id}`);
          return { id: asset.id, name: asset.name, width: asset.width, height: asset.height };
        });
        const layout = suggestLoosePartsTemplateLayout(assets, {
          ...(op.template ? { template: op.template } : {}),
          ...(op.targetHeight !== undefined ? { targetHeight: op.targetHeight } : {}),
        });
        return { ok: true, data: { command: command.name, revision: current.revision, layout } };
      }
      if (!projectRoot) return fail('UNAVAILABLE', 'Project root path is unavailable.');
      const preparePayload = {
        projectRoot,
        project: current.project,
        sourceAssetId: op.sourceAssetId,
        ...(op.characterId ? { characterId: op.characterId } : {}),
        expectedRevision: current.revision,
        ...(op.personIndex !== undefined ? { personIndex: op.personIndex } : {}),
        ...(op.facing ? { facing: op.facing } : {}),
        ...(op.template ? { template: op.template } : {}),
        ...(op.alphaThreshold !== undefined ? { alphaThreshold: op.alphaThreshold } : {}),
        ...(op.backgroundTolerance !== undefined ? { backgroundTolerance: op.backgroundTolerance } : {}),
        ...(op.foregroundRect ? { foregroundRect: op.foregroundRect } : {}),
        ...(op.includeRects ? { includeRects: op.includeRects } : {}),
        ...(op.excludeRects ? { excludeRects: op.excludeRects } : {}),
        ...(op.includeSplitPreview !== undefined ? { includeSplitPreview: op.includeSplitPreview } : {}),
        ...(op.underlapRadiusPx !== undefined ? { underlapRadiusPx: op.underlapRadiusPx } : {}),
        ...(op.enableInpainting !== undefined ? { enableInpainting: op.enableInpainting } : {}),
      };
      const draft = op.asyncJob
        ? await window.pandaStage.autorig.startImageJob(preparePayload)
        : await window.pandaStage.autorig.prepareImage(preparePayload);
      return { ok: true, data: { command: command.name, revision: current.revision, draft } };
    }

    // Mutating commands enforce expectedRevision
    if (command.expectedRevision !== current.revision) {
      return fail('REVISION_CONFLICT', '工程已变更，请重新读取最新修订后再执行操作。');
    }

    if (command.name === 'character.autorig.edit') {
      const op = command.operation;
      if (op.kind === 'job-cancel') {
        const res = await window.pandaStage.autorig.cancelJob({ jobId: op.jobId });
        return { ok: true, data: { command: command.name, revision: current.revision, ...res } };
      }
      if (op.kind === 'job-retry') {
        const draft = await window.pandaStage.autorig.retryJob({ draftId: op.draftId, project: current.project });
        return { ok: true, data: { command: command.name, revision: current.revision, draft } };
      }
      if (op.kind === 'draft') {
        const draft = await window.pandaStage.autorig.editDraft({
          draftId: op.draftId,
          ...(op.personIndex !== undefined ? { personIndex: op.personIndex } : {}),
          ...(op.jointEdits ? { jointEdits: op.jointEdits } : {}),
          ...(op.recomputeSplit !== undefined ? { recomputeSplit: op.recomputeSplit } : {}),
          ...(op.underlapRadiusPx !== undefined ? { underlapRadiusPx: op.underlapRadiusPx } : {}),
          ...(op.enableInpainting !== undefined ? { enableInpainting: op.enableInpainting } : {}),
          ...(op.drawOrderOverrides ? { drawOrderOverrides: op.drawOrderOverrides } : {}),
          ...(op.maskOverrides ? { maskOverrides: op.maskOverrides } : {}),
          ...(op.regeneratePartSlot ? { regeneratePartSlot: op.regeneratePartSlot } : {}),
          ...(op.restorePartSlot ? { restorePartSlot: op.restorePartSlot } : {}),
        });
        return { ok: true, data: { command: command.name, revision: current.revision, draft } };
      }
      if (op.kind === 'bitmap-skin') {
        const change = editorProjectStore.editProjectWithResult((project) => ({
          project: bitmapSkinService.editSkin(project, op.characterId, op.partId, op.edit),
          label: '编辑位图蒙皮',
          value: { characterId: op.characterId, partId: op.partId, edit: op.edit.kind },
        }));
        return outcome(current.revision, { command: command.name, ...change.value });
      }
      if (op.kind === 'restore-bind-pose') {
        const change = editorProjectStore.editProjectWithResult((project) => ({
          project: bitmapSkinService.restoreBindPose(project, op.characterId, {
            ...(op.shotId ? { shotId: op.shotId } : {}),
            ...(op.layerId ? { layerId: op.layerId } : {}),
          }),
          label: '恢复绑定姿势',
          value: { characterId: op.characterId },
        }));
        return outcome(current.revision, { command: command.name, ...change.value });
      }
      // part-draw-order-key
      const change = editorProjectStore.editProjectWithResult((project) => {
        const shot = project.shots.find((s) => s.id === op.shotId);
        if (!shot) throw new Error('找不到目标镜头。');
        const nextEvents = [
          ...shot.timelineEvents.filter(
            (e) => !(e.type === 'character-part-order' && e.layerId === op.layerId && e.partId === op.partId && e.startMs === op.timeMs),
          ),
          {
            id: crypto.randomUUID(),
            layerId: op.layerId,
            type: 'character-part-order' as const,
            partId: op.partId,
            drawOrder: op.drawOrder,
            startMs: op.timeMs,
            endMs: op.timeMs,
          },
        ];
        const next = ProjectSchema.parse({
          ...project,
          updatedAt: new Date().toISOString(),
          shots: project.shots.map((s) => (s.id === op.shotId ? { ...s, timelineEvents: nextEvents } : s)),
        });
        return { project: next, label: '切换部件绘制层级', value: { shotId: op.shotId, layerId: op.layerId, partId: op.partId, timeMs: op.timeMs, drawOrder: op.drawOrder } };
      });
      return outcome(current.revision, { command: command.name, ...change.value });
    }

    if (command.name === 'character.autorig.apply') {
      const op = command.operation;
      if (op.kind === 'parts') {
        const change = editorProjectStore.editProjectWithResult((project) => {
          const plan = planPartAutoRig(project, op.characterId, {
            ...(op.mode ? { mode: op.mode } : {}),
            ...(op.template ? { template: op.template } : {}),
            ...(op.facing ? { facing: op.facing } : {}),
            ...(op.partSlotOverrides ? { partSlotOverrides: op.partSlotOverrides } : {}),
            ...(op.jointOverrides ? { jointOverrides: op.jointOverrides } : {}),
          });
          const applied = applyAutoRigPlan(project, op.characterId, plan.bones, {
            preserveExistingBindPose: op.mode !== 'rebind',
          });
          return {
            project: applied.project,
            label: '应用拆件自动绑定',
            value: {
              characterId: applied.characterId,
              boneIds: applied.boneIds,
              preservedBoneIds: applied.preservedBoneIds,
              createdBoneIds: applied.createdBoneIds,
              ambiguities: plan.ambiguities,
              warnings: plan.warnings,
            },
          };
        });
        return outcome(current.revision, { command: command.name, ...change.value });
      }
      if (op.kind === 'image-rig') {
        const startInstanceId = editorProjectStore.getProjectInstanceId();
        const startProjectId = current.project.id;
        const startRevision = current.revision;
        const applied = await window.pandaStage.autorig.applyImage({
          draftId: op.draftId,
          project: current.project,
          ...(op.characterName ? { characterName: op.characterName } : {}),
          ...(op.attachBitmapSkin !== undefined ? { attachBitmapSkin: op.attachBitmapSkin } : {}),
          ...(op.bitmapSkinMode ? { bitmapSkinMode: op.bitmapSkinMode } : {}),
          ...(op.mode ? { mode: op.mode } : {}),
          ...(op.operationId ? { operationId: op.operationId } : {}),
          ...(op.forceNew !== undefined ? { forceNew: op.forceNew } : {}),
        });
        // R001: Verify active project/instance/revision STILL matches after await!
        const live = editorProjectStore.getSnapshot();
        const liveInstanceId = editorProjectStore.getProjectInstanceId();
        if (!live || live.project.id !== startProjectId || liveInstanceId !== startInstanceId) {
          return fail('STALE_SESSION', '工程已在操作期间关闭或切换，未写入过期结果。');
        }
        if (live.revision !== startRevision) {
          return fail('REVISION_CONFLICT', '工程在自动绑定提交期间发生了变更，请重新读取最新修订后重试（草稿已保留）。');
        }
        if (applied.alreadyCommitted) {
          return {
            ok: true,
            data: {
              command: command.name,
              revision: live.revision,
              changed: false,
              alreadyCommitted: true,
              characterId: applied.characterId,
              primaryPartId: applied.primaryPartId,
              boneIds: applied.boneIds,
              ...(applied.skinId ? { skinId: applied.skinId } : {}),
            },
          };
        }
        // R015: Consume the EXACT single-allocated Character (with its exact primaryPartId,
        // boneIds, bindPose, and bitmapSkins) computed by Main — NEVER re-run applyAutoRigPlan
        // in Renderer and allocate duplicate UUIDs!
        const change = editorProjectStore.editProjectWithResult((latestProject) => {
          const targetUpdatedChar = applied.project.characters.find((c) => c.id === applied.characterId);
          if (!targetUpdatedChar) {
            throw new Error('未能定位自动绑定提交的目标角色记录。');
          }
          const existingChar = latestProject.characters.find((c) => c.id === applied.characterId);
          const createdVoice = applied.project.voiceProfiles.find(
            (vp) => vp.id === targetUpdatedChar.defaultVoiceProfileId,
          );
          const nextVoiceProfiles =
            createdVoice && !latestProject.voiceProfiles.some((vp) => vp.id === createdVoice.id)
              ? [...latestProject.voiceProfiles, createdVoice]
              : latestProject.voiceProfiles;
          const nextCharacters = existingChar
            ? latestProject.characters.map((c) => (c.id === applied.characterId ? targetUpdatedChar : c))
            : [...latestProject.characters, targetUpdatedChar];

          // When rebind pruned dangling actions on this character, mirror the pruned timeline events
          // on shots referencing this character while preserving all other shots/layers untouched.
          const validActionIds = new Set(
            targetUpdatedChar.mode === 'adaptive-parts'
              ? (targetUpdatedChar.actions ?? []).map((a) => a.id)
              : [],
          );
          const validBoneIds = new Set(
            targetUpdatedChar.mode === 'adaptive-parts'
              ? (targetUpdatedChar.bones ?? []).map((b) => b.id)
              : [],
          );
          const nextShots =
            applied.mode === 'rebind' && existingChar
              ? latestProject.shots.map((shot) => {
                  const charLayerIds = new Set(
                    shot.layers
                      .filter((l) => l.source.kind === 'character' && l.source.characterId === applied.characterId)
                      .map((l) => l.id),
                  );
                  if (charLayerIds.size === 0 || !shot.timelineEvents?.length) return shot;
                  const nextEvents = shot.timelineEvents.flatMap((ev) => {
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
                  return { ...shot, timelineEvents: nextEvents };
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
            value: {
              characterId: applied.characterId,
              primaryPartId: applied.primaryPartId,
              boneIds: applied.boneIds,
              ...(applied.skinId ? { skinId: applied.skinId } : {}),
            },
          };
        });
        return outcome(startRevision, { command: command.name, ...change.value });
      }
      if (!projectRoot) return fail('UNAVAILABLE', 'Project root path is unavailable.');
      const openInstanceId = editorProjectStore.getProjectInstanceId();
      if (openInstanceId === null) return fail('UNAVAILABLE', 'No active project session instance.');
      if (op.kind === 'part-replace') {
        const lease = editorProjectStore.acquireProjectOperationLease({
          projectRoot,
          projectId: current.project.id,
          revision: current.revision,
          openInstanceId,
        });
        try {
          const replaced = await window.pandaStage.autorig.replaceSplitPart({
            draftId: op.draftId,
            projectRoot,
            project: current.project,
            baseRevision: lease.revision,
            openInstanceId: lease.openInstanceId,
            characterId: op.characterId,
            partId: op.partId,
            slot: op.slot,
            ...(op.operationId ? { operationId: op.operationId } : {}),
            ...(op.underlapRadiusPx !== undefined ? { underlapRadiusPx: op.underlapRadiusPx } : {}),
            ...(op.enableInpainting !== undefined ? { enableInpainting: op.enableInpainting } : {}),
            ...(op.maskOverrides ? { maskOverrides: op.maskOverrides } : {}),
            ...(op.restoreOriginal !== undefined ? { restoreOriginal: op.restoreOriginal } : {}),
          });
          if (!replaced.alreadyCommitted) {
            editorProjectStore.acceptSavedProjectCommand(lease, replaced.project, replaced.savedRevision, '单部件重生成与换源');
          }
          return outcome(current.revision, {
            command: command.name,
            characterId: replaced.characterId,
            partId: replaced.partId,
            newAssetId: replaced.newAssetId,
            ...(replaced.previousAssetId ? { previousAssetId: replaced.previousAssetId } : {}),
            slot: replaced.slot,
            inpaintedPixelCount: replaced.inpaintedPixelCount,
            savedRevision: replaced.savedRevision,
            ...(replaced.alreadyCommitted ? { alreadyCommitted: true } : {}),
          });
        } finally {
          editorProjectStore.releaseProjectOperationLease(lease);
        }
      }
      // R001 + R002 + R003: Single atomic disk + store transaction via ProjectOperationLease!
      const lease = editorProjectStore.acquireProjectOperationLease({
        projectRoot,
        projectId: current.project.id,
        revision: current.revision,
        openInstanceId,
      });
      try {
        const splitRes = await window.pandaStage.autorig.materializeSplit({
          draftId: op.draftId,
          projectRoot,
          project: current.project,
          baseRevision: lease.revision,
          openInstanceId: lease.openInstanceId,
          ...(op.operationId ? { operationId: op.operationId } : {}),
          ...(op.forceNew !== undefined ? { forceNew: op.forceNew } : {}),
          ...(op.characterName ? { characterName: op.characterName } : {}),
          ...(op.extractOnly !== undefined ? { extractOnly: op.extractOnly } : {}),
          ...(op.bindSkeleton !== undefined ? { bindSkeleton: op.bindSkeleton } : {}),
        });
        if (!splitRes.alreadyCommitted) {
          editorProjectStore.acceptSavedProjectCommand(
            lease,
            splitRes.project,
            splitRes.savedRevision,
            op.extractOnly ? '提取独立部件素材' : '应用自动拆件与骨骼绑定',
          );
        }
        return outcome(current.revision, {
          command: command.name,
          assetIds: splitRes.assetIds,
          savedRevision: splitRes.savedRevision,
          ...(splitRes.characterId ? { characterId: splitRes.characterId } : {}),
          ...(splitRes.boneIds ? { boneIds: splitRes.boneIds } : {}),
          ...(splitRes.alreadyCommitted ? { alreadyCommitted: true } : {}),
        });
      } finally {
        editorProjectStore.releaseProjectOperationLease(lease);
      }
    }

    if (command.name === 'character.skin.mesh.generate') {
      if (!projectRoot) return fail('UNAVAILABLE', 'Project root path is unavailable.');
      const startInstanceId = editorProjectStore.getProjectInstanceId();
      const startProjectId = current.project.id;
      const startRevision = current.revision;
      const res = await window.pandaStage.autorig.generateBitmapSkin({
        projectRoot,
        project: current.project,
        characterId: command.characterId,
        ...(command.partId ? { partId: command.partId } : {}),
        ...(command.mode ? { mode: command.mode } : {}),
        ...(command.gridSpacingPx !== undefined ? { gridSpacingPx: command.gridSpacingPx } : {}),
        ...(command.jointRefineRadiusPx !== undefined ? { jointRefineRadiusPx: command.jointRefineRadiusPx } : {}),
        ...(command.rigidBoneIds ? { rigidBoneIds: command.rigidBoneIds } : {}),
      });
      // R001: Verify active project/instance/revision STILL matches, then attach pure `skin` onto live project!
      const live = editorProjectStore.getSnapshot();
      const liveInstanceId = editorProjectStore.getProjectInstanceId();
      if (!live || live.project.id !== startProjectId || liveInstanceId !== startInstanceId) {
        return fail('STALE_SESSION', '工程已在生成蒙皮网格期间关闭或切换，未写入过期结果。');
      }
      if (live.revision !== startRevision) {
        return fail('REVISION_CONFLICT', '工程在生成蒙皮网格期间发生了变更，请重新读取最新修订后重试。');
      }
      const change = editorProjectStore.editProjectWithResult((latestProject) => ({
        project: bitmapSkinService.attachSkin(latestProject, command.characterId, res.skin),
        label: '生成位图蒙皮网格与权重',
        value: {
          characterId: command.characterId,
          skinId: res.skinId,
          partId: res.partId,
          vertexCount: res.vertexCount,
          triangleCount: res.triangleCount,
        },
      }));
      return outcome(startRevision, { command: command.name, ...change.value });
    }

    if (command.name === 'motion.universal.capture') {
      const change = editorProjectStore.editProjectWithResult((project) => {
        const res = captureUniversalMotion(project, {
          name: command.nameValue,
          ...(command.category ? { category: command.category } : {}),
          sourceCharacterId: command.sourceCharacterId,
          ...(command.sourceActionId ? { sourceActionId: command.sourceActionId } : {}),
          ...(command.shotId ? { shotId: command.shotId } : {}),
          ...(command.layerId ? { layerId: command.layerId } : {}),
          ...(command.startMs !== undefined ? { startMs: command.startMs } : {}),
          ...(command.endMs !== undefined ? { endMs: command.endMs } : {}),
          ...(command.defaultRootMotionMode ? { defaultRootMotionMode: command.defaultRootMotionMode } : {}),
        });
        return {
          project: res.project,
          label: '保存通用动作',
          value: {
            universalMotionId: res.motion.id,
            name: res.motion.name,
            durationMs: res.motion.durationMs,
            channelCount: res.motion.channels.length,
          },
        };
      });
      return outcome(current.revision, { command: command.name, ...change.value });
    }

    if (command.name === 'motion.universal.retarget.apply') {
      const change = editorProjectStore.editProjectWithResult((project) => {
        const res = applyUniversalMotionRetarget(project, command.universalMotionId, {
          shotId: command.shotId,
          layerId: command.layerId,
          startMs: command.startMs,
          ...(command.endMs !== undefined ? { endMs: command.endMs } : {}),
          ...(command.mirror !== undefined ? { mirror: command.mirror } : {}),
          ...(command.bodyMask !== undefined ? { bodyMask: command.bodyMask } : {}),
          ...(command.rootMotionMode !== undefined ? { rootMotionMode: command.rootMotionMode } : {}),
          ...(command.allowExaggeration !== undefined ? { allowExaggeration: command.allowExaggeration } : {}),
          ...(command.amplitudeScale !== undefined ? { amplitudeScale: command.amplitudeScale } : {}),
          ...(command.playbackRate !== undefined ? { playbackRate: command.playbackRate } : {}),
          ...(command.loop !== undefined ? { loop: command.loop } : {}),
          ...(command.priority !== undefined ? { priority: command.priority } : {}),
          ...(command.weight !== undefined ? { weight: command.weight } : {}),
          ...(command.blendMode !== undefined ? { blendMode: command.blendMode } : {}),
          ...(command.fadeInMs !== undefined ? { fadeInMs: command.fadeInMs } : {}),
          ...(command.fadeOutMs !== undefined ? { fadeOutMs: command.fadeOutMs } : {}),
          ...(command.bakeToKeyframes !== undefined ? { bakeToKeyframes: command.bakeToKeyframes } : {}),
          ...(command.stabilizeFeet !== undefined ? { stabilizeFeet: command.stabilizeFeet } : {}),
          ...(command.rules ? { rules: command.rules } : {}),
        });
        return {
          project: res.project,
          label: command.bakeToKeyframes ? '关键帧化通用动作' : '应用通用动作重定向',
          value: {
            ...(res.actionId ? { actionId: res.actionId } : {}),
            ...(res.eventId ? { eventId: res.eventId } : {}),
            ...(res.bakedKeyframeCount !== undefined ? { bakedKeyframeCount: res.bakedKeyframeCount } : {}),
            matchedSlots: res.plan.matchedSlots,
            skippedSlots: res.plan.skippedSlots,
            warnings: res.plan.warnings,
          },
        };
      });
      return outcome(current.revision, { command: command.name, ...change.value });
    }

    if (command.name === 'motion.universal.batch') {
      const change = editorProjectStore.editProjectWithResult((project: Project) => {
        const res = batchRetargetUniversalMotion(
          project,
          command.universalMotionId,
          command.targets.map((t) => ({
            characterId: t.characterId,
            ...(t.shotId ? { shotId: t.shotId } : {}),
            ...(t.layerId ? { layerId: t.layerId } : {}),
            ...(t.startMs !== undefined ? { startMs: t.startMs } : {}),
            options: {
              ...(t.mirror !== undefined ? { mirror: t.mirror } : {}),
              ...(t.bodyMask !== undefined ? { bodyMask: t.bodyMask } : {}),
              ...(t.rootMotionMode !== undefined ? { rootMotionMode: t.rootMotionMode } : {}),
              ...(t.allowExaggeration !== undefined ? { allowExaggeration: t.allowExaggeration } : {}),
              ...(t.amplitudeScale !== undefined ? { amplitudeScale: t.amplitudeScale } : {}),
            },
          })),
        );
        return {
          project: res.project,
          label: '批量重定向通用动作',
          value: {
            universalMotionId: command.universalMotionId,
            completedCount: res.results.filter((r) => r.status === 'completed').length,
            failedCount: res.results.filter((r) => r.status === 'failed').length,
            results: res.results,
          },
        };
      });
      return outcome(current.revision, { command: command.name, ...change.value });
    }

    // motion.universal.delete
    const change = editorProjectStore.editProjectWithResult((project) => ({
      project: deleteUniversalMotion(project, command.universalMotionId),
      label: '删除通用动作',
      value: { universalMotionId: command.universalMotionId },
    }));
    return outcome(current.revision, { command: command.name, ...change.value });
  } catch (error) {
    return fail('COMMAND_FAILED', error instanceof Error ? error.message : String(error));
  }
}
