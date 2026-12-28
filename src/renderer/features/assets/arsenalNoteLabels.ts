import type { ArsenalNote } from '../../../domain/models/arsenalNote';

export const categories: Record<ArsenalNote['category'], string> = {
  choice: '选用', protect: '保留', rejected: '未采用', repair: '修复', missing: '缺件', next: '待办',
};
export const repairOutcomes = { unverified: '未验证', 'not-improved': '没有改善', 'director-confirmed': '导演确认改善' };
export const noteAuthor = (source: ArsenalNote['source']) => source === 'director' ? '导演' : 'Agent';
