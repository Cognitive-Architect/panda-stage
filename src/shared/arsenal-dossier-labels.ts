import type { ArsenalDossierCategory, ArsenalDossierField } from './fla-library-api';
export const categoryNames: Record<ArsenalDossierCategory, string> = {
  scene: '场景', building: '建筑', prop: '道具', mount: '坐骑', effect: '特效', audio: '音效', action: '动作',
};
export const names: Record<ArsenalDossierField, string> = {
  usage: '用途', space: '空间条件', entry: '出入口', structure: '结构', seatHeightPx: '坐面高度（px）',
  support: '支撑/握点', actor: '适用演员/姿势', orientation: '朝向', trigger: '触发条件', durationMs: '时长（ms）',
  conditions: '适用条件', startPose: '起势', endPose: '收势',
};
