import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The Forge client build: src/client → dist/app (copied into rpf's assets/forge-app/app by the rpf build).
 * Source maps stay off in the shipped build (they'd repeat every library's source).
 */
export default defineConfig({
    root: resolve(import.meta.dirname, 'src/client'),
    base: '/',
    plugins: [react(), tailwindcss()],
    resolve: {
        alias: {
            '@': resolve(import.meta.dirname, 'src/client'),
            // The brand logo is the host kit's (packages/portal-host/src/components/ui/logo.jsx, our own code):
            // imported, not copied, so its generated geometry can't drift. Its `cn` import maps to ours.
            '@brand': resolve(import.meta.dirname, '../portal-host/src/components/ui'),
            cn: resolve(import.meta.dirname, 'src/client/lib/cn.ts'),
        },
        // One React: files outside this package must not pull the host's own react shim.
        dedupe: ['react', 'react-dom'],
    },
    server: { fs: { allow: [resolve(import.meta.dirname, '..')] } },
    build: {
        outDir: resolve(import.meta.dirname, 'dist/app'),
        emptyOutDir: true,
        sourcemap: false,
        chunkSizeWarningLimit: 1500,
    },
});
