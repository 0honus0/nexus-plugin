import { defineConfig } from 'vite';

// Resolve the shared remote-tools status schema from the same source as vue-tsc.
export default defineConfig({ resolve: { tsconfigPaths: true } });
