import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['tests/helpers/windows-volume-vitest-setup.ts'],
    include: ['tests/integration/**/*.test.ts'],
  },
});
