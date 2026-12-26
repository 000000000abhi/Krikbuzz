import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const target = process.env.API_URL || 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // The browser runs the exact same scorecard reducer as the server.
    alias: { '@shared': path.resolve(__dirname, '../server') },
  },
  server: {
    fs: { allow: ['..'] },
    proxy: {
      '/api': target,
      '/ws': { target: target.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
