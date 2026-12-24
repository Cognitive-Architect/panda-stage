import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { withChromiumPage, type ChromiumPage } from '../fixtures/real-chromium';
import { decodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

// R07/#2232 targeted actual compositor check. Run on a computer with Chromium:
// PANDA_STAGE_REAL_PRIORITY_ROI=1 pnpm test:integration tests/integration/episode1-priority-roi-browser.test.ts
// No extra CI prerequisite; Electron installed-window/physical screen/real clip
// is deliberately not asserted by this opt-in synthetic browser verification.
async function evaluate<T>(page: ChromiumPage, expression: string): Promise<T> {
  const result = await page.call<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value as T;
}
async function waitFor<T>(page: ChromiumPage, expression: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 80; i++) {
    const result = await evaluate<T>(page, expression);
    if (result) return result;
    await delay(100);
  }
  throw new Error('Compositor predicate not reached: ' + expression);
}
async function click(page: ChromiumPage, label: string) {
  const selector = `[...document.querySelectorAll('button')].find(el => el.textContent===${JSON.stringify(label)} && !el.disabled)`;
  await waitFor(page, `Boolean(${selector})`);
  await evaluate(page, `${selector}.click()`);
}
type LaneSample = { id: string; version: string; availability: string; decoded?: string; points: [number, number][] };
type Roi = { jobId: string; frame: string; opportunity: string; lanes: LaneSample[] };

async function capture(page: ChromiumPage, frame: number, ready: boolean) {
  await waitFor(page, `Boolean(document.querySelector('[data-observation-frame="${frame}"]'))`);
  await evaluate(page, `document.querySelector('[data-observation-frame="${frame}"]').scrollIntoView({block:'center'})`);
  await waitFor(page, `(() => {
    const roi = document.querySelector('[data-observation-frame="${frame}"]');
    const images = [...roi.querySelectorAll('img')];
    return images.every(img => img.complete && img.naturalWidth===64 && img.closest('figure').dataset.observationDecode==='decoded') &&
      roi.dataset.observationViewportOpportunity===${JSON.stringify(ready ? 'observed' : 'unknown')};
  })()`);
  // captureScreenshot sees the composited surface, not source image bytes.
  // ROI coordinates are read before and after capture so a changed generation,
  // relayout or second target cannot be substituted for this screenshot.
  const describe = `(() => {
    const roi = document.querySelector('[data-observation-frame="${frame}"]');
    if (!roi) return null;
    return { jobId:roi.dataset.observationJob, frame:roi.dataset.observationFrame, opportunity:roi.dataset.observationViewportOpportunity,
      lanes:[...roi.querySelectorAll('figure[data-observation-lane]')].map(lane => {
        const img=lane.querySelector('img'), r=img?.getBoundingClientRect();
        const points=r?[[Math.floor(r.left+r.width/2),Math.floor(r.top+r.height/2)],[Math.floor(r.left+r.width/8),Math.floor(r.top+r.height/8)]]:[];
        if(points.some(([x,y])=>document.elementFromPoint(x,y)!==img)) throw Error('ROI clipped or covered');
        return {id:lane.dataset.observationLane,version:lane.dataset.observationVersion,availability:lane.dataset.observationAvailability,
          decoded:lane.dataset.observationDecode,points};
      }) };
  })()`;
  const before = await evaluate<Roi>(page, describe);
  const { data } = await page.call<{ data: string }>('Page.captureScreenshot', { format: 'png', fromSurface: true });
  expect(await evaluate<Roi>(page, describe)).toEqual(before);
  const screenshot = decodeRgbaPng(Buffer.from(data, 'base64'));
  const pixels = before.lanes.map(lane => lane.points.map(([x, y]) =>
    [...screenshot.data.slice((y * screenshot.width + x) * 4, (y * screenshot.width + x) * 4 + 4)]));
  // Look for the missing lane's solid F95 marker anywhere in the
  // composited viewport, not merely absence of an <img> element.
  let yellowPixels = 0;
  for (let offset = 0; offset < screenshot.data.length; offset += 4) {
    if (screenshot.data[offset] === 221 && screenshot.data[offset + 1] === 187 &&
        screenshot.data[offset + 2] === 34 && screenshot.data[offset + 3] === 255) yellowPixels++;
  }
  return { ...before, pixels, yellowPixels };
}

it.skipIf(process.env.PANDA_STAGE_REAL_PRIORITY_ROI !== '1')('renders the exact two priority ROI lanes in real Chromium and rejects stale or absent lanes', async () => {
  const { build } = await import('vite');
  const result = await build({ configFile: false, mode: 'development', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    build: { write: false, minify: false, lib: { entry: path.resolve('tests/fixtures/episode1-priority-roi-harness.tsx'),
      name: 'EpisodePriorityRoiHarness', formats: ['iife'] } } });
  const output = Array.isArray(result) ? result[0] : result;
  if (!output || !('output' in output)) throw new Error('No browser harness');
  const chunk = output.output.find(item => item.type === 'chunk');
  const css = output.output.flatMap(item => item.type === 'asset' && item.fileName.endsWith('.css') ? [String(item.source)] : []).join('\n');
  if (!chunk || chunk.type !== 'chunk' || !css.includes('rehearsal-priority-previews')) throw new Error('Missing production panel or CSS');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'panda-episode-priority-roi-'));
  try {
    const file = path.join(dir, 'priority.html');
    await writeFile(file, `<!doctype html><style>body{margin:16px;width:740px;background:#303030;color:white}${css}</style><div id="mount"></div>
      <script>globalThis.process={env:{NODE_ENV:'development'}};</script><script>${chunk.code.replace(/<\/script/gi, '<\\/script')}</script>`);
    await withChromiumPage(pathToFileURL(file).href, dir, async page => {
      await page.call('Emulation.setDeviceMetricsOverride', { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
      await click(page, '连看 5 秒');
      await click(page, '查看 F89 对照');
      const first = await capture(page, 89, true);
      expect(first.jobId).toEqual(await evaluate(page, 'roiHarness.jobForFrame(89)'));
      expect(first.lanes.map(lane => [lane.id, lane.version, lane.availability])).toEqual([
        ['01000000-0000-4000-8000-000000000001', '1', 'readable'], ['01000000-0000-4000-8000-000000000002', '7', 'readable'],
      ]);
      expect(first.pixels).toEqual([[[221, 51, 17, 255], [16, 16, 16, 255]], [[51, 119, 221, 255], [238, 238, 238, 255]]]);
      // Old F89 bytes arrive only after F95 has its own two visible lanes.
      await click(page, '收起优先画格');
      await evaluate(page, 'roiHarness.delayed()');
      await click(page, '查看 F89 对照');
      await waitFor(page, 'roiHarness.hasPending()');
      await evaluate(page, 'roiHarness.render(95)');
      await click(page, '连看 5 秒');
      await click(page, '查看 F95 对照');
      const second = await capture(page, 95, true);
      expect(second.jobId).toEqual(await evaluate(page, 'roiHarness.jobForFrame(95)'));
      expect(second.jobId).not.toBe(first.jobId);
      expect(second.pixels).toEqual([[[17, 187, 85, 255], [16, 16, 16, 255]], [[221, 187, 34, 255], [238, 238, 238, 255]]]);
      expect(second.yellowPixels).toBeGreaterThan(1000);
      await evaluate(page, 'roiHarness.resolveOld()');
      await waitFor(page, 'roiHarness.oldResolved()');
      await delay(100);
      expect(await capture(page, 95, true)).toEqual(second);
      // Missing second lane is not drawn from its prior screenshot or source.
      await click(page, '收起优先画格');
      await evaluate(page, 'roiHarness.missing()');
      await click(page, '查看 F95 对照');
      const partial = await capture(page, 95, false);
      expect(partial.jobId).toBe(second.jobId);
      expect(partial.lanes.map(lane => [lane.version, lane.availability])).toEqual([['1', 'readable'], ['7', 'missing']]);
      expect(partial.pixels).toEqual([second.pixels[0], []]);
      expect(partial.yellowPixels).toBe(0);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);
