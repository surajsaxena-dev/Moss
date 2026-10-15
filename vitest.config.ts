import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // No Web Storage in Node: Moss reads its settings as a page with blocked storage does.
    // (Without a file, Node 25 gives a storage that throws, and it prints a warning.)
    execArgv: ['--no-experimental-webstorage'],
  },
});
