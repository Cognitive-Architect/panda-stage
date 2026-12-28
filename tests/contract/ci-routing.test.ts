import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { isDocsOnly, sourceInspectionTests } = require('../../scripts/ci-routing.cjs');
const yaml = require('js-yaml');
const workflow = yaml.load(readFileSync('.github/workflows/ci.yml', 'utf8'));

describe('CI-LEAN-03 Core Integration lean', () => {
  it('runs complete Windows matrix checks and keeps stable final contexts', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['feedback', 'route', 'checks', 'core', 'final']);
    expect(workflow.jobs.route.steps.some((step: { run?: string }) => step.run?.includes('git diff --check'))).toBe(true);
    expect(workflow.jobs.checks['runs-on']).toBe('windows-latest');
    expect(workflow.jobs.checks.strategy['fail-fast']).toBe(false);
    expect(workflow.jobs.core.name).toBe('Core CI');
    expect(workflow.jobs.core.needs).toEqual(['route', 'checks']);
    expect(workflow.jobs.final.needs).toBe('core');
    expect(workflow.jobs.final.name).toBe('Final CI result');
    expect(workflow.jobs.checks.steps.filter((step: { run?: string }) => step.run === 'pnpm install --frozen-lockfile')).toHaveLength(1);
    expect(workflow.jobs.checks.steps.some((step: { run?: string }) => step.run === 'pnpm ci:matrix-job')).toBe(true);
    expect(workflow.jobs.core.steps.some((step: { run?: string }) => step.run === 'node scripts/ci-matrix.cjs verify')).toBe(true);
    expect(existsSync('.github/workflows/full-ci.yml')).toBe(false);
  });
  it('keeps the standalone Electron workbench verifier outside automated Core CI', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));
    const integrationConfig = readFileSync('vitest.integration.config.ts', 'utf8');
    for (const name of ['verify:workbench', 'verify:docked-shots']) {
      const entryPoint = /^pnpm build && electron (scripts\/[^ ]+\.cjs)$/u.exec(packageJson.scripts[name])?.[1];
      expect(entryPoint, name).toBeDefined();
      expect(existsSync(entryPoint!), name).toBe(true);
    }
    expect(integrationConfig).toContain("include: ['tests/integration/**/*.test.ts']");
  });
  it('cancels superseded PR runs', () => {
    expect(workflow.concurrency.group).toContain('github.event_name');
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
    expect(workflow.on.pull_request.types).toContain('ready_for_review');
    expect(workflow.jobs.route.steps[0].with.ref).toBe('${{ github.sha }}');
  });
  it('uses the small docs-only fast path and sends mixed, unknown and empty diffs to Core', () => {
    expect(isDocsOnly(['README.md', 'docs/development.md'])).toBe(true);
    expect(isDocsOnly(['docs\\architecture.md'])).toBe(true);
    for (const files of [[], ['new/unknown.ts'], ['README.md', 'src/main/index.ts'], ['docs/fixture.png'], ['package.json']]) expect(isDocsOnly(files)).toBe(false);
  });
});

// FC01–FC05: execute the actual CLI in a disposable Git history, not a mocked diff.
it('never drops cancelled source changes, even when the next commit is docs-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-scope-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init'); git('config', 'user.name', 'CI Fixture'); git('config', 'user.email', 'fixture@example.test');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync('scripts/ci-routing.cjs', join(dir, 'scripts/ci-routing.cjs'));
    writeFileSync(join(dir, 'README.md'), '# A\n');
    git('add', '.'); git('commit', '-m', 'A'); const a = git('rev-parse', 'HEAD');
    mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src/save.ts'), 'export const saved = true;\n');
    git('add', '.'); git('commit', '-m', 'B cancelled'); const b = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'README.md'), '# C\n'); git('commit', '-am', 'C docs');
    let head = git('rev-parse', 'HEAD');
    // Exercise the actual exported production routing seam against the real
    // history without relaunching Node for each assertion on Windows.
    const { validationPlan } = require(join(dir, 'scripts/ci-routing.cjs'));
    const scope = (base: string, event = 'pull_request', draft = true) => validationPlan({
      head, requested: base, event, draft, expectedHead: event === 'pull_request' ? head : '',
    });
    expect(scope(a).docsOnly).toBe(false);
    for (const base of ['', '0000000000000000000000000000000000000000', 'invalid']) {
      expect(scope(base).docsOnly).toBe(false);
    }
    expect(scope(b).docsOnly).toBe(true);
    expect(scope(b, 'workflow_dispatch').docsOnly).toBe(false);
    expect(scope(b, 'push').docsOnly).toBe(false);
    expect(scope(a, 'pull_request', false).mode).toBe('L3');
    mkdirSync(join(dir, 'docs')); git('mv', 'src/save.ts', 'docs/renamed.md'); git('commit', '-m', 'move');
    head = git('rev-parse', 'HEAD');
    expect(scope(b).docsOnly).toBe(false);

    // One actual CLI invocation covers the workflow output integration.
    const output = join(dir, 'output.txt');
    execFileSync(process.execPath, [join(dir, 'scripts/ci-routing.cjs'), 'scope'], { cwd: dir, env: {
      ...process.env, BASE_SHA: b, HEAD_SHA: head, CI_EVENT: 'pull_request', PR_DRAFT: 'true',
      EXPECTED_PR_HEAD: head, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '',
    } });
    expect(readFileSync(output, 'utf8')).toContain('docs_only=false');
    expect(readFileSync(output, 'utf8')).toContain('docs_check=true');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15000); // Real Git history and CLI execution exceeded 5s on Windows CI.

// Each local fixture has its own Git history and must not write to the parent workflow.
const localFixtureEnv = {
  ...process.env, BASE_SHA: '', SLICE_BASE_SHA: '', HEAD_SHA: '', EXPECTED_PR_HEAD: '', CI_EVENT: '',
  PR_DRAFT: '', CI_FORCE_FULL: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '',
};

// Independent real Git fixtures keep each scenario below the existing test
// deadline without moving setup out of the measured test or dropping assertions.
function withSliceHistory(priorCount: number, run: (fixture: {
  dir: string; script: string; domain: string; base: string; sliceBase: string; head: string;
  git: (...args: string[]) => string; validationPlan: (options: {head: string; requested: string; sliceRequested?: string; event?: string; draft?: boolean; local?: boolean; expectedHead?: string}) => {files: string[]; kind: string; feedback: {base: string; kind: string; files: string[]}; pendingFiles: string[]; docsOnly: boolean};
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-slice-'));
  try {
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'user.name=CI Fixture', '-c', 'user.email=fixture@example.test', ...args,
    ], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    const script = join(dir, 'scripts', 'ci-routing.cjs');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync('scripts/ci-routing.cjs', script);
    const domain = join(dir, 'src', 'domain');
    mkdirSync(domain, { recursive: true });
    const commit = (message: string) => {
      git('add', '.');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    const base = commit('base');
    for (let i = 0; i < priorCount; i++) writeFileSync(join(domain, `prior-${i}.ts`), 'export {};\n');
    const sliceBase = commit('prior work');
    writeFileSync(join(domain, 'latest.ts'), 'export const latest = true;\n');
    const head = commit('latest slice');
    const { validationPlan } = require(script);
    run({ dir, script, domain, base, sliceBase, head, git, validationPlan });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it('keeps 41 cumulative paths separate from one local committed slice', () => {
  withSliceHistory(40, ({ base, sliceBase, head, validationPlan }) => {
    const slice = validationPlan({ head, requested: sliceBase, local: true });
    expect(slice.files).toEqual(['src/domain/latest.ts']);
    expect(slice.kind).toBe('related');
    const combined = validationPlan({ head, requested: base, sliceRequested: sliceBase, local: true });
    expect(combined.files).toHaveLength(41);
    expect(combined.kind).toBe('full');
    expect(combined.feedback).toMatchObject({ base: sliceBase, kind: 'related', files: ['src/domain/latest.ts'] });
    expect(combined.pendingFiles).toHaveLength(40);
  });
}, 15000); // Real Git history and 41 paths took 8.49s on Windows CI.
it('keeps cloud slice feedback separate from cumulative checks', () => {
  withSliceHistory(40, ({ base, sliceBase, head, validationPlan }) => {
    const cumulative = validationPlan({ head, requested: base, event: 'pull_request', draft: true });
    expect(cumulative.files).toHaveLength(41);
    expect(cumulative.kind).toBe('full');
    const cloud = validationPlan({ head, requested: base, sliceRequested: sliceBase, event: 'pull_request', draft: true, expectedHead: head });
    expect(cloud.feedback.kind).toBe('related');
    expect(cloud.docsOnly).toBe(false);
    const unavailable = validationPlan({ head, requested: base, sliceRequested: 'invalid', local: true });
    expect(unavailable.feedback.kind).toBe('full');
  });
});
it('includes earlier explicit related paths in latest-slice feedback', () => {
  withSliceHistory(40, ({ domain, base, sliceBase, head, validationPlan }) => {
    writeFileSync(join(domain, 'latest.ts'), "import './prior-7';\nexport const latest = true;\n");
    const related = validationPlan({ head, requested: base, sliceRequested: sliceBase, local: true });
    expect(related.feedback.files).toEqual(['src/domain/latest.ts', 'src/domain/prior-7.ts']);
    expect(related.pendingFiles).toHaveLength(39);
  });
});
it('includes staged changes even when worktree restored HEAD content', () => {
  withSliceHistory(1, ({ domain, head, git, validationPlan }) => {
    writeFileSync(join(domain, 'latest.ts'), 'export const latest = false;\n');
    git('add', 'src/domain/latest.ts');
    writeFileSync(join(domain, 'latest.ts'), 'export const latest = true;\n');
    const staged = validationPlan({ head, requested: head, local: true });
    expect(staged.files).toEqual(['src/domain/latest.ts']);
  });
});
it('does not claim a clean workspace validated the committed slice', () => {
  withSliceHistory(1, ({ dir, script }) => {
    const clean = spawnSync(process.execPath, [script, 'local'], {
      cwd: dir, encoding: 'utf8',
      env: localFixtureEnv,
    });
    expect(clean.status).toBe(2);
    expect(clean.stdout).toContain('selection: full');
  });
});

it('includes native source-inspection tests beyond the import graph', () => {
  const tests = sourceInspectionTests(['src/renderer/features/shots/ShotManager.tsx', 'src/renderer/features/timeline/TimelineDock.tsx']);
  expect(tests).toContain('tests/unit/editor-issue341-portrait-shot-inspector.test.ts');
  expect(tests).toContain('tests/contract/issue197-timeline-collapse-space.test.ts');
});

it('checks the same changed Markdown for local, Draft and Ready mixed changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-mixed-docs-'));
  const git = (...args: string[]) => execFileSync('git', args, {cwd:dir,encoding:'utf8'}).trim();
  try {
    git('init'); mkdirSync(join(dir,'scripts')); mkdirSync(join(dir,'docs'));
    copyFileSync('scripts/ci-routing.cjs',join(dir,'scripts/ci-routing.cjs'));
    writeFileSync(join(dir,'README.md'),'# baseline\n');
    writeFileSync(join(dir,'package.json'),'{}');
    writeFileSync(join(dir,'docs','deleted.md'),'[old](absent.md)');
    writeFileSync(join(dir,'code.ts'),'[moved](../package.json)');
    git('add','.'); git('-c','user.name=CI Fixture','-c','user.email=fixture@example.test','commit','-m','base');
    const base=git('rev-parse','HEAD');
    writeFileSync(join(dir,'README.md'),'[bad](missing.md)');
    writeFileSync(join(dir,'package.json'),'{"name":"fixture"}');
    git('rm','docs/deleted.md'); mkdirSync(join(dir,'docs'),{recursive:true}); git('mv','code.ts','docs/moved.md'); git('add','.');
    git('-c','user.name=CI Fixture','-c','user.email=fixture@example.test','commit','-m','mixed');
    const head=git('rev-parse','HEAD');
    const {validationPlan,checkPlanDocs,checkDocs}=require(join(dir,'scripts/ci-routing.cjs'));
    const draft=validationPlan({head,requested:base,event:'pull_request',draft:true,expectedHead:head});
    const ready=validationPlan({head,requested:base,event:'pull_request',draft:false,expectedHead:head});
    expect(draft).toMatchObject({mode:'L2',docsOnly:false,docsCheck:true});
    expect(ready).toMatchObject({mode:'L3',docsOnly:false,docsCheck:true});
    for(const plan of [draft,ready]) expect(()=>checkPlanDocs(plan)).toThrow(/README.md: invalid link missing.md/);
    expect(()=>checkDocs(base,head)).toThrow(/README.md: invalid link missing.md/);
    writeFileSync(join(dir,'README.md'),'[fixed](package.json)');
    const local=validationPlan({head,requested:base,local:true});
    expect(local).toMatchObject({mode:'L1',docsOnly:false,docsCheck:true});
    expect(()=>checkPlanDocs(local)).not.toThrow();
    git('-c','user.name=CI Fixture','-c','user.email=fixture@example.test','commit','-am','fix link');
    expect(()=>checkDocs(base,git('rev-parse','HEAD'))).not.toThrow();
    const step=workflow.jobs.route.steps.find((step:{name?:string})=>step.name==='Validate documentation links');
    expect(step.if).toBe("steps.scope.outputs.docs_check == 'true'");
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it('defers mixed link failures to Core without masking independent failures', () => {
  const { route, checks, core } = workflow.jobs;
  const links = route.steps.find((step: { id?: string }) => step.id === 'links');
  expect(links['continue-on-error']).toBe("${{ steps.scope.outputs.docs_only == 'false' }}");
  expect(route.outputs.docs_result).toBe('${{ steps.links.outcome }}');
  expect(checks.if).toBe("needs.route.outputs.docs_only == 'false'");
  const verdict = core.steps.find((step: { name?: string }) => step.name === 'Check route and matrix status');
  expect(verdict.env.DOCS_RESULT).toBe('${{ needs.route.outputs.docs_result }}');
  expect(verdict.run).toContain('test "$DOCS_RESULT" = success');
  expect(verdict.run).toContain('test "$CHECKS" = success');
  const plan = route.steps.find((step: { id?: string }) => step.id === 'plan');
  expect(plan.env.CI_LAYOUT).toContain('inputs.layout || vars.FLASH_CI_LAYOUT || (github.head_ref');
});

it('reports a broken link and still reaches the selected business check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-independent-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
    git('init');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync('scripts/ci-routing.cjs', join(dir, 'scripts/ci-routing.cjs'));
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'base');
    mkdirSync(join(dir, 'tests/unit'), { recursive: true });
    writeFileSync(join(dir, 'tests/unit/example.test.ts'), '');
    writeFileSync(join(dir, 'README.md'), '[bad](missing.md)');
    mkdirSync(join(dir, 'node_modules/eslint/bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/eslint/bin/eslint.js'), "console.error('business failure'); process.exitCode = 1;");
    const result = spawnSync(process.execPath, ['scripts/ci-routing.cjs', 'local'], {
      cwd: dir, encoding: 'utf8', env: { ...localFixtureEnv, HEAD_SHA: 'HEAD', BASE_SHA: 'HEAD' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('README.md: invalid link missing.md');
    expect(result.stderr).toContain('business failure');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('does not claim a staged deletion checked when a worktree copy is recreated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-index-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], { cwd: dir });
    git('init', '-q');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync('scripts/ci-routing.cjs', join(dir, 'scripts/ci-routing.cjs'));
    writeFileSync(join(dir, 'README.md'), '# baseline');
    git('add', '.'); git('commit', '-qm', 'base');
    git('rm', '--cached', 'README.md');
    const result = spawnSync(process.execPath, ['scripts/ci-routing.cjs', 'local'], {
      cwd: dir, encoding: 'utf8', env: { ...localFixtureEnv, HEAD_SHA: 'HEAD', BASE_SHA: 'HEAD' },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('"status":"pending"');
    expect(result.stdout).toContain('"indexConflicts":["README.md"]');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('detects newly broken incoming links after removing a previously tracked documentation target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-doc-delete-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], { cwd: dir });
    git('init', '-q');
    mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'docs'));
    copyFileSync('scripts/ci-routing.cjs', join(dir, 'scripts/ci-routing.cjs'));
    writeFileSync(join(dir, 'README.md'), '[guide](docs/guide.md)\n[old](old.md)\n[bad encoding](old%x.md)');
    writeFileSync(join(dir, 'docs/guide.md'), '# guide');
    git('add', '.'); git('commit', '-qm', 'base');
    git('rm', 'docs/guide.md');
    const result = spawnSync(process.execPath, ['scripts/ci-routing.cjs', 'local'], {
      cwd: dir, encoding: 'utf8', env: { ...localFixtureEnv, HEAD_SHA: 'HEAD', BASE_SHA: 'HEAD' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('README.md: invalid link docs/guide.md');
    expect(result.stderr).not.toContain('invalid link old.md');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('checks incoming links from any tracked Markdown to removed code targets without reviving old debt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-incoming-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'src'));
    const script = join(dir, 'scripts/ci-routing.cjs');
    copyFileSync('scripts/ci-routing.cjs', script);
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '[guide](src/guide.ts)\n[old](old.md)');
    writeFileSync(join(dir, 'src/guide.ts'), 'export {};');
    git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    git('mv', 'src/guide.ts', 'src/new.ts'); git('commit', '-qm', 'rename');
    const head = git('rev-parse', 'HEAD');
    const { validationPlan, checkDocs, checkPlanDocs } = require(script);
    const plan = validationPlan({ head, requested: base, event: 'pull_request', draft: true });
    expect(plan).toMatchObject({ docsCheck: true, docsOnly: false });
    expect(() => checkDocs(base, head)).toThrow(/CONTRIBUTING.md: invalid link src\/guide.ts/);
    expect(() => checkPlanDocs(plan)).toThrow(/CONTRIBUTING.md: invalid link src\/guide.ts/);
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '[tag][read\nmore](src/guide.ts)');
    expect(() => checkPlanDocs(plan)).toThrow(/invalid link src\/guide.ts/);
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '[read][A]\n\n[a]: src/guide.ts');
    expect(() => checkPlanDocs(plan)).toThrow(/invalid link src\/guide.ts/);
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '[read][a]\n\n[a]:\n  src/guide.ts');
    expect(() => checkPlanDocs(plan)).toThrow(/invalid link src\/guide.ts/);
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '~~~md\n[example](src/guide.ts)\n~~~\n[unused]: src/guide.ts');
    expect(() => checkPlanDocs(plan)).not.toThrow();
    writeFileSync(join(dir, 'CONTRIBUTING.md'), '[guide](src/new.ts)\n[old](old.md)');
    git('commit', '-qam', 'repair');
    expect(() => checkDocs(base, git('rev-parse', 'HEAD'))).not.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('labels cumulative scope unknown with only a local slice checkpoint', () => {
  withSliceHistory(1, ({ dir, script, base, head }) => {
    mkdirSync(join(dir, 'docs')); writeFileSync(join(dir, 'docs/latest.md'), '# latest\n');
    const run = (cumulative: string) => spawnSync(process.execPath, [script, 'local'], {
      cwd: dir, encoding: 'utf8', env: { ...localFixtureEnv, BASE_SHA: cumulative, SLICE_BASE_SHA: head, HEAD_SHA: 'HEAD' },
    });
    const single = run('');
    expect(single.stdout).toContain('"cumulativeRangeKnown":false');
    expect(single.stdout).toContain('"pendingFiles":null');
    const dual = run(base);
    expect(dual.stdout).toContain('"cumulativeRangeKnown":true');
    expect(dual.stdout).toContain('"pendingFiles":["src/domain/latest.ts","src/domain/prior-0.ts"]');
  });
});

it('includes an earlier changed module reached through an unchanged re-export', () => {
  withSliceHistory(1, ({ domain, git, validationPlan }) => {
    writeFileSync(join(domain, 'price.ts'), 'export const amount = 1;\n');
    writeFileSync(join(domain, 'bridge.ts'), "export { amount } from './price';\n");
    writeFileSync(join(domain, 'cart.ts'), "import { amount } from './bridge';\nexport const total = amount;\n");
    git('add', '.'); git('commit', '-qm', 'bridge baseline'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(domain, 'price.ts'), 'export const amount = 2;\n');
    writeFileSync(join(domain, 'prior-0.ts'), 'export const independent = true;\n');
    git('commit', '-qam', 'prior edits'); const sliceBase = git('rev-parse', 'HEAD');
    writeFileSync(join(domain, 'cart.ts'), "import { amount } from './bridge';\nexport const total = amount * 2;\n");
    git('commit', '-qam', 'latest'); const head = git('rev-parse', 'HEAD');
    const plan = validationPlan({ head, requested: base, sliceRequested: sliceBase, local: true });
    expect(plan.feedback.files).toEqual(['src/domain/cart.ts', 'src/domain/price.ts']);
    expect(plan.pendingFiles).toEqual(['src/domain/prior-0.ts']);
    writeFileSync(join(domain, 'cart.ts'), "import { amount } from /* stable */ './bridge';\nexport const total = amount * 2;\n");
    const annotated = validationPlan({ head, requested: base, sliceRequested: sliceBase, local: true });
    expect(annotated.feedback.files).toEqual(plan.feedback.files);
    expect(annotated.pendingFiles).toEqual(plan.pendingFiles);
  });
});

function withWhitespaceFixture(runScenario: (fixture: {
  dir: string; doc: string; git: (...args: string[]) => string; run: () => import('node:child_process').SpawnSyncReturns<string>;
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-untracked-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'docs'));
    const script = join(dir, 'scripts/ci-routing.cjs'); copyFileSync('scripts/ci-routing.cjs', script);
    git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    const doc = join(dir, 'docs/new.md'); writeFileSync(doc, 'test   \n');
    const run = () => spawnSync(process.execPath, [script, 'local'], { cwd: dir, encoding: 'utf8', env: { ...localFixtureEnv, BASE_SHA: base, HEAD_SHA: 'HEAD' } });
    runScenario({ dir, doc, git, run });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it('checks untracked whitespace without modifying the real index', () => {
  withWhitespaceFixture(({ doc, git, run }) => {
    const prior = git('status', '--porcelain');
    expect(run().status).toBe(1);
    expect(git('status', '--porcelain')).toBe(prior);
    writeFileSync(doc, 'test\n'); expect(run().status).toBe(0);
  });
});

it('keeps staged and committed added-file whitespace checks', () => {
  withWhitespaceFixture(({ git, run }) => {
    git('add', 'docs/new.md'); expect(run().status).toBe(1);
    git('commit', '-qm', 'bad whitespace'); expect(run().status).toBe(1);
  });
});
