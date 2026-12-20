import { defineConfig } from 'vite';

// Resolve the shared ssh-tools status schema from the same source as vue-tsc.
export default defineConfig({ resolve: { tsconfigPaths: true } });
