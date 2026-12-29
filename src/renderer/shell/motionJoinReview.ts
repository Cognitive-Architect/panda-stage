import type { Project } from '../../domain/models/project';
import { adoptMotionJoin, planMotionJoin } from '../../domain/services/MotionJoinService';

// A rejected proposal is a local preference, not an edit to a shot.
const rejected = new Set<string>();
const key = (signature: string) => 'panda-stage:motion-join:' + signature;
export function rejectedMotionJoin(signature: string): boolean {
  if (rejected.has(signature)) return true;
  try { return localStorage.getItem(key(signature)) === 'skip'; } catch { return false; }
}

export function reviewMotionJoin(project: Project, shotId: string, input: unknown, signature: string, skip: boolean) {
  const current = planMotionJoin(project, shotId, input);
  if (current.signature !== signature || current.status !== 'planned') throw Error('请重新试演当前过渡。');
  if (skip) rejected.add(signature); else rejected.delete(signature);
  try {
    if (skip) localStorage.setItem(key(signature), 'skip'); else localStorage.removeItem(key(signature));
  } catch { /* A memory-only preference is sufficient in read-only profiles. */ }
}

export function confirmMotionJoin(project: Project, shotId: string, input: unknown, signature: string, saveAs?: string) {
  if (rejectedMotionJoin(signature)) throw Error('此过渡已否决，请先恢复试演。');
  return adoptMotionJoin(project, shotId, input, signature, saveAs);
}
