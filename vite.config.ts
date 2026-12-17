import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { mossDesign } from './vite/design.ts';
import { thirdPartyNotices } from './vite/notices.ts';
import { plainEntities } from './vite/plain-entities.ts';

export default defineConfig({
  // Moss.app and the dev server serve the page at the root of their own origin.
  base: '/',
  plugins: [mossDesign(), plainEntities(), react(), tailwindcss(), thirdPartyNotices()],
  resolve: {
    // The client of Enigma (src/engine). The screens import it as "@engine".
    alias: [
      {
        find: /^@engine$/,
        replacement: fileURLToPath(new URL('./src/engine/index.ts', import.meta.url)),
      },
    ],
  },
  build: {
    // Release builds have no source maps. The page must not reveal the source.
    sourcemap: false,
    target: 'es2023',
    // Some language grammars of Shiki are large. Each one loads only for its own files.
    chunkSizeWarningLimit: 1000,
  },
  server: {
    // For local work on the look. The engine comes only with a dev server token (#enigma=...).
    host: '127.0.0.1',
    port: 7378,
    strictPort: true,
  },
});
