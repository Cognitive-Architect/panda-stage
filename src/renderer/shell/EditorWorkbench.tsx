import {
  Activity, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  DockviewDefaultTab, DockviewReact, themeDark,
  type SerializedDockview, type DockviewApi, type DockviewReadyEvent, type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps, type IDockviewPanelProps,
} from 'dockview-react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { Button, DecorativeIcon, IconButton } from '../ui';
import { defaultWorkbenchLayout, addWorkbenchPanel, restoreWorkbenchLayout, saveWorkbenchLayout,
  WORKBENCH_PANELS, WORKBENCH_TITLES, taskWorkbenchLayout, type WorkbenchTask, type WorkbenchPanel, type FoldState,
} from './editorWorkbenchLayout';
import { captureWorkbenchStagingContext, focusWorkbenchAudioTimeline } from './workbenchTaskContext';
import 'dockview-react/dist/styles/dockview.css';

export interface WorkbenchControls {
  show(panel: WorkbenchPanel): void;
  close(panel: WorkbenchPanel): void;
}

interface PanelMounts {
  nodes: Record<WorkbenchPanel, HTMLElement>;
  parking: HTMLElement | null;
  canHide(panel: WorkbenchPanel): boolean;
  reportVisibility(panel: WorkbenchPanel, visible: boolean, source: IDockviewPanelProps<FoldState>['api']): void;
  close(panel: WorkbenchPanel): void;
  persistLayout(api: DockviewApi): void;
}

const PanelContext = createContext<PanelMounts | null>(null);
const PanelHideContext = createContext<(panel: WorkbenchPanel) => boolean>(() => true);
const COMPACT_PANELS: readonly WorkbenchPanel[] = ['assets', 'layers', 'timeline'];

function PanelSlot({ api, params }: IDockviewPanelProps<FoldState>) {
  const mounts = useContext(PanelContext)!;
  const slot = useRef<HTMLDivElement>(null);
  const id = api.id as WorkbenchPanel;
  const content = mounts.nodes[id];
  useLayoutEffect(() => {
    const host = slot.current;
    host?.appendChild(content);
    return () => {
      if (content.parentNode !== host) return;
      mounts.reportVisibility(id, false, api);
      if (mounts.parking) mounts.parking.appendChild(content);
      else content.remove();
    };
  }, [api, content, id, mounts]);
  useLayoutEffect(() => {
    const report = () => mounts.reportVisibility(id, api.isVisible && params.folded !== true, api);
    report();
    const subscription = api.onDidVisibilityChange(report);
    return () => subscription.dispose();
  }, [api, id, mounts, params.folded]);
  return <div className="workbench-panel-slot" ref={slot} hidden={params.folded === true} />;
}

function WorkbenchTab(props: IDockviewPanelHeaderProps) {
  const mounts = useContext(PanelContext)!;
  const canHide = useContext(PanelHideContext);
  const panel = props.api.id as WorkbenchPanel;
  return <DockviewDefaultTab {...props}
    hideClose={!canHide(panel)} closeActionOverride={() => mounts.close(panel)} />;
}

function FoldControl({ activePanel, panels, containerApi }: IDockviewHeaderActionsProps) {
  const mounts = useContext(PanelContext)!;
  const canHide = useContext(PanelHideContext);
  const [fold, setFold] = useState<FoldState>({});
  useEffect(() => {
    setFold(activePanel?.params ?? {});
    const subscription = activePanel?.api.onDidParametersChange(setFold);
    return () => subscription?.dispose();
  }, [activePanel]);
  if (!activePanel) return null;
  const id = activePanel.id as WorkbenchPanel;
  const compact = panels.length === 1 && activePanel.api.location.type === 'grid'
    && COMPACT_PANELS.includes(id);
  const label = `${fold.folded ? '展开' : '折叠'}${WORKBENCH_TITLES[id]}`;
  return <IconButton variant="secondary" aria-label={label} title={label}
    disabled={!fold.folded && !canHide(id)}
    aria-expanded={!fold.folded}
    icon={fold.folded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
    onClick={() => {
      if (!fold.folded && !mounts.canHide(id)) return;
      activePanel.api.updateParameters({
        folded: !fold.folded,
        restoreFraction: !fold.folded && compact ? activePanel.api.group.api.height / containerApi.height : undefined,
      });
      if (compact) {
        activePanel.api.setSize({ height: fold.folded
          ? Math.round(containerApi.height * (fold.restoreFraction ?? 0.32))
          : 34 });
      }
      mounts.persistLayout(containerApi);
    }} />;
}

const panelComponents = Object.fromEntries(WORKBENCH_PANELS.map((panel) => [panel, PanelSlot]));

// Activity disconnects external subscriptions and effects while retaining local
// state. Ignore new shell props until the panel is visible again.
const RetainedPanel = memo(function RetainedPanel({ visible, stage, children }: {
  visible: boolean; stage: boolean; children: ReactNode;
}) {
  // React-Konva destroys its Stage on layout-effect cleanup. Its owner
  // disconnects the hot subscriptions directly and keeps the canvas alive.
  if (stage) return children;
  return <Activity mode={visible ? 'visible' : 'hidden'}>{children}</Activity>;
}, (before, after) => !before.visible && !after.visible);

interface EditorWorkbenchProps {
  panelVisibility?: Partial<Record<WorkbenchPanel, boolean>>;
  controls: { current: WorkbenchControls | null };
  canHide(panel: WorkbenchPanel): boolean;
  onPanelVisibilityChange(panel: WorkbenchPanel, visible: boolean): void;
  header(windowMenu: ReactNode): ReactNode;
  panels: Record<WorkbenchPanel, ReactNode>;
}

export function EditorWorkbench({ controls, canHide, onPanelVisibilityChange, header, panels, panelVisibility }: EditorWorkbenchProps) {
  const [task, setTask] = useState<WorkbenchTask>('staging');
  const taskRef = useRef<WorkbenchTask>('staging');
  const stagingLayout = useRef<SerializedDockview | null>(null);
  const layoutTransition = useRef(false);
  const stagingContext = useRef<ReturnType<typeof captureWorkbenchStagingContext>>(null);
  useEffect(() => () => stagingContext.current?.dispose(), []);
  const [shown, setShown] = useState<WorkbenchPanel[]>([]);
  const [api, setApi] = useState<DockviewApi | null>(null);
  const dock = useRef<DockviewApi>(null);
  const windowMenu = useRef<HTMLButtonElement>(null);
  const hideGuard = useRef(canHide);
  hideGuard.current = canHide;

  // React owns each business panel for the editor's lifetime. Dockview can
  // replace its slot without tearing down local drafts or the Konva stage.
  const [mounts] = useState<PanelMounts>(() => {
    const nodes = {} as PanelMounts['nodes'];
    for (const id of WORKBENCH_PANELS) {
      const node = document.createElement('div');
      node.className = 'workbench-panel-content';
      node.dataset.workbenchPanel = id;
      nodes[id] = node;
    }
    return {
      nodes,
      parking: null,
      persistLayout: (current) => { if (taskRef.current === 'staging') saveWorkbenchLayout(current); },
      canHide: (panel) => hideGuard.current(panel),
      reportVisibility: (id, visible, source) => {
        // During a task topology replacement, Dockview destroys old slots before
        // reattaching retained panels. Publish the final visibility, not that gap.
        const current = dock.current?.getPanel(id);
        if (layoutTransition.current || (current && current.api !== source)) return;
        onPanelVisibilityChange(id, visible);
      },
      close: (panel) => {
        if (!hideGuard.current(panel)) return;
        dock.current?.getPanel(panel)?.api.close();
        windowMenu.current?.focus();
      },
    };
  });

  const parkPanels = useCallback((node: HTMLDivElement | null) => {
    mounts.parking = node;
    if (node) for (const id of WORKBENCH_PANELS) {
      if (!mounts.nodes[id].isConnected) node.appendChild(mounts.nodes[id]);
    }
  }, [mounts]);

  useLayoutEffect(() => {
    controls.current = {
      show(id) {
        const current = dock.current;
        if (!current) return;
        const panel = current.getPanel(id) ?? addWorkbenchPanel(current, id, {
          position: { direction: id === 'timeline' ? 'below' : 'within' },
        });
        if (panel.params?.folded) {
          const fraction = panel.params.restoreFraction as number | undefined;
          panel.api.updateParameters({ folded: false, restoreFraction: undefined });
          if (fraction !== undefined && panel.group.panels.length === 1) {
            panel.api.setSize({ height: Math.round(current.height * fraction) });
          }
        }
        panel.api.setActive();
      },
      close: mounts.close,
    };
    return () => { controls.current = null; };
  }, [controls, mounts]);

  function onReady({ api: readyApi }: DockviewReadyEvent) {
    dock.current = readyApi;
    restoreWorkbenchLayout(readyApi);
    setApi(readyApi);
    // Closed panels have no slot to emit an initial visibility event.
    for (const id of WORKBENCH_PANELS) {
      if (!readyApi.getPanel(id)) onPanelVisibilityChange(id, false);
    }
    setShown(WORKBENCH_PANELS.filter((id) => readyApi.getPanel(id)));
  }

  useEffect(() => {
    if (!api) return;
    const layout = api.onDidLayoutChange(() => {
      mounts.persistLayout(api);
      setShown(WORKBENCH_PANELS.filter((id) => api.getPanel(id)));
    });
    return () => layout.dispose();
  }, [api, mounts]);

  function replaceTaskGeometry(current: DockviewApi, rebuild: () => void) {
    layoutTransition.current = true;
    try { rebuild(); } finally { layoutTransition.current = false; }
    for (const id of WORKBENCH_PANELS) {
      const panel = current.getPanel(id);
      onPanelVisibilityChange(id, Boolean(panel?.api.isVisible && !panel.params?.folded));
    }
  }

  function switchTask(next: WorkbenchTask) {
    const current = dock.current;
    const previous = taskRef.current;
    if (!current || previous === next || WORKBENCH_PANELS.some(id => !hideGuard.current(id))) return;
    if (previous === 'staging') {
      stagingLayout.current = current.toJSON();
      stagingContext.current = captureWorkbenchStagingContext();
    }
    taskRef.current = next;
    if (next === 'staging') {
      replaceTaskGeometry(current, () => {
        if (stagingLayout.current) current.fromJSON(stagingLayout.current);
        else defaultWorkbenchLayout(current);
      });
      stagingLayout.current = null;
      stagingContext.current?.restore();
      stagingContext.current = null;
    } else {
      replaceTaskGeometry(current, () => taskWorkbenchLayout(current, next));
    }
    setTask(next);
    if (next === 'audio') {
      focusWorkbenchAudioTimeline();
      // Scroll the actual timeline to the audio lanes without selecting a different layer.
      requestAnimationFrame(() => {
        if (taskRef.current === 'audio') mounts.nodes.timeline
          .querySelector('[data-testid="timeline-audio-track"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
    }
  }

  return (
    <>
      {header(
        <Menu.Root>
          <Menu.Trigger asChild>
            <Button ref={windowMenu} variant="secondary" data-testid="workbench-window-menu">窗口</Button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="workbench-menu" sideOffset={4} align="start">
              <Menu.RadioGroup value={task} onValueChange={(value) => switchTask(value as WorkbenchTask)}>
                {([['staging', '排戏'], ['audio', '调音'], ['review', '看片']] as const).map(([id, label]) =>
                  <Menu.RadioItem key={id} value={id} disabled={WORKBENCH_PANELS.some(panel => !canHide(panel))}>
                    <Menu.ItemIndicator><DecorativeIcon icon={Check} /></Menu.ItemIndicator>{label}
                  </Menu.RadioItem>)}
              </Menu.RadioGroup>
              <Menu.Separator />
              {WORKBENCH_PANELS.map((id) => <Menu.CheckboxItem key={id}
                data-panel={id}
                checked={shown.includes(id)}
                disabled={shown.includes(id) && !canHide(id)}
                onCheckedChange={(visible) => visible ? controls.current?.show(id) : mounts.close(id)}>
                <Menu.ItemIndicator><DecorativeIcon icon={Check} /></Menu.ItemIndicator>{WORKBENCH_TITLES[id]}
              </Menu.CheckboxItem>)}
              <Menu.Separator />
              <Menu.Item disabled={WORKBENCH_PANELS.some(panel => !canHide(panel))} onSelect={() => {
                const current = dock.current;
                if (!current || WORKBENCH_PANELS.some(id => !hideGuard.current(id))) return;
                replaceTaskGeometry(current, () => {
                  if (taskRef.current === 'staging') defaultWorkbenchLayout(current);
                  else taskWorkbenchLayout(current, taskRef.current);
                });
                mounts.persistLayout(current);
              }}>恢复默认布局</Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
      <PanelContext.Provider value={mounts}>
        <PanelHideContext.Provider value={canHide}>
          <div className="workbench-dock" data-testid="workbench-dock">
            <DockviewReact theme={themeDark} components={panelComponents} onReady={onReady}
              defaultTabComponent={WorkbenchTab} rightHeaderActionsComponent={FoldControl}
              disableFloatingGroups proportionalLayout keyboardNavigation />
          </div>
        </PanelHideContext.Provider>
      </PanelContext.Provider>
      <div hidden ref={parkPanels} />
      {WORKBENCH_PANELS.map((id) => createPortal(
        <RetainedPanel stage={id === 'stage'} visible={panelVisibility?.[id] !== false}>{panels[id]}</RetainedPanel>,
        mounts.nodes[id], id,
      ))}
    </>
  );
}
