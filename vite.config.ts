import { readFileSync } from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { thirdPartyNotices } from './vite/notices.ts';
import { plainEntities } from './vite/plain-entities.ts';
import { rumiDesign } from './vite/rumi-design.ts';

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

export default defineConfig({
  // Rumi serves the app at the root of its own origin: http://moss.localhost:<port>/.
  base: '/',
  plugins: [rumiDesign(), plainEntities(), react(), tailwindcss(), thirdPartyNotices()],
  define: {
    // The version of Moss for the hello to the kernel (main.tsx).
    'import.meta.env.MOSS_VERSION': JSON.stringify(version),
  },
  build: {
    // Release builds have no source maps. The page must not reveal the source.
    sourcemap: false,
    target: 'es2023',
    // Some language grammars of Shiki are large. Each one loads only for its own files.
    chunkSizeWarningLimit: 1000,
  },
  server: {
    // For local work on the look. The data comes only inside Rumi (a ticket of the desktop).
    host: '127.0.0.1',
    port: 7378,
    strictPort: true,
  },
});
