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

/** Waiting-room notices: the server answered "busy" (503) or "slow down" (429); the UI shows a banner and retries. */
type BusyListener = (notice: { message: string; retryInSec: number } | null) => void;
const busyListeners = new Set<BusyListener>();
export const onBusy = (fn: BusyListener) => {
  busyListeners.add(fn);
  return () => busyListeners.delete(fn);
};
const notifyBusy = (n: Parameters<BusyListener>[0]) => busyListeners.forEach((fn) => fn(n));
const MAX_WAITING_ROOM_RETRIES = 4;

async function req<T>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.body) headers['content-type'] = 'application/json';
  if (init.method && init.method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
  const r = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  const body = await r.json().catch(() => ({}));
  if ((r.status === 503 || r.status === 429) && attempt < MAX_WAITING_ROOM_RETRIES) {
    const retryInSec = Math.min(
      30,
      Number(r.headers.get('retry-after') ?? (body as { retryAfterSec?: number }).retryAfterSec ?? 2) *
        (attempt + 1),
    );
    notifyBusy({
      message:
        r.status === 503
          ? 'The server is busy — you are in the waiting room.'
          : 'Too many requests — slowing down.',
      retryInSec,
    });
    await new Promise((res) => setTimeout(res, retryInSec * 1000));
    notifyBusy(null);
    return req<T>(path, init, attempt + 1);
  }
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
    req<{ threadId: string; started: boolean; reason?: string; queuePosition?: number }>(
      `/api/invoices/${id}/agent/run`,
      {
        method: 'POST',
        body: '{}',
      },
    ),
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
  run: { thread_id: string; status: string; model: string; queuePosition?: number } | null;
  final: { kind: string; amount: string; reason: string; txHash: string; explorer: string | null } | null;
  links: { escrow: string | null };
}
