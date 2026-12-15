import { CREATIVE_TOOL_GROUPS } from '../features/tools/creativeToolCatalog';
import { useActionWorkbench } from '../features/actions/actionWorkbench';
import { DesktopAutomationCard } from './DesktopAutomationCard';

export interface ProjectToolsDrawerProps {
  onClose(): void;
}

/**
 * Project Tools is only the launcher into the professional workbench.
 * Tool editors live in CreativeToolsWorkspace / BuiltinActionWorkspace; this
 * surface never owns a second tool session or local view router.
 */
export function ProjectToolsDrawer({
  onClose,
}: ProjectToolsDrawerProps): React.JSX.Element {
  const actionWorkbench = useActionWorkbench();
  return (
    <section
      aria-label="创作工具"
      className="workbench-scroll creative-tool-launcher"
      data-testid="project-tools-drawer"
    >
      <button
        data-testid="project-tools-action-presets"
        onClick={() => {
          actionWorkbench?.openLibrary();
          onClose();
        }}
        type="button"
      >
        动作库
      </button>
      {CREATIVE_TOOL_GROUPS.map(({ label, tools }) => (
        <div key={label}>
          <strong>{label}</strong>
          {tools.map(({ id, label: toolLabel }) => (
            <button
              data-testid={`project-tools-${id}`}
              key={id}
              onClick={() => {
                if (actionWorkbench?.openTool?.(id)) onClose();
              }}
              type="button"
            >
              {toolLabel}
            </button>
          ))}
        </div>
      ))}
      <DesktopAutomationCard />
    </section>
  );
}
