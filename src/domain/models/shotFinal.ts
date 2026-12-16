import { z } from 'zod';
import { IdSchema } from './common';
import type { Project } from './project';

const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const ShotFinalSchema = z.strictObject({
  shotId: IdSchema, shot: digest, assets: digest, cast: digest, dialogue: digest, scene: digest,
});

export function assertShotEditable(project: Project, shotId: string): void {
  if (project.shotFinals?.some(item => item.shotId === shotId)) {
    const shot = project.shots.find(s => s.id === shotId);
    throw new Error('镜头“' + (shot?.name ?? shotId) + '”已定稿，请先解除定稿。');
  }
}
