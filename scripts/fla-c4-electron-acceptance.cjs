#!/usr/bin/env node
/**
 * C4 real-corpus routing receipt runner. Private FLA bytes stay under the
 * approved root; the receipt contains bounded metadata only.
 */

'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, writeFileSync } = require('node:fs');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const JSZip = require('jszip');

const CONTROLS = [
  {
    id: 'strict-raster',
    basename: '\u6587\u4ef6.fla',
    sha256: '84682edcd49b8fcc072ae740188677bae9d7d0fd603b8bed51a7ac4ddeb3119f',
    expectedMediaCount: 158,
    recovered: false,
    expectedGraphical: true,
  },
  {
    id: 'recovered-raster',
    basename: '\u6c99\u96d5\u8868\u60c5\u5927\u5168\uff08\u514d\u8d39\u5206\u4eab\uff0c\u77ed\u5267\u614e\u7528\uff09.fla',
    sha256: 'd7d92d3f38eaf3fbac812f991b1a9e7239480afaafb4bddf7e62a374355ebc59',
    expectedMediaCount: 128,
    recovered: true,
    expectedGraphical: true,
  },
  {
    id: 'recovered-structure-first',
    basename: '\u5411\u53f3\u8d70.fla',
    sha256: '79f2cf9895997226512e3f2d59c288f183bcd7497a9c4d96112b03fdd7e98098',
    expectedMediaCount: 0,
    recovered: true,
    expectedGraphical: true,
  },
];

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root') args.root = argv[++index];
    else if (argv[index] === '--out') args.out = argv[++index];
  }
  return args;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseJsonLine(stdout) {
  for (const line of String(stdout).split(/\r?\n/u).reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* Electron diagnostics may surround the receipt. */ }
  }
  return null;
}

function outsideApprovedRoot(root, out) {
  const rel = relative(root, out);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
}

function directoryNames(root) {
  return readdirSync(root, { withFileTypes: true })
    .map((entry) => `${entry.isDirectory() ? 'd' : 'f'}:${entry.name}`)
    .sort();
}

function runProbe({ sourcePath, control, userData, logBase, repoRoot, electronPath, probeScript }) {
  const child = spawnSync(electronPath, [
    probeScript,
    '--source', sourcePath,
    '--original-sha256', control.sha256,
    ...(control.expectedMediaCount > 0 ? ['--expect-raster'] : []),
    ...(control.expectedGraphical ? ['--expect-graphical'] : []),
    '--user-data', userData,
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, VITE_DEV_SERVER_URL: '' },
  });
  const stdout = String(child.stdout || '');
  const stderr = String(child.stderr || '');
  writeFileSync(`${logBase}.stdout.log`, stdout, { encoding: 'utf8', flag: 'wx' });
  writeFileSync(`${logBase}.stderr.log`, stderr, { encoding: 'utf8', flag: 'wx' });
  return {
    result: parseJsonLine(stdout),
    processExitCode: child.status,
    timedOut: child.error?.code === 'ETIMEDOUT',
    stderrTail: stderr.slice(-2_000),
  };
}

function bounded(control, probe) {
  const response = probe.result?.response;
  const sourceSha256Before = probe.result?.sourceSha256Before ?? null;
  const sourceSha256After = probe.result?.sourceSha256After ?? null;
  const sourceSha256Inspected = response?.trace?.originalSourceSha256 ?? null;
  const sourceHashInvariance = [sourceSha256Before, sourceSha256After, sourceSha256Inspected]
    .some(hash => hash !== null && hash !== control.sha256) ? 'FAIL' :
    sourceSha256Before === null || sourceSha256After === null || (response?.ok && sourceSha256Inspected === null) ? 'UNKNOWN' : 'PASS';
  return {
    id: control.id,
    basename: control.basename,
    originalSha256: control.sha256,
    processExitCode: probe.processExitCode,
    timedOut: probe.timedOut,
    sourceSha256Before,
    sourceSha256After,
    sourceSha256Inspected,
    sourceHashInvariance,
    route: response?.route ?? 'blocked',
    mediaCount: response?.mediaCount ?? null,
    recoveryApplied: response?.trace?.recoveryApplied ?? false,
    ingestMode: response?.trace?.ingestMode ?? null,
    catalog: response?.catalog ?? null,
    workbench: response?.workbench ?? null,
    releaseAccepted: response?.releaseAccepted ?? false,
    projectMutation: response?.projectMutation ?? 'UNKNOWN',
    error: response?.error,
    stderrTail: probe.result ? undefined : probe.stderrTail,
  };
}

async function makeNoTargetFla(outPath) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="550" height="400" frameRate="24">
</DOMDocument>`);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  writeFileSync(outPath, bytes, { flag: 'wx' });
  return sha256(bytes);
}

function unifiedControlPassed(control, { expectedMediaCount, recovered, expectedGraphical }) {
  if (control?.processExitCode !== 0 || control.route !== 'unified' || control.mediaCount !== expectedMediaCount ||
      control.recoveryApplied !== recovered || !control.catalog?.ok || !Number.isInteger(control.catalog.targetCount) ||
      control.projectMutation !== 'NONE' || control.sourceHashInvariance !== 'PASS' ||
      control.sourceSha256Inspected !== control.originalSha256 || !control.releaseAccepted ||
      !control.workbench?.integratedReviewVisible || control.workbench.f3Present || control.workbench.stageAPresent || control.workbench.successInterstitialPresent) return false;
  return (control.workbench.rasterCount > 0) === (expectedMediaCount > 0) &&
    (control.workbench.snapshotCount + control.workbench.sequenceCount > 0) === expectedGraphical &&
    (control.catalog.targetCount > 0) === expectedGraphical;
}

function summarizeStatus(observations, field, failed, passed) {
  return observations.some(item => item[field] === failed) ? failed :
    observations.every(item => item[field] === passed) ? passed : 'UNKNOWN';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.root || !args.out) {
    throw new Error('Usage: node scripts/fla-c4-electron-acceptance.cjs --root "D:\\\u8868\u60c5\u5408\u96c6" --out "<new-receipt-in-existing-external-directory.json>"');
  }
  const root = realpathSync.native(resolve(args.root));
  const requestedOut = resolve(args.out);
  // Resolve the existing parent before any writes; never create directories
  // through the requested path until it is proven external to the corpus.
  const outputParent = realpathSync.native(dirname(requestedOut));
  const out = join(outputParent, basename(requestedOut));
  if (!outsideApprovedRoot(root, out)) throw new Error('--out must be outside the approved corpus root');

  // Reserve a new receipt without truncating an existing file, and keep that
  // same handle until publication. All subsidiary writes are per-run.
  const receiptFd = openSync(out, 'wx', 0o600);
  try {
    await runAcceptance(root, out, receiptFd, mkdtempSync(join(outputParent, 'fla-c4-run-')));
  } finally {
    closeSync(receiptFd);
  }
}

async function runAcceptance(root, out, receiptFd, outputRoot) {
  const logsDir = join(outputRoot, 'electron-logs');
  const userDataRoot = join(outputRoot, 'electron-user-data');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(userDataRoot, { recursive: true });

  const namesBefore = directoryNames(root);
  const repoRoot = resolve(__dirname, '..');
  const electronPath = require('electron');
  const probeScript = resolve(__dirname, 'fla-c4-electron-probe.cjs');
  const results = [];
  for (const control of CONTROLS) {
    const sourcePath = join(root, control.basename);
    const probe = runProbe({
      sourcePath,
      control,
      userData: join(userDataRoot, control.id),
      logBase: join(logsDir, control.id),
      repoRoot,
      electronPath,
      probeScript,
    });
    results.push(bounded(control, probe));
  }

  const repeats = [];
  for (const control of CONTROLS.filter((item) => item.recovered)) {
    const sourcePath = join(root, control.basename);
    const probe = runProbe({
      sourcePath,
      control,
      userData: join(userDataRoot, `${control.id}-repeat`),
      logBase: join(logsDir, `${control.id}-repeat`),
      repoRoot,
      electronPath,
      probeScript,
    });
    const repeated = bounded(control, probe);
    const first = results.find((item) => item.id === control.id);
    repeats.push({
      id: control.id,
      firstRoute: first?.route,
      secondRoute: repeated.route,
      deterministicRoute: first?.route === repeated.route &&
        first?.catalog?.targetCount === repeated.catalog?.targetCount &&
        first?.mediaCount === repeated.mediaCount &&
        first?.recoveryApplied === repeated.recoveryApplied,
      sourceSha256Before: repeated.sourceSha256Before,
      sourceSha256After: repeated.sourceSha256After,
      sourceSha256Inspected: repeated.sourceSha256Inspected,
      sourceHashInvariance: repeated.sourceHashInvariance,
      projectMutation: repeated.projectMutation,
      releaseAccepted: repeated.releaseAccepted,
      passed: unifiedControlPassed(repeated, control),
    });
  }

  const noTargetPath = join(outputRoot, 'synthetic-no-target.fla');
  const noTargetHash = await makeNoTargetFla(noTargetPath);
  const noTargetControl = {
    id: 'synthetic-no-target',
    basename: 'synthetic-no-target.fla',
    sha256: noTargetHash,
    expectedMediaCount: 0,
    recovered: false,
    expectedGraphical: false,
  };
  const noTargetProbe = runProbe({
    sourcePath: noTargetPath,
    control: noTargetControl,
    userData: join(userDataRoot, 'synthetic-no-target'),
    logBase: join(logsDir, 'synthetic-no-target'),
    repoRoot,
    electronPath,
    probeScript,
  });
  const noTarget = bounded(noTargetControl, noTargetProbe);
  const namesAfter = directoryNames(root);

  const strictRaster = results.find((item) => item.id === 'strict-raster');
  const recoveredRaster = results.find((item) => item.id === 'recovered-raster');
  const structureFirst = results.find((item) => item.id === 'recovered-structure-first');
  const observations = [...results, ...repeats, noTarget];
  const projectMutationBeforeConfirm = summarizeStatus(observations, 'projectMutation', 'CHANGED', 'NONE');
  const receipt = {
    schemaVersion: 'fla-v1.5-c4-electron-acceptance/2',
    execution: {
      approvedCorpusPolicy: 'D:\\\u8868\u60c5\u5408\u96c6 only; three exact-hash top-level controls',
      sourceRootRecorded: false,
      privateVisualBytesRecorded: false,
      parserPath: 'real Electron unified FLA workbench, production inspection and target directory',
      projectMutation: projectMutationBeforeConfirm,
    },
    controls: results,
    repeats,
    syntheticNoTarget: noTarget,
    summary: {
      gateA: unifiedControlPassed(strictRaster, CONTROLS[0]) ? 'PASS' : 'FAIL',
      gateB: unifiedControlPassed(recoveredRaster, CONTROLS[1]) ? 'PASS' : 'FAIL',
      gateC: unifiedControlPassed(structureFirst, CONTROLS[2]) ? 'PASS' : 'FAIL',
      gateD: unifiedControlPassed(noTarget, noTargetControl) && noTarget.catalog.targetCount === 0 ? 'PASS' : 'FAIL',
      gateE: repeats.every((item) => item.deterministicRoute && item.passed) && JSON.stringify(namesBefore) === JSON.stringify(namesAfter) ? 'PASS' : 'FAIL',
      sourceHashInvariance: summarizeStatus(observations, 'sourceHashInvariance', 'FAIL', 'PASS'),
      sourceDirectoryArtifacts: JSON.stringify(namesBefore) === JSON.stringify(namesAfter) ? 'NONE' : 'CHANGED',
      projectMutationBeforeConfirm,
      maintainerHumanAcceptance: 'PENDING',
    },
  };
  writeFileSync(receiptFd, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  process.stdout.write(`fla-c4-electron-acceptance: wrote receipt -> ${out} (run files: ${outputRoot})\n`);
  if (Object.values(receipt.summary).includes('FAIL')) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`fla-c4-electron-acceptance: ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
