import { ProjectSchema, SubtitleStyleSchema, type Project, type SubtitleStyle } from '../models';
import { SubtitleStyleOverrideSchema, type SubtitleStyleOverride } from '../models/subtitle';

export type SubtitleStylePatch = SubtitleStyleOverride;

export type SubtitleStyleServiceErrorCode =
  | 'SUBTITLE_STYLE_NOT_FOUND'
  | 'INVALID_SUBTITLE_STYLE_PATCH';

export class SubtitleStyleServiceError extends Error {
  constructor(
    readonly code: SubtitleStyleServiceErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SubtitleStyleServiceError';
  }
}

export interface SubtitleStyleServiceOptions {
  now?: () => Date;
}

/**
 * Project-owned mutation boundary for shared SubtitleStyle values.
 * Dialogues keep only their subtitleStyleId reference; this service updates
 * the one shared style and leaves all referencing Dialogues intact.
 */
export class SubtitleStyleService {
  private readonly now: () => Date;

  constructor(options: SubtitleStyleServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  setCharacterPreference(project: Project, characterId: string, patch: SubtitleStylePatch | null): Project {
    const character = project.characters.find(({ id }) => id === characterId);
    if (!character) throw new Error('找不到说话角色。');
    const next = patch === null ? undefined : SubtitleStyleOverrideSchema.parse({
      ...character.subtitleStylePreference, ...patch,
    });
    if (JSON.stringify(next) === JSON.stringify(character.subtitleStylePreference)) return project;
    return ProjectSchema.parse({
      ...project,
      characters: project.characters.map((candidate) => {
        if (candidate.id !== characterId) return candidate;
        const updated = { ...candidate };
        if (next) updated.subtitleStylePreference = next;
        else delete updated.subtitleStylePreference;
        return updated;
      }),
      updatedAt: this.now().toISOString(),
    });
  }

  duplicate(project: Project, styleId: string, name: string): Project {
    const style = project.subtitleStyles.find(candidate => candidate.id === styleId);
    if (!style) throw new SubtitleStyleServiceError('SUBTITLE_STYLE_NOT_FOUND', '找不到要复制的字幕样式。');
    const copy = SubtitleStyleSchema.parse({ ...style, id: crypto.randomUUID(), name });
    return ProjectSchema.parse({ ...project, subtitleStyles: [...project.subtitleStyles, copy], updatedAt: this.now().toISOString() });
  }

  remove(project: Project, styleId: string): Project {
    const subtitleStyles = project.subtitleStyles.filter(candidate => candidate.id !== styleId);
    if (subtitleStyles.length === project.subtitleStyles.length) {
      throw new SubtitleStyleServiceError('SUBTITLE_STYLE_NOT_FOUND', '找不到要删除的字幕样式。');
    }
    if (!subtitleStyles.length || project.shots.some(shot => shot.defaultSubtitleStyleId === styleId ||
      shot.dialogues.some(line => line.subtitleStyleId === styleId))) throw new Error('请先替换仍在使用的字幕样式。');
    return ProjectSchema.parse({ ...project, subtitleStyles, updatedAt: this.now().toISOString() });
  }

  update(
    project: Project,
    styleId: string,
    rawPatch: SubtitleStylePatch,
  ): Project {
    const style = project.subtitleStyles.find(
      (candidate) => candidate.id === styleId,
    );
    if (!style) {
      throw new SubtitleStyleServiceError(
        'SUBTITLE_STYLE_NOT_FOUND',
        `找不到字幕样式：${styleId}`,
      );
    }

    const parsedPatch = SubtitleStyleOverrideSchema.safeParse(rawPatch);
    if (!parsedPatch.success) {
      throw new SubtitleStyleServiceError(
        'INVALID_SUBTITLE_STYLE_PATCH',
        '字幕样式修改无效。',
        parsedPatch.error,
      );
    }

    const nextStyle: SubtitleStyle = SubtitleStyleSchema.parse({
      ...style,
      ...parsedPatch.data,
    });
    if (JSON.stringify(nextStyle) === JSON.stringify(style)) return project;

    return ProjectSchema.parse({
      ...project,
      subtitleStyles: project.subtitleStyles.map((candidate) =>
        candidate.id === styleId ? nextStyle : candidate,
      ),
      updatedAt: this.now().toISOString(),
    });
  }
}
