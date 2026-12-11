import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/test/*.test.ts'],
    // Every test file gets an own pid no fixture can equal (see the file's header).
    setupFiles: ['./src/test/pin-own-pid.setup.ts'],
    exclude: ['src/test/suite/**', 'src/test/extension.test.ts', 'src/test/runTest.ts'],
  },
});
