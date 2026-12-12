'use strict';

const { join } = require('node:path');
const { dialog } = require('electron');
const { ProjectService } = require('../../dist-electron/main/services/ProjectService.js');
const { openProjectCenter } = require('./verification-menus.cjs');

// Seed a disposable empty project through the production service. New Project
// dialog validation is not under test here. The real Project Center/chooser and
// production open IPC still load the data, just as with the FLA chooser fixtures.
async function openEmptyFlaProject(window, acceptanceRoot, projectName, waitForSelector) {
  const projectRoot = join(acceptanceRoot, projectName + '.pandastage');
  await new ProjectService().create(projectRoot, { name: projectName });
  const currentEditor = await window.webContents.executeJavaScript(
    'Boolean(document.querySelector(\'[data-testid="editor-layout"]\'))',
  );
  if (currentEditor) await openProjectCenter(window);

  const originalChooser = dialog.showOpenDialog;
  let choseFixture = false;
  dialog.showOpenDialog = function chooseFixture(...args) {
    const options = args.at(-1);
    if (!choseFixture && options?.properties?.includes('openDirectory')) {
      choseFixture = true;
      return Promise.resolve({ canceled: false, filePaths: [projectRoot] });
    }
    return originalChooser.apply(this, args);
  };
  try {
    const open = '[data-testid="project-center-screen"] [data-testid="open-project"]:enabled';
    await waitForSelector(window, open);
    await window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(open)}).click()`);
    await waitForSelector(window, '[data-testid="editor-layout"]');
    if (!choseFixture) throw new Error('Production Project Center did not open the fixture chooser.');
  } finally {
    dialog.showOpenDialog = originalChooser;
  }
  const assetsTab = '[data-testid="resource-activity-tabs"] [data-activity="assets"]:enabled';
  await waitForSelector(window, assetsTab);
  await window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(assetsTab)}).click()`);
  await waitForSelector(window, '[data-testid="asset-browser-view"]');
  return { projectName, projectRoot };
}
module.exports = { openEmptyFlaProject };
