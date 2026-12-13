const MIN_WIDTH = 32;
const MAX_WIDTH = 65;

function clampWidth(value: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(value)));
}

/** Resizes the browser column without taking over focus, selection or the import transaction. */
export function ResourceBrowserDivider({ value, onChange }: {
  value: number;
  onChange: (value: number) => void;
}): React.JSX.Element {
  return (
    <div
      aria-label="调整资源栏宽度"
      aria-orientation="vertical"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={value}
      className="fla-c03-pane-divider"
      role="separator"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        onChange(clampWidth(value + (event.key === 'ArrowLeft' ? -3 : 3)));
      }}
      onPointerDown={(event) => {
        if (event.button === 0 && event.isPrimary) event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
        if (!bounds?.width) return;
        onChange(clampWidth(100 * (event.clientX - bounds.left) / bounds.width));
      }}
    />
  );
}
