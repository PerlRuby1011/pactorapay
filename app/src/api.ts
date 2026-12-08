export interface AppConfig {
  mode: 'local' | 'aevum';
  chainId: number;
  rpcUrl: string;
  explorerUrl: string | null;
  escrow: `0x${string}`;
  token: `0x${string}`;
  tokenIsMock: boolean;
  tokenSymbol: string;
  agentMode: string;
  agentModel: string;
  agentModelKind: 'llm' | 'rule';
  agentModelLabel: string;
  agentModelReason: string;
  agent: `0x${string}`;
  roles: Partial<Record<string, `0x${string}`>>;
  demoAttacks: boolean;
  warning: string | null;
}

export interface Shipment {
  label: string;
  shipmentId: `0x${string}`;
  scenario: string;
  description: string;
}

export interface ActivityEvent {
  id: number;
  kind: string;
  level: 'info' | 'pending' | 'success' | 'warning' | 'error';
  message: string;
  data?: Record<string, unknown>;
  createdAt: number;
}

let csrf: string | null = null;

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.body) headers['content-type'] = 'application/json';
  if (init.method && init.method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
  const r = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok)
    throw new Error(
      (body as { message?: string; error?: string }).message ??
        (body as { error?: string }).error ??
        `HTTP ${r.status}`,
    );
  return body as T;
}

export const api = {
  config: () => req<AppConfig>('/api/config'),
  shipments: () => req<Shipment[]>('/api/shipments'),
  invoices: () => req<{ id: string; state: string; buyer: string; principal: string }[]>('/api/invoices'),
  invoice: (id: string) => req<InvoiceDetail>(`/api/invoices/${id}`),
  report: (id: string, requestId: string) =>
    req<{
      report: Record<string, string | number>;
      readings: { t: number; tenthsC: number }[];
      notes_untrusted: string;
      postQuantum: {
        status: 'verified' | 'invalid' | 'absent' | 'not-pinned';
        scheme: string | null;
        publicKeyId: string | null;
        reason?: string;
      };
    }>(`/api/invoices/${id}/reports/${requestId}`),
  me: async () => {
    const m = await req<{ address: string | null; csrf?: string }>('/api/auth/me');
    csrf = m.csrf ?? null;
    return m.address;
  },
  signIn: async (address: string, sign: (message: string) => Promise<string>) => {
    const ch = await req<{ nonce: string; message: string }>('/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ address }),
    });
    const signature = await sign(ch.message);
    const v = await req<{ address: string; csrf: string }>('/api/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ address, nonce: ch.nonce, signature }),
    });
    csrf = v.csrf;
    return v.address;
  },
  runAgent: (id: string) =>
    req<{ threadId: string; started: boolean; reason?: string }>(`/api/invoices/${id}/agent/run`, {
      method: 'POST',
      body: '{}',
    }),
  resumeAgent: (id: string) =>
    req<{ resumed: boolean }>(`/api/invoices/${id}/agent/resume`, { method: 'POST', body: '{}' }),
  attack: (id: string, attack: 'redirect_payee' | 'after_revoke') =>
    req<{ outcome: { status: string; code?: string; message?: string; txHash?: string } }>(
      `/api/invoices/${id}/demo/bypass`,
      { method: 'POST', body: JSON.stringify({ attack }) },
    ),
};

export interface InvoiceDetail {
  invoice: {
    id: string;
    buyer: string;
    state: number;
    stateName: string;
    terms: {
      supplier: string;
      reviewer: string;
      provider: string;
      providerSigner: string;
      principal: string;
      shipmentId: string;
      minTempTenthsC: number;
      maxTempTenthsC: number;
      coverageStart: string;
      coverageEnd: string;
      settlementDeadline: string;
      maxReportAge: number;
      reviewWindow: number;
      reviewPolicy: number;
      reviewTimeoutOutcome: number;
    };
    reviewReasons: number;
    budgetDeposited: string;
    budgetSpent: string;
    budgetWithdrawn: string;
    unusedBudget: string;
    grant: {
      agent: string;
      actions: number;
      version: number;
      expiry: string;
      perPurchaseCap: string;
      totalCap: string;
      spent: string;
    };
  };
  chainTime: string;
  headBlock: string;
  finalizedBlock: string | null;
  reviewDeadline: string;
  reviewReasons: string[];
  shipment: { label: string; scenario: string; description: string } | null;
  operations: {
    opKey: string;
    kind: string;
    status: string;
    txHash: string | null;
    explorer: string | null;
    errorMessage: string | null;
    requestId: string | null;
    finalized: boolean;
  }[];
  reports: {
    requestId: string;
    observedMinTenthsC: number;
    observedMaxTenthsC: number;
    coverageStart: string;
    coverageEnd: string;
    issuedAt: string;
    rawDataHash: string;
  }[];
  latestQuote: { requestId: string; quote: { price: string } } | null;
  run: { thread_id: string; status: string; model: string } | null;
  final: { kind: string; amount: string; reason: string; txHash: string; explorer: string | null } | null;
  links: { escrow: string | null };
}
