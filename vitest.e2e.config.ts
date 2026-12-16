import { defineConfig } from 'vitest/config';

// The end to end tests: Moss on the dev server of Enigma, in system Chrome. Run them with "pnpm e2e".
export default defineConfig({
  test: {
    name: 'e2e',
    include: ['e2e/**/*.e2e.test.ts'],
    globalSetup: ['e2e/setup.ts'],
    environment: 'node',
    execArgv: ['--disable-warning=ExperimentalWarning'],
    testTimeout: 90_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
