// @vitest-environment node
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  OWNER_FILE,
  OWNER_VALUE,
  assertRunDirectory,
  createRunDirectory,
} = require('../../scripts/lib/r07b-acceptance-dir.cjs') as {
  OWNER_FILE: string;
  OWNER_VALUE: string;
  assertRunDirectory(base: string, runId: string): string;
  createRunDirectory(base: string, runId: string): string;
};

const RUN_ID = 'r07b-run-test-20261130-abcdef';
let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'r07b-dir-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('R07-B acceptance run directory ownership', () => {
  it('creates one new owned directory per run', () => {
    const target = createRunDirectory(base, RUN_ID);
    expect(target).toBe(join(base, RUN_ID));
    expect(existsSync(join(target, OWNER_FILE))).toBe(true);
    const marker = JSON.parse(readFileSync(join(target, OWNER_FILE), 'utf8'));
    expect(marker).toMatchObject({ owner: OWNER_VALUE, runId: RUN_ID });
    expect(assertRunDirectory(base, RUN_ID)).toBe(target);
  });

  it('refuses an existing unknown directory and preserves its sentinel files', () => {
    const existing = join(base, RUN_ID);
    mkdirSync(existing);
    const sentinel = join(existing, 'unknown-evidence.txt');
    writeFileSync(sentinel, 'keep me');
    expect(() => createRunDirectory(base, RUN_ID)).toThrow(/Refusing to reuse an existing/u);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
    // Resolve also refuses because the directory has no owner marker.
    expect(() => assertRunDirectory(base, RUN_ID)).toThrow(/owner marker/u);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
  });

  it('refuses a directory owned by another run and never touches it', () => {
    const target = createRunDirectory(base, RUN_ID);
    const sentinel = join(target, 'phase1.json');
    writeFileSync(sentinel, '{"real":true}');
    const otherRun = 'r07b-run-test-20261130-000000';
    mkdirSync(join(base, otherRun));
    writeFileSync(
      join(base, otherRun, OWNER_FILE),
      JSON.stringify({ owner: OWNER_VALUE, runId: RUN_ID }),
    );
    expect(() => assertRunDirectory(base, otherRun)).toThrow(/another owner or run/u);
    expect(readFileSync(sentinel, 'utf8')).toBe('{"real":true}');
  });

  it('rejects invalid run ids and non-directory targets', () => {
    expect(() => createRunDirectory(base, '../escape')).toThrow(/Invalid R07-B run id/u);
    expect(() => assertRunDirectory(base, 'r07b-run-missing-12345678')).toThrow(/does not exist/u);
    writeFileSync(join(base, 'r07b-run-file-12345678'), 'not a directory');
    expect(() => assertRunDirectory(base, 'r07b-run-file-12345678')).toThrow(/real directory/u);
  });
});
