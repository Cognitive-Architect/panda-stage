const { readFileSync } = require('node:fs');
const path = require('node:path');
const { load } = require('js-yaml');

const base = load(readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8'));
const productName = 'Panda Stage Arsenal';

module.exports = {
  ...base,
  appId: 'com.pandastage.arsenal.preview',
  productName,
  extraMetadata: { ...base.extraMetadata, productName, name: 'panda-stage-arsenal' },
  directories: { ...base.directories, output: 'release/arsenal-preview' },
  extraResources: base.extraResources.map(item => item.to === 'automation/panda-live.cmd'
    ? { ...item, from: 'resources/automation/arsenal-live.cmd' } : item),
  win: { ...base.win, artifactName: 'Panda-Stage-Arsenal-${version}-Windows-${arch}.${ext}' },
  nsis: { ...base.nsis, createDesktopShortcut: false, createStartMenuShortcut: false, runAfterFinish: false },
};
