import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const DEV_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline' http://127.0.0.1:5173; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:5173 ws://127.0.0.1:5173; base-uri 'none'; form-action 'self'; object-src 'none';";

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'autodrops-dev-csp',
      transformIndexHtml(html, ctx) {
        if (!ctx.server) return html;
        return html.replace(
          /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/?>/i,
          `<meta http-equiv="Content-Security-Policy" content="${DEV_CSP}" />`,
        );
      },
    },
  ],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext',
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
