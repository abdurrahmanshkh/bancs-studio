import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Monaco vendors a sanitizer in its ESM tree. Use the patched package in the actual browser bundle.
  resolve: { alias: { './dompurify/dompurify.js': 'dompurify' } },
  build: { outDir: 'dist/client', emptyOutDir: true, chunkSizeWarningLimit: 5000 },
});
