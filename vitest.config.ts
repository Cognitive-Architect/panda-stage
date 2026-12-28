import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['tests/helpers/windows-volume-vitest-setup.ts'],
    setupFiles: ['tests/helpers/paper-geometry-vitest-setup.ts'],
    include: ['tests/unit/**/*.test.ts', 'tests/contract/**/*.test.ts'],
  },
});
