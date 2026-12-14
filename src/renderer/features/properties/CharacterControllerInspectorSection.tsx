import { useState } from 'react';
import {
  bakeControllerRangeToKeyframes,
  createControllerFromBodyPoses,
  listCompatibleBuiltinControllers,
  setLayerControllerKey,
  setLayerControllerValue,
  upsertCharacterController,
  type AdaptivePartsCharacter,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

export interface CharacterControllerInspectorSectionProps {
  readonly project: Project;
  readonly shot: Shot;
  readonly layerId: string | null;
  readonly currentTimeMs: number;
  readonly disabled?: boolean;
}

/**
 * R006 (Q57–Q66 / U13–U15): Formal inspector controls for Adaptive Parts Character
 * Creative Controllers (create from poses / builtin templates, live 1D/2D value editing,
 * keyframe authoring at playhead, and single-undo local range Bake).
 */
export function CharacterControllerInspectorSection({
  project,
  shot,
  layerId,
  currentTimeMs,
  disabled = false,
}: CharacterControllerInspectorSectionProps): React.JSX.Element | null {
  const [poseX, setPoseX] = useState('');
  const [poseY, setPoseY] = useState('');
  const [status, setStatus] = useState('');
  const [bakeEndMsInput, setBakeEndMsInput] = useState<string>('1000');

  const layer = layerId ? shot.layers.find((candidate) => candidate.id === layerId) : undefined;
  if (!layer || layer.source.kind !== 'character') return null;

  const character = project.characters.find(
    (candidate): candidate is AdaptivePartsCharacter =>
      candidate.id === (layer.source as { characterId: string }).characterId &&
      candidate.mode === 'adaptive-parts',
  );
  if (!character) return null;

  const controllers = character.controllers ?? [];
  const builtins = listCompatibleBuiltinControllers(character);
  const bodyPoses = character.bodyPoses ?? [];
  const locked = disabled || layer.locked;

  const commit = (label: string, run: () => { project: Project; message: string }) => {
    if (locked) return;
    try {
      const outcome = run();
      if (outcome.project !== project) {
        editorProjectStore.updateProject(outcome.project, label);
      }
      setStatus(outcome.message);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '控制器操作失败。');
    }
  };

  return (
    <section
      className="character-controller-inspector"
      aria-label="参数化控制器"
      data-testid="character-controller-inspector"
    >
      <div className="character-controller-header">
        <strong>参数化控制器</strong>
        <span>{controllers.length} 个控制器</span>
      </div>

      <div className="character-controller-create-row">
        {bodyPoses.length >= 2 ? (
          <Button
            type="button"
            variant="secondary"
            disabled={locked}
            data-testid="controller-create-from-poses"
            onClick={() =>
              commit('从身体姿态创建控制器', () => {
                const res = createControllerFromBodyPoses(project, character.id, {
                  name: `${character.name} 姿态滑块`,
                  dimension: '1d',
                  poseBindings: [
                    { bodyPoseId: bodyPoses[0]!.id, x: 0 },
                    { bodyPoseId: bodyPoses[1]!.id, x: 1 },
                  ],
                });
                return {
                  project: res.project,
                  message: `已创建控制器「${res.controller.name}」。`,
                };
              })
            }
          >
            从姿态生成 1D 控制器
          </Button>
        ) : null}
        {bodyPoses.length >= 3 ? (
          <details key={character.id}>
            <summary>从姿态生成 2D 控制器</summary>
            <label>X 轴姿态 <select value={bodyPoses.some(pose => pose.id === poseX) ? poseX : bodyPoses[1]!.id}
              onChange={event => setPoseX(event.target.value)} disabled={locked}>
              {bodyPoses.slice(1).map(pose => <option key={pose.id} value={pose.id}>{pose.name}</option>)}
            </select></label>
            <label>Y 轴姿态 <select value={bodyPoses.some(pose => pose.id === poseY) ? poseY : bodyPoses[2]!.id}
              onChange={event => setPoseY(event.target.value)} disabled={locked}>
              {bodyPoses.slice(1).map(pose => <option key={pose.id} value={pose.id}>{pose.name}</option>)}
            </select></label>
            <Button type="button" variant="secondary" disabled={locked} onClick={() => commit('从身体姿态创建二维控制器', () => {
              const x = bodyPoses.slice(1).find(pose => pose.id === poseX) ?? bodyPoses[1]!;
              const y = bodyPoses.slice(1).find(pose => pose.id === poseY) ?? bodyPoses[2]!;
              if (x.id === y.id) throw new Error('请为 X 轴和 Y 轴选择不同姿态。');
              const res = createControllerFromBodyPoses(project, character.id, {
                name: `${character.name} 姿态摇杆`, dimension: '2d',
                poseBindings: [{ bodyPoseId: bodyPoses[0]!.id, x: 0, y: 0 },
                  { bodyPoseId: x.id, x: 1, y: 0 }, { bodyPoseId: y.id, x: 0, y: 1 }],
              });
              return { project: res.project, message: `已创建「${res.controller.name}」。` };
            })}>创建</Button>
          </details>
        ) : null}
        {builtins.length > 0 && !controllers.some((c) => c.builtinKind === builtins[0]!.builtinKind) ? (
          <Button
            type="button"
            variant="secondary"
            disabled={locked}
            data-testid="controller-add-builtin"
            onClick={() => {
              const s = builtins[0]!;
              const newId = globalThis.crypto.randomUUID();
              const isExpr = s.builtinKind === 'expression-dial';
              const samples = isExpr
                ? s.targetIds.map((exprId, idx) => ({
                    id: globalThis.crypto.randomUUID(),
                    x: s.targetIds.length > 1 ? idx / (s.targetIds.length - 1) : 0,
                    expressionId: exprId,
                  }))
                : [
                    {
                      id: globalThis.crypto.randomUUID(),
                      x: -1,
                      bones: Object.fromEntries(
                        s.targetIds.map((boneId) => [boneId, { offsetX: 0, offsetY: 0, rotationDeg: -30, scaleX: 1, scaleY: 1 }]),
                      ),
                    },
                    {
                      id: globalThis.crypto.randomUUID(),
                      x: 1,
                      bones: Object.fromEntries(
                        s.targetIds.map((boneId) => [boneId, { offsetX: 0, offsetY: 0, rotationDeg: 30, scaleX: 1, scaleY: 1 }]),
                      ),
                    },
                  ];
              commit(`启用内置控制器：${s.label}`, () => ({
                project: upsertCharacterController(project, character.id, {
                  id: newId,
                  name: s.label,
                  builtinKind: s.builtinKind,
                  dimension: s.dimension,
                  xRange: { min: isExpr ? 0 : -1, max: 1, defaultValue: 0 },
                  samples,
                  priority: controllers.length,
                }),
                message: `已启用内置控制器「${s.label}」。`,
              }));
            }}
          >
            启用「{builtins[0]!.label}」
          </Button>
        ) : null}
      </div>

      {controllers.map((controller) => {
        const currentVal = layer.controllerValues?.[controller.id] ?? {
          x: controller.xRange.defaultValue,
          ...(controller.yRange !== undefined ? { y: controller.yRange.defaultValue } : {}),
        };
        const minX = controller.xRange.min;
        const maxX = controller.xRange.max;
        return (
          <div
            key={controller.id}
            className="character-controller-row"
            data-testid={`controller-row-${controller.id}`}
          >
            <label>
              <span>{controller.name}</span>
              <input
                type="range"
                min={minX}
                max={maxX}
                step={0.05}
                disabled={locked}
                data-testid={`controller-slider-x-${controller.id}`}
                value={currentVal.x}
                onChange={(event) => {
                  const nextX = Number(event.target.value);
                  commit(`调整控制器：${controller.name}`, () => ({
                    project: setLayerControllerValue(
                      project,
                      shot.id,
                      layer.id,
                      controller.id,
                      { ...currentVal, x: nextX },
                    ),
                    message: `${controller.name} X=${nextX.toFixed(2)}`,
                  }));
                }}
              />
            </label>
            {controller.dimension === '2d' && controller.yRange ? (
              <label>
                <span>Y</span>
                <input
                  type="range"
                  min={controller.yRange.min}
                  max={controller.yRange.max}
                  step={0.05}
                  disabled={locked}
                  data-testid={`controller-slider-y-${controller.id}`}
                  value={currentVal.y ?? controller.yRange.defaultValue}
                  onChange={(event) => {
                    const nextY = Number(event.target.value);
                    commit(`调整控制器 Y：${controller.name}`, () => ({
                      project: setLayerControllerValue(
                        project,
                        shot.id,
                        layer.id,
                        controller.id,
                        { ...currentVal, y: nextY },
                      ),
                      message: `${controller.name} Y=${nextY.toFixed(2)}`,
                    }));
                  }}
                />
              </label>
            ) : null}
            <div className="character-controller-actions">
              <Button
                type="button"
                variant="secondary"
                disabled={locked}
                data-testid={`controller-key-${controller.id}`}
                onClick={() =>
                  commit(`记录控制器关键帧：${controller.name}`, () => ({
                    project: setLayerControllerKey(
                      project,
                      shot.id,
                      layer.id,
                      controller.id,
                      'x',
                      currentTimeMs,
                      currentVal.x,
                    ),
                    message: `已在 ${currentTimeMs}ms 记录「${controller.name}」关键帧。`,
                  }))
                }
              >
                打关键帧
              </Button>
              <input
                type="number"
                min={currentTimeMs + 42}
                max={shot.durationMs}
                step={100}
                aria-label="展开结束时间(ms)"
                data-testid={`controller-bake-end-${controller.id}`}
                value={bakeEndMsInput}
                disabled={locked}
                onChange={(event) => setBakeEndMsInput(event.target.value)}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={locked}
                data-testid={`controller-bake-${controller.id}`}
                onClick={() => {
                  const targetEnd = Math.min(
                    shot.durationMs,
                    Math.max(currentTimeMs + 42, Number(bakeEndMsInput) || shot.durationMs),
                  );
                  commit(`局部展开控制器：${controller.name}`, () => {
                    const baked = bakeControllerRangeToKeyframes(
                      project,
                      shot.id,
                      layer.id,
                      controller.id,
                      currentTimeMs,
                      targetEnd,
                    );
                    return {
                      project: baked.project,
                      message: `已将 [${currentTimeMs}ms, ${targetEnd}ms] 展开为 ${baked.bakedKeyCount} 个普通关键帧（区间外保持控制器驱动）。`,
                    };
                  });
                }}
              >
                局部 Bake
              </Button>
            </div>
          </div>
        );
      })}

      {status ? (
        <output className="character-controller-status" data-testid="character-controller-status">
          {status}
        </output>
      ) : null}
    </section>
  );
}
