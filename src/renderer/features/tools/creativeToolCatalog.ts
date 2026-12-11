export const CREATIVE_TOOL_GROUPS = [
  { label: '布局', tools: [{ id: 'grid-array', label: '排兵布阵' }, { id: 'background-tiles', label: '背景铺排 / 循环' }] },
  { label: '运动', tools: [{ id: 'curve-motion', label: '曲线运动' }, { id: 'orbit-flight', label: '环绕飞行' }, { id: 'converging-flight', label: '万剑归宗' }] },
  { label: '特效', tools: [{ id: 'afterimage', label: '残影' }, { id: 'radial-burst', label: '径向爆炸' }, { id: 'diffusion-ghost', label: '扩散虚影' }] },
  { label: '音频', tools: [{ id: 'audio-motion', label: '音频驱动动作' }] },
] as const;

export type CreativeToolId = (typeof CREATIVE_TOOL_GROUPS)[number]['tools'][number]['id'];

export function creativeToolLabel(id: CreativeToolId): string {
  for (const { tools } of CREATIVE_TOOL_GROUPS) {
    for (const tool of tools) if (tool.id === id) return tool.label;
  }
  return '创作工具';
}
