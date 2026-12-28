import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Adds Tailwind's licence to the build. Its base styles are in the CSS, but its own plugin
 * inlines them before Vite sees the package, so `build.license` does not list it.
 */
function tailwindLicense(): Plugin {
  const manifest = createRequire(import.meta.url).resolve('tailwindcss/package.json');
  return {
    name: 'tailwind-license',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'tailwindcss-license.txt',
        source: fs.readFileSync(path.join(path.dirname(manifest), 'LICENSE')),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), tailwindLicense()],
  resolve: {
    alias: {
      '@eku-pi/shared': path.resolve(import.meta.dirname, '../../packages/shared/src/index.ts'),
    },
  },
  // The licence texts of the bundled packages and fonts ship with the app.
  build: {
    license: { fileName: 'third-party-licenses.md' },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.EKU_API_URL ?? 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
});
