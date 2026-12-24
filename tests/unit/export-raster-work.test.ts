import { expect, it } from 'vitest';
import { countExportCapture, mergeRasterWork, ExportCaptureWorkSchema, type ExportCaptureWork } from '../../src/shared/export-production-check';
it('separates measured capture classifications from unknown legacy receipts and independent timing', () => {
  const measured: ExportCaptureWork = { acceptedCaptures: 0, stages: {} };
  countExportCapture(measured, { primaryDrawMs: 1 }, { paint: 'full', composition: 'observation-crop', readback: 'png' });
  countExportCapture(measured, undefined, { paint: 'clipped', composition: 'full-output', readback: 'patch-raw' });
  countExportCapture(measured, undefined, { paint: 'unchanged', composition: 'full-output', readback: 'unchanged-raw' });
  countExportCapture(measured);
  const legacy: ExportCaptureWork = { acceptedCaptures: 2, stages: {} };
  expect(ExportCaptureWorkSchema.parse(measured).raster).toEqual({ measured: 3,
    paint: { full: 1, clipped: 1, unchanged: 1 }, composition: { 'observation-crop': 1, 'full-output': 2 },
    readback: { png: 1, 'patch-raw': 1, 'unchanged-raw': 1 } });
  expect(mergeRasterWork([measured, legacy])).toEqual({ ...measured.raster, acceptedCaptures: 6 });
  expect(mergeRasterWork([legacy])).toBeUndefined();
});
