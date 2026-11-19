import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The UI is served same-origin with the API (proxy), so session cookies stay SameSite=Strict.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': { target: process.env.PROOFPAY_API ?? 'http://127.0.0.1:8787', changeOrigin: false },
      // Local mode only: browser → Anvil via the dev server. Aevum mode uses the public RPC directly.
      '/rpc': {
        target: process.env.PROOFPAY_RPC ?? 'http://127.0.0.1:8545',
        changeOrigin: true,
        rewrite: () => '/',
      },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
