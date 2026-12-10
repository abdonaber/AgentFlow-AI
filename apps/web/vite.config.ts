import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Dev server proxies API calls to the backend (apps/api, default port 4000)
// so the browser talks to a single origin and no CORS setup is needed locally.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/health': 'http://localhost:4000',
      '/api': 'http://localhost:4000',
    },
  },
});
