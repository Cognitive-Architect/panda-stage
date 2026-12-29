import type { Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { readShotTake } from '../services/RehearsalChanges';
import { fullStageCamera } from '../resolve-speaker-focus-camera';
import { prepareShotCamera } from '../shot-camera';
import { performanceCheckpoints } from './performanceReview';

export type AuditionChoice = { kind: 'shot' | 'take'; id: string };

/** Read a saved performance without switching the active take or rebuilding
 * the editor history. Both views start at A's actual opening framing. */
export function shotAudition(project: Project, shotId: string, choice: AuditionChoice) {
  const a = project.shots.find(s => s.id === shotId);
  if (!a) return;
  const set = project.shotTakes?.find(s => s.shotId === shotId);
  const take = choice.kind === 'take' && set?.takes.find(t => t.id === choice.id && t.id !== set.activeId);
  const b = choice.kind === 'shot' ? project.shots.find(s => s.id === choice.id && s !== a)
    : take ? ShotSchema.parse(readShotTake(a, take.overrides)) : undefined;
  if (!b) return;
  const trial = { camera: prepareShotCamera(project, a, 'static')(0) ?? fullStageCamera(project.width, project.height) };
  const lane = (shot: Shot, source: Project) => ({
    project: source, shot, trial, performances: [],
    next: source.shots[source.shots.findIndex(s => s.id === shot.id) + 1],
  });
  return { a: lane(a, project), b: lane(b, take ? { ...project, shots: project.shots.map(s => s === a ? b : s) } : project) };
}

// Compare authored values, including movement with the same number of keys.
// Never infer an outfit, contact or visual match just from layer names.
export function shotAuditionNotes(a: Shot, b: Shot, fps: number) {
  function describe(s: Shot) {
    const cues = performanceCheckpoints(s, fps);
    const ordered = [...s.layers].sort((l, r) => l.zIndex - r.zIndex);
    const placement = (l: Shot['layers'][number]) => [l.x, l.y, l.scaleX, l.scaleY, l.rotationDeg, l.flipX, l.visible, l.opacity];
    const backdrop = ordered.find(l => l.id === s.backgroundLayerId);
    const values = {
      '布景': backdrop && [backdrop.source, placement(backdrop), backdrop.flaGraphicPaletteSteps, backdrop.flaGraphicHiddenLayers],
      '角色与造型': ordered.filter(l => l.source.kind === 'character').map(l =>
        [l.source, l.characterAppearance, l.characterPartOverrides]),
      '画面素材': ordered.filter(l => l.source.kind !== 'character' && l.id !== s.backgroundLayerId).map(l =>
        [l.source, l.flaGraphicPaletteSteps, l.flaGraphicHiddenLayers]),
      '站位与朝向': ordered.filter(l => l !== backdrop).map(placement),
      '动作与交接': [s.timelineEvents, ordered.map(l => [l.shotMotion, l.contactPasses, l.parentKeys,
        l.parentAttachment, l.animationSourceRange, l.animationPlayback, l.startTimeMs]).filter(row => row.some(v => v !== undefined))],
      '对白与声音': [s.dialogues, s.audioClips], '镜头': s.camera, '时长': s.durationMs,
    };
    return { values, cues, issues: cues.filter(c => c.issues.length),
      names: ordered.map(l => l.name), audio: s.audioClips.map(c => c.name) };
  }
  const left = describe(a), right = describe(b);
  const fields = Object.keys(left.values) as (keyof typeof left.values)[];
  return { changed: fields.filter(key => JSON.stringify(left.values[key]) !== JSON.stringify(right.values[key])),
    rows: [left, right] };
}
