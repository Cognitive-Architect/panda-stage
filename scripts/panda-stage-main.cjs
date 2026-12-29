// Bundling this CommonJS entry leaves service initialization inside the
// function. Reading the bundle alone must not start a second editor.
module.exports = function startMain() {
  return require('../src/main/index.ts');
};
