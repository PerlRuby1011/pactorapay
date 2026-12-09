import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WagmiProvider } from 'wagmi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api, type AppConfig } from './api.ts';
import { makeWagmiConfig, type LocalRole } from './wagmi.ts';
import { App } from './App.tsx';
import './styles.css';

const qc = new QueryClient();

function Root() {
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [role, setRole] = useState<LocalRole>(() => {
    try {
      return (localStorage.getItem('pp.role') as LocalRole) || 'buyer';
    } catch {
      return 'buyer';
    }
  });
  const pick = (r: LocalRole) => {
    setRole(r);
    try {
      localStorage.setItem('pp.role', r);
    } catch {
      /* per-viewer convenience only */
    }
  };
  const wagmiConfig = useMemo(() => (cfg ? makeWagmiConfig(cfg, role) : null), [cfg, role]);
  useEffect(() => {
    api
      .config()
      .then(setCfg)
      .catch((e) => setErr(String(e.message)));
  }, []);
  if (err)
    return (
      <div className="boot">
        Cannot reach the PactoraPay API: {err}. Is <code>npm run local:up</code> running?
      </div>
    );
  if (!cfg || !wagmiConfig) return <div className="boot">Loading…</div>;
  return (
    <WagmiProvider key={role} config={wagmiConfig} reconnectOnMount={false}>
      <QueryClientProvider client={qc}>
        <App cfg={cfg} localRole={role} onRole={pick} />
      </QueryClientProvider>
    </WagmiProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
