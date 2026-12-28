import type { NativeSvgPlan } from '../../../domain/native-graphic-svg';
import { commandsToSvgPathD } from '../../../domain/fla-shape-vector';

export function EditableGeometryPreview({ plan, label }: { plan: NativeSvgPlan; label: string }) {
  return <svg aria-label={label} viewBox={`0 0 ${plan.width} ${plan.height}`}
        style={{ width: '100%', maxHeight: 220 }}>
        {plan.shapes.map(({ matrix: m, region }, index) => <g key={index} transform={`matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.tx} ${m.ty})`}>
          <path d={region.contours.map(row => commandsToSvgPathD(row.commands)).join(' ')}
            fill={region.fill.color ?? 'none'} fillOpacity={region.fill.opacity} fillRule={region.fill.fillRule} />
          {region.strokes.map((stroke, i) => <path key={i} d={commandsToSvgPathD(stroke.commands)} fill="none"
            stroke={stroke.color} strokeWidth={stroke.lineWidth} strokeOpacity={stroke.opacity}
            strokeLinecap={stroke.lineCap} strokeLinejoin={stroke.lineJoin} strokeMiterlimit={stroke.miterLimit} />)}
        </g>)}
      </svg>;
}
