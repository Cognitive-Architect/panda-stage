import {
  collectProjectResourceClosure,
  applyRippleRangeEdit,
  applyBatchKeyframeValueEdit,
  applyGroupSpatialTransform,
  applyTimelinePatternFill,
  createRuleBasedActionLoop,
  expandRuleBasedActionLoop,
  stretchTimelineRange,
  upsertCharacterController,
  upsertCharacterSkin,
  applyScopedBatchPropertyEdit,
  assignCharacterSkinToTargets,
  bakeControllerRangeToKeyframes,
  createShotFromSharedScene,
  deleteSharedScene,
  detachShotFromSharedScene,
  extractSharedSceneFromShot,
  linkExistingShotToSharedScene,
  removeProjectRule,
  replaceAudioAssetInPlace,
  replaceCharacterDefinitionInPlace,
  replaceLayerSourceInPlace,
  resizeShotDurationNonDestructive,
  restoreParkedRigDataOnCharacter,
  restoreSharedSceneCameraInheritance,
  restoreSharedSceneInheritance,
  rippleAdjustDialogueDuration,
  setLayerControllerKey,
  setLayerControllerValue,
  transformScopedActionPresetBatch,
  updateProjectDefaults,
  updateSharedSceneDefaultCamera,
  updateSharedSceneMember,
  upsertCharacterSkinEvent,
  upsertProjectRule,
  type Project,
} from '../../domain';
import { previewSharedDoorContinuation, previewSharedScenePush } from '../../domain/services/SharedSceneContinuityService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

export type DesktopProjectAuthoringCommand = Extract<
  DesktopAutomationRendererRequest['command'],
  {
    name:
      | 'c02.batch'
      | 'c02.config'
      | 'c02.shared-scene'
      | 'c02.timeline'
      | 'c02.controller'
      | 'c02.skin';
  }
>;

/**
 * R008 (Q84): Shared Animator command executor that calls the EXACT same C02
 * formal domain services used by the GUI, inside `editorProjectStore.editProjectWithResult`.
 */
export function applyDesktopProjectAuthoringCommand(
  project: Project,
  command: DesktopProjectAuthoringCommand,
  assertAssetAvailable: (id: string) => void,
): { readonly project: Project; readonly label: string; readonly value: Record<string, unknown> } {
  if (command.name === 'c02.batch') {
    const op = command.operation;
    if (op.kind === 'group-transform') {
      const { project: next, ...receipt } = applyGroupSpatialTransform(project, op.transform);
      return { project: next, label: '整体变换选区', value: { kind: op.kind, ...receipt } };
    }
    if (op.kind === 'key-values') {
      if (op.keys.some(key => key.domain === 'shot' && key.target.layerId !== key.layerId)) {
        throw new Error('关键帧目标与图层身份不匹配。');
      }
      const { project: next, editedCount } = applyBatchKeyframeValueEdit(project, op.keys, op.mode, op.value);
      return { project: next, label: '批量调整关键帧值', value: { kind: op.kind, editedCount } };
    }
    if (op.kind === 'scoped-property') {
      const res = applyScopedBatchPropertyEdit(project, op.targets, op.patch);
      return {
        project: res.project,
        label: '批量修改图层属性',
        value: { kind: op.kind, appliedCount: res.applied.length, skipped: res.skipped },
      };
    }
    if (op.kind === 'replace-layer-source') {
      const dependency = op.replacement.kind === 'animation'
        ? collectProjectResourceClosure(project, [{ kind: 'animation', id: op.replacement.animationId }])
        : { assetIds: [op.replacement.assetId], issues: [] };
      if (dependency.issues.length) throw new Error(dependency.issues.join('；'));
      dependency.assetIds.forEach(assertAssetAvailable);
      const res = replaceLayerSourceInPlace(project, op.targets, op.replacement, {
        sizeAdaptation: op.sizeAdaptation,
      });
      const applied = res.applied.map(({ shotId, layerId }) => {
        const find = (p: Project) => p.shots.find(shot => shot.id === shotId)!.layers.find(layer => layer.id === layerId)!;
        const before = find(project);
        const after = find(res.project);
        return { shotId, layerId, previous: before.source, source: after.source,
          previousRange: before.animationSourceRange, range: after.animationSourceRange,
          scaleX: after.scaleX, scaleY: after.scaleY,
          transformOverridesChanged: JSON.stringify(before.flaGraphicInstanceTransformOverrides) !==
            JSON.stringify(after.flaGraphicInstanceTransformOverrides) };
      });
      return {
        project: res.project,
        label: '原位替换图层素材源',
        value: { kind: op.kind, appliedCount: applied.length, applied, skipped: res.skipped, dependencyAssetIds: dependency.assetIds },
      };
    }
    if (op.kind === 'replace-audio-source') {
      assertAssetAvailable(op.replacementAssetId);
      const res = replaceAudioAssetInPlace(project, op.targets, op.replacementAssetId);
      return {
        project: res.project,
        label: '原位替换音频素材源',
        value: { kind: op.kind, appliedCount: res.applied.length, skipped: res.skipped },
      };
    }
    const res = transformScopedActionPresetBatch(project, {
      targets: op.targets,
      presetId: op.presetId,
      params: op.params,
      staggerMs: op.staggerMs,
    });
    if (!res.ok) throw new Error(res.errors.join('；'));
    return {
      project: res.project,
      label: res.label,
      value: {
        kind: op.kind,
        appliedCount: res.appliedTargets.length,
        eventIds: res.eventIds,
        skipped: res.skipped,
        failedShots: res.failedShots,
      },
    };
  }

  if (command.name === 'c02.config') {
    const op = command.operation;
    if (op.kind === 'update-defaults') {
      return {
        project: updateProjectDefaults(project, op.patch),
        label: '更新工程默认值',
        value: { kind: op.kind },
      };
    }
    if (op.kind === 'upsert-rule') {
      return {
        project: upsertProjectRule(project, op.rule),
        label: '更新工程规则',
        value: { kind: op.kind, ruleId: op.rule.id },
      };
    }
    return {
      project: removeProjectRule(project, op.ruleId),
      label: '删除工程规则',
      value: { kind: op.kind, ruleId: op.ruleId },
    };
  }

  if (command.name === 'c02.shared-scene') {
    const op = command.operation;
    if (op.kind === 'extract') {
      const res = extractSharedSceneFromShot(project, op.shotId, {
        name: op.name,
        layerIds: op.layerIds,
        includeDefaultCamera: op.includeDefaultCamera,
        linkSourceShot: op.linkSourceShot,
      });
      return {
        project: res.project,
        label: '提取共享布景',
        value: { kind: op.kind, sharedSceneId: res.sharedScene.id },
      };
    }
    if (op.kind === 'create-shot') {
      const res = createShotFromSharedScene(project, op.sharedSceneId, {
        name: op.name,
        durationMs: op.durationMs,
      });
      return {
        project: res.project,
        label: '基于共享布景创建镜头',
        value: { kind: op.kind, shotId: res.shot.id },
      };
    }
    if (op.kind === 'link') {
      return {
        project: linkExistingShotToSharedScene(project, op.shotId, op.sharedSceneId, op.memberMapping),
        label: '关联共享布景',
        value: { kind: op.kind, shotId: op.shotId, sharedSceneId: op.sharedSceneId },
      };
    }
    if (op.kind === 'update-member') {
      const res = updateSharedSceneMember(project, op.sharedSceneId, op.memberId, op.patch);
      return {
        project: res.project,
        label: '修改共享布景成员',
        value: { kind: op.kind, affectedShotIds: res.affectedShotIds },
      };
    }
    if (op.kind === 'update-camera') {
      const res = updateSharedSceneDefaultCamera(project, op.sharedSceneId, op.defaultCamera);
      return {
        project: res.project,
        label: '更新共享布景默认相机',
        value: { kind: op.kind, affectedShotIds: res.affectedShotIds },
      };
    }
    if (op.kind === 'pull') {
      return {
        project: restoreSharedSceneInheritance(project, op.shotId, op.memberId, op.groups),
        label: '恢复共享布景继承',
        value: { kind: op.kind, shotId: op.shotId, memberId: op.memberId },
      };
    }
    if (op.kind === 'pull-camera') {
      return {
        project: restoreSharedSceneCameraInheritance(project, op.shotId),
        label: '恢复共享布景相机继承',
        value: { kind: op.kind, shotId: op.shotId },
      };
    }
    if (op.kind === 'push') {
      const res = previewSharedScenePush(project, op.shotId, op.memberId, op.groups);
      return {
        project: res.project,
        label: '回推局部修改到共享布景',
        value: { kind: op.kind, affectedShotIds: res.affected.map(row => row.shotId) },
      };
    }
    if (op.kind === 'carry-door') {
      const res = previewSharedDoorContinuation(project, op, op.hingeMarkId);
      return { project: res.project, label: '延续共享门局部姿态', value: { kind: op.kind, before: res.before, after: res.after } };
    }
    if (op.kind === 'detach') {
      return {
        project: detachShotFromSharedScene(project, op.shotId),
        label: '无损脱离共享布景',
        value: { kind: op.kind, shotId: op.shotId },
      };
    }
    const res = deleteSharedScene(project, op.sharedSceneId);
    return {
      project: res.project,
      label: '删除共享布景',
      value: { kind: op.kind, affectedShotIds: res.affectedShotIds },
    };
  }

  if (command.name === 'c02.timeline') {
    const op = command.operation;
    if (op.kind === 'ripple') {
      const res = applyRippleRangeEdit(project, {
        shotId: op.shotId,
        action: op.action,
        startMs: op.startMs,
        durationMs: op.durationMs,
        protectBgm: op.protectBgm,
      });
      return {
        project: res.project,
        label: '时间轴波纹编辑',
        value: {
          kind: op.kind,
          movedEventIds: res.movedEventIds,
          movedDialogueIds: res.movedDialogueIds,
          protectedBgmIds: res.protectedBgmIds,
        },
      };
    }
    if (op.kind === 'ripple-dialogue') {
      const res = rippleAdjustDialogueDuration(project, {
        shotId: op.shotId,
        dialogueId: op.dialogueId,
        newEndMs: op.newEndMs,
        rippleSubsequent: op.rippleSubsequent,
        protectBgm: op.protectBgm,
      });
      return {
        project: res.project,
        label: '对白改时波纹联动',
        value: { kind: op.kind, deltaMs: res.deltaMs, protectedBgmIds: res.protectedBgmIds },
      };
    }
    if (op.kind === 'fill-pattern') {
      const { project: next, ...receipt } = applyTimelinePatternFill(project, op);
      return { project: next, label: '时间轴规律填充', value: { kind: op.kind, ...receipt } };
    }
    if (op.kind === 'stretch') {
      const { project: next, ...receipt } = stretchTimelineRange(project, op);
      return { project: next, label: '时间轴区间伸缩', value: { kind: op.kind, ...receipt } };
    }
    if (op.kind === 'create-loop') {
      const { project: next, ...receipt } = createRuleBasedActionLoop(project, op);
      return { project: next, label: '创建规则动作循环', value: { kind: op.kind, ...receipt } };
    }
    if (op.kind === 'expand-loop') {
      const { project: next, ...receipt } = expandRuleBasedActionLoop(project, op.shotId, op.eventId, op.cycleDurationMs);
      return { project: next, label: '展开动作循环', value: { kind: op.kind, ...receipt } };
    }
    const res = resizeShotDurationNonDestructive(project, op.shotId, op.durationMs);
    return {
      project: res.project,
      label: '非破坏调整镜头时长',
      value: {
        kind: op.kind,
        retainedCount: res.retainedCount,
        restoredCount: res.restoredCount,
        restoreConflicts: res.restoreConflicts,
      },
    };
  }

  if (command.name === 'c02.controller') {
    const op = command.operation;
    if (op.kind === 'upsert-definition') {
      return { project: upsertCharacterController(project, op.characterId, op.definition), label: '保存控制器定义',
        value: { kind: op.kind, controllerId: op.definition.id } };
    }
    if (op.kind === 'set-value') {
      return {
        project: setLayerControllerValue(project, op.shotId, op.layerId, op.controllerId, {
          x: op.x,
          ...(op.y !== undefined ? { y: op.y } : {}),
        }),
        label: '调节控制器数值',
        value: { kind: op.kind, controllerId: op.controllerId },
      };
    }
    if (op.kind === 'set-key') {
      return {
        project: setLayerControllerKey(
          project,
          op.shotId,
          op.layerId,
          op.controllerId,
          op.axis,
          op.timeMs,
          op.value,
        ),
        label: '记录控制器关键帧',
        value: { kind: op.kind, controllerId: op.controllerId, timeMs: op.timeMs },
      };
    }
    const res = bakeControllerRangeToKeyframes(
      project,
      op.shotId,
      op.layerId,
      op.controllerId,
      op.startMs,
      op.endMs,
    );
    return {
      project: res.project,
      label: '局部展开控制器关键帧',
      value: { kind: op.kind, bakedKeyCount: res.bakedKeyCount },
    };
  }

  // c02.skin
  const op = command.operation;
  if (op.kind === 'upsert') {
    return { project: upsertCharacterSkin(project, op.characterId, op.skin, { setAsDefault: op.setAsDefault }),
      label: '保存具名皮肤', value: { kind: op.kind, skinId: op.skin.id } };
  }
  if (op.kind === 'assign') {
    const res = assignCharacterSkinToTargets(project, op.targets, op.skinId);
    return {
      project: res.project,
      label: '切换角色实例皮肤',
      value: { kind: op.kind, appliedCount: res.applied.length, skipped: res.skipped },
    };
  }
  if (op.kind === 'event') {
    const res = upsertCharacterSkinEvent(project, op.shotId, op.layerId, op.timeMs, op.skinId);
    return {
      project: res.project,
      label: '安排时间轴换肤事件',
      value: { kind: op.kind, eventId: res.eventId },
    };
  }
  if (op.kind === 'replace-character') {
    const res = replaceCharacterDefinitionInPlace(project, {
      shotId: op.shotId,
      layerId: op.layerId,
      targetCharacterId: op.targetCharacterId,
      migrateDialogues: op.migrateDialogues,
      targetOverrides: op.targetOverrides,
    });
    return {
      project: res.project,
      label: '原地替换角色定义',
      value: {
        kind: op.kind,
        compatibility: res.compatibility.grade,
        migratedTrackCount: res.migratedTrackCount,
        parkedTrackCount: res.parkedTrackCount,
        migratedDialogueIds: res.migratedDialogueIds,
        mixedAxisSegments: res.mixedAxisSegments,
      },
    };
  }
  const res = restoreParkedRigDataOnCharacter(project, op.shotId, op.layerId);
  return {
    project: res.project,
    label: '恢复待恢复角色数据',
    value: {
      kind: op.kind,
      restoredCount: res.restoredCount,
      remainingBacklogCount: res.remainingBacklogCount,
    },
  };
}
