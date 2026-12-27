/** Resize a resource pane without taking over selection or the import transaction. */
export function ResourceBrowserDivider({
  value, onChange, label = '调整资源栏宽度', min = 32, max = 65, side = 'left', initial,
}: {
  value: number;
  onChange: (value: number) => void;
  label?: string;
  min?: number;
  max?: number;
  side?: 'left' | 'right';
  initial?: number;
}): React.JSX.Element {
  const set = (next: number) => onChange(Math.max(min, Math.min(max, Math.round(next))));
  const direction = side === 'left' ? 1 : -1;
  return (
    <div
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={value + '%'}
      className="fla-c03-pane-divider"
      data-side={side}
      role="separator"
      tabIndex={0}
      onDoubleClick={initial === undefined ? undefined : () => set(initial)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        event.stopPropagation();
        set(value + direction * (event.key === 'ArrowLeft' ? -3 : 3));
      }}
      onPointerDown={(event) => {
        if (event.button === 0 && event.isPrimary) event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
        if (!bounds?.width) return;
        const x = side === 'left' ? event.clientX - bounds.left : bounds.right - event.clientX;
        set(100 * (x - event.currentTarget.offsetWidth / 2) / bounds.width);
      }}
    />
  );
}
