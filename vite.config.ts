import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    // Let Vite move to the next available port when 5173 is occupied.
    strictPort: false,
    proxy: {
      '/api': 'http://127.0.0.1:4174',
      '/media': 'http://127.0.0.1:4174',
      '/exports': 'http://127.0.0.1:4174',
    },
  },
});
