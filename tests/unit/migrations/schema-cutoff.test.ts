import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import exampleProject from '../../../demo-project/project-v1.example.json';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  UnsupportedSchemaVersionError,
  detectSchemaVersion,
  migrateProject,
} from '../../../src/domain';
import {
  ProjectService,
  ProjectServiceError,
} from '../../../src/main/services/ProjectService';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('C01-A schema cutoff contract', () => {
  it('accepts current formal schemaVersion and returns validated project unchanged', () => {
    expect(detectSchemaVersion(exampleProject)).toBe(PROJECT_SCHEMA_VERSION);
    const parsed = migrateProject(exampleProject);
    expect(parsed.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(ProjectSchema.parse(parsed)).toEqual(parsed);
  });

  it.each([0, 1, 6, 15, 22, 44, 47, PROJECT_SCHEMA_VERSION + 1, '48', null, undefined])(
    'rejects retired or unsupported schemaVersion %s with UnsupportedSchemaVersionError',
    (schemaVersion) => {
      const candidate = { ...exampleProject, schemaVersion };
      expect(() => detectSchemaVersion(candidate)).toThrow(
        UnsupportedSchemaVersionError,
      );
      expect(() => migrateProject(candidate)).toThrow(
        UnsupportedSchemaVersionError,
      );
      expect(ProjectSchema.safeParse(candidate).success).toBe(false);
    },
  );

  it('rejects non-object envelopes with UnsupportedSchemaVersionError', () => {
    for (const invalid of [null, undefined, 42, 'project', []]) {
      expect(() => detectSchemaVersion(invalid)).toThrow(
        UnsupportedSchemaVersionError,
      );
    }
  });

  it('ProjectService.open rejects retired versions as UNSUPPORTED_VERSION without modifying project.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'panda-stage-cutoff-'));
    tempRoots.push(dir);
    const projectRoot = join(dir, 'retired.pandastage');
    const service = new ProjectService();
    await service.create(projectRoot, { name: 'Current' });

    const projectFilePath = join(projectRoot, 'project.json');
    const retiredJson = `${JSON.stringify({ ...exampleProject, schemaVersion: 47 }, null, 2)}\n`;
    await writeFile(projectFilePath, retiredJson, 'utf8');

    let caught: unknown;
    try {
      await service.open(projectRoot);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProjectServiceError);
    expect((caught as ProjectServiceError).code).toBe('UNSUPPORTED_VERSION');
    // Source file must remain byte-identical (never overwritten or corrupted).
    expect(await readFile(projectFilePath, 'utf8')).toBe(retiredJson);
  });
});
