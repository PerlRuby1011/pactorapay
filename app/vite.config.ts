import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Security headers for the UI. frame-ancestors 'none' + X-Frame-Options stop clickjacking (e.g. a hidden frame
 * tricking a reviewer into "Release to supplier"). connect-src allows only this origin (API via proxy), the Vite
 * dev websocket, and the Aevum RPC used by the wallet in testnet mode. 'unsafe-inline' for scripts is required by
 * the React dev refresh preamble; production builds can drop it.
 */
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss: https://rpc-test.qday.info",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

const headers = {
  'Content-Security-Policy': csp,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

// The UI is served same-origin with the API (proxy), so session cookies stay SameSite=Strict.
export default defineConfig({
  plugins: [react()],
  server: {
    headers,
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
  preview: { headers },
  build: { outDir: 'dist', sourcemap: false },
});
