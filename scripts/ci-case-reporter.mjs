import { writeFileSync } from 'node:fs';
import process from 'node:process';

function titlePath(test) {
  const titles = [test.name];
  for (let parent = test.parent; parent.type === 'suite'; parent = parent.parent) titles.unshift(parent.name);
  return titles;
}

/** Snapshot Vitest's own selected cases before execution mutates task state.
 * This runs inside the existing test process, not a second collection run. */
export default class CiCaseReporter {
  collected = new Map();

  onTestModuleCollected(module) {
    for (const test of module.children.allTests()) {
      // Vitest already resolves inherited suite selection in each case's mode.
      // Do not overwrite a child's explicit todo inside a skipped suite.
      this.collected.set(test.id, { id: test.id, file: module.relativeModuleId.replaceAll('\\', '/'), name: test.fullName, titlePath: titlePath(test), mode: test.options.mode });
    }
  }

  onTestRunEnd(modules) {
    const completed = [], fileTimings = [];
    for (const module of modules) {
      // Some failed or never executed modules have no timing diagnostic.
      // Do not interfere with the existing collection/completion evidence.
      try {
        const diagnostic = module.diagnostic();
        if (diagnostic) {
          const timing = { file:module.relativeModuleId.replaceAll('\\','/'),
            environmentSetupMs:diagnostic.environmentSetupDuration, prepareMs:diagnostic.prepareDuration,
            collectMs:diagnostic.collectDuration, setupMs:diagnostic.setupDuration, testsMs:diagnostic.duration };
          if (Object.entries(timing).every(([key,value]) => key === 'file' || (Number.isFinite(value) && value >= 0))) fileTimings.push(timing);
        }
      } catch { /* diagnostic only */ }
      for (const test of module.children.allTests()) {
        const result = test.result();
        completed.push({ id: test.id, file: module.relativeModuleId.replaceAll('\\', '/'), name: test.fullName, titlePath: titlePath(test),
          state: result.state, reason: result.state === 'skipped' ? result.note ?? null : null });
      }
    }
    if (!process.env.CI_CASE_RECEIPT) throw Error('Missing CI_CASE_RECEIPT');
    writeFileSync(process.env.CI_CASE_RECEIPT, JSON.stringify({ collected: [...this.collected.values()], completed, fileTimings }));
  }
}
