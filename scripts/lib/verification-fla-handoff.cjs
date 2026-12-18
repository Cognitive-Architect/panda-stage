'use strict';

const unifiedReview = '[data-testid="fla-review-session"][data-workbench-route="unified"]';
const candidate = kind => `${unifiedReview} [data-testid="fla-review-assets-panel"]:not([hidden]) [data-testid="fla-c03-candidate-grid"] > li[data-candidate-kind="${kind}"]`;
const readyReview = `${unifiedReview} [data-testid="fla-c03-catalog-progress"][data-phase="ready"]`;

async function readUnifiedFlaHandoff(window, waitForSelector) {
  await waitForSelector(window, readyReview, 60_000);
  return window.webContents.executeJavaScript(`(() => ({
    integratedReviewVisible: document.querySelector(${JSON.stringify(unifiedReview)})?.checkVisibility({ visibilityProperty: true }),
    stageAPresent: Boolean(document.querySelector('[data-stage-a-state="inspecting"]')),
    f3Present: Boolean(document.querySelector('[data-testid="fla-stage-f3-blocked"]')),
    rasterCount: document.querySelectorAll(${JSON.stringify(candidate('raster'))}).length,
    snapshotCount: document.querySelectorAll(${JSON.stringify(candidate('snapshot'))}).length,
    sequenceCount: document.querySelectorAll(${JSON.stringify(candidate('sequence'))}).length,
    successInterstitialPresent: Boolean(document.querySelector('[data-testid="fla-stage-a-success"], [data-testid="fla-review-success"]')),
  }))()`);
}

function sourceHashStatus(expected, before, inspected, after) {
  const hashes = [before, inspected, after];
  if (hashes.some(hash => hash && hash !== expected)) return 'FAIL';
  return hashes.every(Boolean) ? 'PASS' : 'UNKNOWN';
}

module.exports = { unifiedReview, candidate, readUnifiedFlaHandoff, sourceHashStatus };
