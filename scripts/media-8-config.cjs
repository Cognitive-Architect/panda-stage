// Local candidate only. Use a manually verified, unpacked release; no downloads
// during packaging or at runtime. Fail before building on an incomplete pair.
// In an isolated Windows test environment (same app identity as production):
//   verify the ZIP in media-8-notice.txt, extract, then set PANDA_STAGE_MEDIA_8_DIR
//   to the absolute folder containing bin, LICENSE and README.txt.
//   pnpm build && node scripts/build-distribution.cjs --media-8
//   node scripts/verify-gate-a.cjs --media-8
// Installation, full media compatibility and source redistribution remain separate.
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('js-yaml');
const { checkMedia8 } = require('./media-8-pins.cjs');
const base = load(fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8'));
const pair = checkMedia8(process.env.PANDA_STAGE_MEDIA_8_DIR, false);
const afterPack = require('./pack-volume-probe.cjs');

module.exports = {
  ...base,
  directories: { ...base.directories, output: 'release/media-8' },
  win: { ...base.win, artifactName: 'Panda-Stage-${version}-Media8-Windows-${arch}.${ext}' },
  extraResources: [
    ...base.extraResources.filter(row => !pair.some(file => file.to === row.to))
      .map(row => row.to === 'licenses' ? { ...row, filter: ['**/*', '!FFMPEG-NOTICE.txt'] } : row),
    ...pair,
    { from: 'scripts/media-8-notice.txt', to: 'licenses/FFMPEG-NOTICE.txt' },
  ],
  async afterPack(context) {
    await afterPack(context);
    checkMedia8(path.join(context.appOutDir, 'resources'), true);
  },
};
