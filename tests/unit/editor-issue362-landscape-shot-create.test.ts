import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ShotInlineCreateRow } from '../../src/renderer/features/shots/ShotInlineCreateRow';
import { parseStrictShotDurationMs } from '../../src/renderer/features/shots/shotObjectEditing';

describe('Docked Shot creation', () => {
  it('keeps one labelled seconds input, the four presets and one explicit submit', () => {
    const onCreate = vi.fn(() => null);
    const markup = renderToStaticMarkup(createElement(ShotInlineCreateRow, {
      focusNonce: 0, suggestedName: '镜头 3', onCreate, onCancel: vi.fn(),
    }));
    expect(markup).toContain('aria-label="新建镜头"');
    expect(markup).toContain('aria-label="新镜头时长（秒）"');
    for (const duration of [1, 3, 5, 10]) {
      expect(markup).toContain(`data-testid="shot-inline-create-preset-${duration}"`);
    }
    expect(markup).toMatch(/aria-pressed="true"[^>]*data-testid="shot-inline-create-preset-3"/u);
    expect(markup.match(/type="submit"/gu)).toHaveLength(1);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('accepts fractional seconds and rejects blank, invalid, under-limit and fractional-ms input', () => {
    expect(parseStrictShotDurationMs('3.25')).toEqual({ ok: true, durationMs: 3250 });
    expect(parseStrictShotDurationMs('0.5')).toEqual({ ok: true, durationMs: 500 });
    for (const input of ['', 'not-a-duration', '0.499', '0.5005']) {
      expect(parseStrictShotDurationMs(input)).toMatchObject({ ok: false });
    }
  });
});
