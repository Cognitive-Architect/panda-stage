import type { CurveMotionStageDraft } from '../features/canvas/CurveMotionStageOverlay';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  type Ref,
  type ReactNode,
  useRef,
  useState,
} from 'react';
import {
  MessageCircleMore,
  SlidersHorizontal,
  Video,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { DecorativeIcon } from '../ui';
import { DialogueSheet } from '../features/dialogue/DialogueSheet';
import { hasVisibleModal } from '../ui/hasVisibleModal';
import { usePendingDialoguePlacement } from '../features/timeline/PendingDialoguePlacement';
import { ProjectToolsDrawer } from './ProjectToolsDrawer';
import { RightInspector } from './RightInspector';
import type { Project } from '../../domain';

export type RightActivity = 'subtitles' | 'properties' | 'tools';

const RIGHT_ACTIVITIES: readonly {
  id: RightActivity;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: 'subtitles', label: '对白', icon: MessageCircleMore },
  { id: 'properties', label: '属性', icon: SlidersHorizontal },
  { id: 'tools', label: '工具', icon: Wrench },
];

export function getNextRightActivity(
  current: RightActivity | null,
  requested: RightActivity,
): RightActivity | null {
  return current === requested ? null : requested;
}

export interface RightWorkspaceHandle {
  openPropertiesIfIdle(): void;
  closeForPropertyFocus(): void;
}

export interface RightWorkspaceProps {
  ref?: Ref<RightWorkspaceHandle>;
  children?: ReactNode;
  autoCameraEnabled: boolean;
  docked?: boolean;
  panelVisible?: boolean;
  dialogueAuditionEnabled?: boolean;
  /** Clears the suspended subtitle draft when the open project instance changes. */
  projectInstanceId?: number | null;
  onAutoCameraChange(enabled: boolean): void;
  onPreviewDraft?(project: Project): void;
  onCurveMotionDraft?(draft: CurveMotionStageDraft | null): void;
}

export function RightWorkspace({
  ref,
  children,
  autoCameraEnabled,
  docked = false,
  panelVisible = true,
  dialogueAuditionEnabled = true,
  projectInstanceId = null,
  onAutoCameraChange,
  onPreviewDraft,
  onCurveMotionDraft,
}: RightWorkspaceProps): React.JSX.Element {
  const pendingPlacement = usePendingDialoguePlacement();
  const { cancelDrag } = pendingPlacement;
  const [activeActivity, setActiveActivity] =
    useState<RightActivity | null>(null);
  // The subtitle task surface owns an uncommitted draft and a partially
  // committed batch task. Once opened it stays mounted (hidden) while another
  // activity shows, so switching to 工具/属性 and back never discards it.
  const [subtitlesMounted, setSubtitlesMounted] = useState(false);
  const triggerRefs = useRef<Partial<Record<RightActivity, HTMLButtonElement>>>({});
  const surfaceRef = useRef<HTMLDivElement>(null);
  const previousActivityRef = useRef<RightActivity | null>(null);
  const skipTriggerFocus = useRef(false);

  const closeSurface = useCallback((): void => {
    cancelDrag(false);
    setActiveActivity(null);
  }, [cancelDrag]);

  useImperativeHandle(ref, () => ({
    openPropertiesIfIdle: () => setActiveActivity((current) => current ?? 'properties'),
    closeForPropertyFocus() {
      if (!activeActivity) return;
      skipTriggerFocus.current = true;
      closeSurface();
    },
  }), [activeActivity, closeSurface]);

  useEffect(() => {
    if (!panelVisible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        activeActivity &&
        !hasVisibleModal()
      ) closeSurface();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeActivity, closeSurface, panelVisible]);

  useEffect(() => {
    const previousActivity = previousActivityRef.current;
    if (panelVisible && previousActivity !== activeActivity) {
      if (activeActivity) surfaceRef.current?.focus();
      else if (previousActivity && !skipTriggerFocus.current) triggerRefs.current[previousActivity]?.focus();
    }
    skipTriggerFocus.current = false;
    previousActivityRef.current = activeActivity;
  }, [activeActivity, panelVisible]);

  const selectActivity = (activity: RightActivity): void => {
    cancelDrag(false);
    if (activity === 'subtitles') setSubtitlesMounted(true);
    setActiveActivity((current) => getNextRightActivity(current, activity));
  };

  const workspace = (
    <aside
      aria-label="右侧工作区"
      className="right-workspace"
      data-active-activity={activeActivity ?? 'none'}
      data-surface-open={String(activeActivity !== null)}
      data-testid="right-workspace"
    >
      <div
        ref={surfaceRef}
        aria-label={`${RIGHT_ACTIVITIES.find((item) => item.id === activeActivity)?.label ?? ''}工作区`}
        className="right-workspace-surface"
        data-active-activity={activeActivity ?? 'none'}
        data-testid="right-workspace-surface"
        hidden={activeActivity === null}
        id="right-workspace-surface"
        tabIndex={-1}
      >
        {subtitlesMounted ? (
          <div
            className="right-workspace-subtitles-host"
            data-testid="right-workspace-subtitles-host"
            hidden={activeActivity !== 'subtitles'}
          >
            <DialogueSheet
              key={`dialogue-sheet:${projectInstanceId ?? 'none'}`}
              onClose={closeSurface}
              onOpenDialogueInspector={() => setActiveActivity('properties')}
              auditionEnabled={dialogueAuditionEnabled}
              pendingDragDialogueId={pendingPlacement.drag?.dialogueId ?? null}
              pendingTrayInteraction={pendingPlacement.interaction}
              presentation="right-workspace"
              suspended={!panelVisible || activeActivity !== 'subtitles'}
              unifiedTaskTray
            />
          </div>
        ) : null}
        {activeActivity === 'properties' ? (
          <RightInspector
            drawerOpen
            embedded
            onDrawerOpenChange={(open) => {
              if (!open) closeSurface();
            }}
            shellMode="landscape"
          />
        ) : activeActivity === 'tools' ? (
          <ProjectToolsDrawer
            onClose={closeSurface}
            onPreview={onPreviewDraft}
            onCurveMotionDraft={onCurveMotionDraft}
          />
        ) : null}
      </div>
      <div className="right-rail-stack">
        <nav
          aria-label="右侧活动"
          className="right-activity-rail"
          data-testid="right-activity-rail"
        >
          {RIGHT_ACTIVITIES.filter(({ id }) => !docked || id !== 'properties').map((activity) => {
            const active = activity.id === activeActivity;
            return (
              <button
                ref={(node) => {
                  if (node) triggerRefs.current[activity.id] = node;
                }}
                aria-controls="right-workspace-surface"
                aria-expanded={active}
                aria-label={`${active ? '关闭' : '打开'}${activity.label}工作区`}
                aria-pressed={active}
                className={active ? 'right-activity-rail-active' : ''}
                data-activity={activity.id}
                data-testid={`right-activity-rail-${activity.id}`}
                key={activity.id}
                onClick={() => selectActivity(activity.id)}
                type="button"
              >
                <DecorativeIcon icon={activity.icon} size={20} />
                <strong>{activity.label}</strong>
              </button>
            );
          })}
        </nav>
        <div aria-label="预览模式" className="right-mode-group" role="group">
          <button
            aria-label="自动运镜"
            aria-pressed={autoCameraEnabled}
            data-testid="right-mode-auto-camera"
            onClick={() => onAutoCameraChange(!autoCameraEnabled)}
            type="button"
          >
            <DecorativeIcon icon={Video} size={20} />
            <strong aria-hidden="true" className="right-mode-label">
              <span>自动</span>
              <span>运镜</span>
            </strong>
          </button>
        </div>
      </div>
    </aside>
  );

  return (
    <>
      {workspace}
      {children ? <div className="workbench-inspector-slot" inert={activeActivity !== null}>
        {children}
      </div> : null}
    </>
  );
}
