import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  ChevronRight,
  Layers,
  Repeat,
  Sparkles,
  Spline,
  UserRound,
  Wand2,
  type LucideIcon,
} from 'lucide-react';
import {
  characterFaceAndMouthPartIds,
  resolveCharacterArmChains,
  resolveCharacterBoneTree,
  type Layer,
  type Shot,
} from '../../../domain';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { CharacterArmChainControl } from './CharacterArmChainControl';
import type { KneePoseHandoff } from './KneeAuditionControl';
import { CharacterBodyPoseControl } from './CharacterBodyPoseControl';
import { CharacterMotionMappingControl } from './CharacterMotionMappingControl';
import { CharacterMotionTemplateControl } from './CharacterMotionTemplateControl';
import { CharacterVectorSkinControl } from './CharacterVectorSkinControl';
import { CharacterAutoRigControl } from './CharacterAutoRigControl';
import { UniversalMotionControl } from './UniversalMotionControl';

export type CharacterToolTaskId =
  | 'autorig'
  | 'universal-motion'
  | 'templates'
  | 'body-pose'
  | 'motion-mapping'
  | 'arm-chain'
  | 'vector-skin';

interface CharacterToolEntry {
  id: CharacterToolTaskId;
  label: string;
  spaceLabel: string;
  icon: LucideIcon;
  summary?: string;
}

interface CharacterProfessionalToolsProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  docked: boolean;
  suspended: boolean;
  /** Definition authoring has a separate, explicit professional assembly entry. */
  scopedInstance?: boolean;
  kneePoseHandoff?: KneePoseHandoff;
  onConsumeKneePoseHandoff?: () => void;
}

export function CharacterProfessionalTools({
  snapshot, shot, layer, docked, suspended, scopedInstance = false, kneePoseHandoff, onConsumeKneePoseHandoff,
}: CharacterProfessionalToolsProps): React.JSX.Element | null {
  const [activeTask, setActiveTask] = useState<CharacterToolTaskId | null>(null);
  const [visitedTasks, setVisitedTasks] = useState<readonly CharacterToolTaskId[]>([]);
  const launcherRefs = useRef<Partial<Record<CharacterToolTaskId, HTMLButtonElement | null>>>({});
  const lastExitedTask = useRef<CharacterToolTaskId | null>(null);

  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(({ id }) => id === characterId);

  const entries: CharacterToolEntry[] = [];
  if (character) {
    if (!scopedInstance && character.mode !== 'composite') {
      const rigBoneCount = character.mode === 'adaptive-parts' ? (character.bones?.length ?? 0) : 0;
      entries.push({
        id: 'autorig',
        label: '自动骨骼绑定',
        spaceLabel: '专业装配',
        icon: Wand2,
        summary: rigBoneCount > 0 ? `${rigBoneCount} 骨` : undefined,
      });
    }
    if (character.mode === 'adaptive-parts' && (character.bones?.length ?? 0) > 0) {
      entries.push({
        id: 'universal-motion',
        label: '通用动作重定向',
        spaceLabel: '任务子面板',
        icon: Repeat,
      });
    }
    entries.push({
      id: 'templates',
      label: '动作模板',
      spaceLabel: '任务子面板',
      icon: Sparkles,
    });
    if (character.mode === 'adaptive-parts') {
      const poseCount = character.bodyPoses?.length ?? 0;
      entries.push({
        id: 'body-pose',
        label: '身体姿势',
        spaceLabel: '任务子面板',
        icon: UserRound,
        summary: poseCount > 0 ? `${poseCount} 个` : undefined,
      });
      const hasMappingSource = snapshot.project.characters.some((candidate) =>
        candidate.mode === 'adaptive-parts' &&
        candidate.id !== character.id &&
        (candidate.actions ?? []).some((action) => 'kind' in action),
      );
      if (hasMappingSource) {
        entries.push({
          id: 'motion-mapping',
          label: '跨角色动作',
          spaceLabel: '任务子面板',
          icon: ArrowLeftRight,
        });
      }
      const chains = resolveCharacterArmChains(character);
      const protectedIds = characterFaceAndMouthPartIds(character);
      const chainableParts = character.parts.filter(
        (part) => part.visible && !protectedIds.has(part.partId),
      );
      if (!scopedInstance && (chains.length > 0 || chainableParts.length >= 2)) {
        entries.push({
          id: 'arm-chain',
          label: '骨链装配',
          spaceLabel: '专业装配',
          icon: Spline,
          summary: chains.length > 0 ? `${chains.length} 条` : undefined,
        });
      }
      const hasFlaPart = character.parts.some((part) => part.visualSource?.kind === 'fla-graphic');
      const boneTree = resolveCharacterBoneTree(character);
      const boneCount = boneTree.ok ? boneTree.order.length : 0;
      const skinCount = character.vectorSkins?.length ?? 0;
      if (!scopedInstance && hasFlaPart && (boneCount >= 2 || skinCount > 0)) {
        entries.push({
          id: 'vector-skin',
          label: '矢量蒙皮',
          spaceLabel: '专业装配',
          icon: Layers,
          summary: skinCount > 0 ? `${skinCount} 个` : undefined,
        });
      }
    }
  }

  const resolvedActiveTask = activeTask && entries.some((entry) => entry.id === activeTask)
    ? activeTask
    : null;

  useEffect(() => {
    if (activeTask && !resolvedActiveTask) {
      setActiveTask(null);
    }
  }, [activeTask, resolvedActiveTask]);

  useEffect(() => {
    if (resolvedActiveTask !== null || !lastExitedTask.current) return;
    const focusTarget = launcherRefs.current[lastExitedTask.current];
    lastExitedTask.current = null;
    focusTarget?.focus();
  }, [resolvedActiveTask]);

  const openTask = useCallback((taskId: CharacterToolTaskId): void => {
    setVisitedTasks((current) => current.includes(taskId) ? current : [...current, taskId]);
    setActiveTask(taskId);
  }, []);

  const handoffHere = kneePoseHandoff && !suspended && kneePoseHandoff.snapshot === snapshot &&
    kneePoseHandoff.snapshot === editorProjectStore.getEditingSnapshot() &&
    kneePoseHandoff.instance === editorProjectStore.getProjectInstanceId() &&
    kneePoseHandoff.shotId === shot.id && shot.id === shotStore.getCurrentShotId() &&
    kneePoseHandoff.layerId === layer.id && layer.id === selectionStore.getSelectedLayerId() &&
    kneePoseHandoff.frame === frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs);

  useLayoutEffect(() => {
    if (!kneePoseHandoff) return;
    if (!handoffHere) onConsumeKneePoseHandoff?.();
    else if (docked) openTask('body-pose');
  }, [docked, handoffHere, kneePoseHandoff, onConsumeKneePoseHandoff, openTask]);

  const kneePoseArrival = handoffHere ? onConsumeKneePoseHandoff : undefined;

  if (!character) return null;

  const target = { snapshot, shot, layer };
  if (!docked) {
    const taskActive = !suspended;
    return <>
      <CharacterMotionTemplateControl {...target} taskActive={taskActive} />
      <CharacterBodyPoseControl {...target} taskActive={taskActive} onKneePoseArrival={kneePoseArrival} />
      {!scopedInstance && <>
        <CharacterAutoRigControl {...target} />
        <CharacterArmChainControl {...target} taskActive={taskActive} />
        <CharacterVectorSkinControl {...target} />
      </>}
      <UniversalMotionControl {...target} />
      <CharacterMotionMappingControl {...target} taskActive={taskActive} />
    </>;
  }

  const exitTask = (): void => {
    if (resolvedActiveTask) lastExitedTask.current = resolvedActiveTask;
    setActiveTask(null);
  };

  const renderTaskControl = (taskId: CharacterToolTaskId): React.JSX.Element => {
    const isTaskActive = !suspended && resolvedActiveTask === taskId;
    switch (taskId) {
      case 'autorig':
        return <CharacterAutoRigControl {...target} embedded />;
      case 'universal-motion':
        return <UniversalMotionControl {...target} embedded />;
      case 'templates':
        return <CharacterMotionTemplateControl {...target} embedded taskActive={isTaskActive} />;
      case 'body-pose':
        return <CharacterBodyPoseControl {...target} embedded taskActive={isTaskActive} onKneePoseArrival={isTaskActive ? kneePoseArrival : undefined} />;
      case 'motion-mapping':
        return <CharacterMotionMappingControl {...target} embedded taskActive={isTaskActive} />;
      case 'arm-chain':
        return <CharacterArmChainControl {...target} embedded taskActive={isTaskActive} />;
      case 'vector-skin':
        return <CharacterVectorSkinControl {...target} embedded />;
    }
  };

  const activeEntry = resolvedActiveTask
    ? entries.find((entry) => entry.id === resolvedActiveTask) ?? null
    : null;

  return (
    <section
      className="right-inspector-section character-professional-tools"
      data-testid="character-professional-tools"
      data-active-task={resolvedActiveTask ?? ''}
      aria-label="角色专业工具"
    >
      {activeEntry ? (
        <div
          className="character-professional-task-panel"
          data-testid="character-professional-task-panel"
          data-task-id={activeEntry.id}
        >
          <header
            className="character-professional-task-header"
            data-testid="character-professional-task-header"
          >
            <IconButton
              aria-label="返回角色属性"
              icon={<DecorativeIcon icon={ArrowLeft} size={14} />}
              variant="secondary"
              type="button"
              onClick={exitTask}
            />
            <div className="character-professional-task-copy">
              <strong>{activeEntry.label}</strong>
              <span title={`${activeEntry.spaceLabel} · ${layer.name}`}>
                {activeEntry.spaceLabel} · {layer.name}
              </span>
            </div>
          </header>
        </div>
      ) : (
        <div className="character-professional-launcher" data-testid="character-professional-launcher">
          <div className="character-professional-launcher-heading">{scopedInstance ? '姿势与动作' : '专业工具'}</div>
          <div className="character-professional-launcher-list" role="list">
            {entries.map((entry) => (
              <button
                key={entry.id}
                ref={(node) => { launcherRefs.current[entry.id] = node; }}
                type="button"
                className="character-professional-launcher-row"
                data-testid={`character-tool-open-${entry.id}`}
                disabled={suspended}
                onClick={() => openTask(entry.id)}
              >
                <DecorativeIcon icon={entry.icon} size={14} />
                <span className="character-professional-launcher-label">{entry.label}</span>
                {entry.summary ? (
                  <span className="character-professional-launcher-summary">{entry.summary}</span>
                ) : null}
                <DecorativeIcon icon={ChevronRight} size={14} />
              </button>
            ))}
          </div>
        </div>
      )}
      {visitedTasks.filter(taskId => entries.some(entry => entry.id === taskId)).map((taskId) => {
        const isCurrent = resolvedActiveTask === taskId;
        return (
          <div
            key={taskId}
            className="character-professional-task-body"
            hidden={!isCurrent}
            inert={(!isCurrent || suspended) || undefined}
          >
            {renderTaskControl(taskId)}
            {isCurrent ? (
              <div className="character-professional-task-footer">
                <Button variant="secondary" type="button" onClick={exitTask}>返回角色属性</Button>
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
