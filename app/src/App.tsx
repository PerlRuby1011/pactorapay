import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConfig, useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi';
import {
  getBlock,
  readContract,
  signMessage,
  simulateContract,
  waitForTransactionReceipt,
  writeContract,
} from '@wagmi/core';
import { Action, Policy, TimeoutOutcome, labelId, mockUsd8Abi, proofPayEscrowAbi } from '@proofpay/core';
import { api, onBusy, type ActivityEvent, type AppConfig, type InvoiceDetail, type Shipment } from './api.ts';
import { LOCAL_ROLES, type LocalRole } from './wagmi.ts';
import { relative, short, tempC, toUnits, usd8, when } from './format.ts';

type TxState = {
  id?: number;
  label: string;
  status: 'wallet' | 'pending' | 'confirmed' | 'failed';
  hash?: string;
  error?: string;
};

export function App({
  cfg,
  localRole,
  onRole,
}: {
  cfg: AppConfig;
  localRole: LocalRole;
  onRole: (r: LocalRole) => void;
}) {
  const wcfg = useConfig();
  const { address } = useConnection();
  const connectors = useConnectors();
  const { connectAsync } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const txSeq = useRef(0);
  useEffect(() => {
    // Local mode: connect the selected role's Anvil-unlocked account automatically.
    if (cfg.mode === 'local' && !address && connectors[0])
      connectAsync({ connector: connectors[0] }).catch(() => undefined);
  }, [cfg.mode, address, connectors, connectAsync]);
  const [session, setSession] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<{ id: string; state: string; principal: string }[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [txs, setTxs] = useState<TxState[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ message: string; retryInSec: number } | null>(null);
  useEffect(() => {
    const off = onBusy(setBusy);
    return () => {
      off();
    };
  }, []);

  const refreshList = useCallback(
    () =>
      api
        .invoices()
        .then(setInvoices)
        .catch((e) => setErr(String(e.message))),
    [],
  );
  useEffect(() => {
    refreshList();
    api.me().then(setSession);
  }, [refreshList]);
  useEffect(() => {
    if (!selected && invoices[0]) setSelected(invoices[0].id);
  }, [invoices, selected]);

  const role = useMemo(() => {
    if (!address) return null;
    const hit = Object.entries(cfg.roles).find(([, a]) => a?.toLowerCase() === address.toLowerCase());
    return hit?.[0] ?? 'wallet';
  }, [address, cfg.roles]);

  /** Sends a transaction from the connected wallet and tracks it in plain language. */
  const send = useCallback(
    async (label: string, fn: () => Promise<`0x${string}`>) => {
      const id = ++txSeq.current;
      const set = (t: TxState) => setTxs((xs) => xs.map((x) => (x.id === id ? { ...t, id } : x)));
      setTxs((xs) => [...xs, { id, label, status: 'wallet' }]);
      try {
        const hash = await fn();
        set({ label, status: 'pending', hash });
        const r = await waitForTransactionReceipt(wcfg, { hash });
        set({
          label,
          status: r.status === 'success' ? 'confirmed' : 'failed',
          hash,
          error: r.status === 'success' ? undefined : 'reverted',
        });
        if (r.status !== 'success') throw new Error(`${label} reverted`);
        return r;
      } catch (e) {
        const msg = (e as { shortMessage?: string; message: string }).shortMessage ?? (e as Error).message;
        set({ label, status: 'failed', error: msg.slice(0, 160) });
        throw e;
      }
    },
    [wcfg],
  );

  const write = useCallback(
    (
      label: string,
      functionName: string,
      args: unknown[],
      address_: `0x${string}` = cfg.escrow,
      abi: unknown = proofPayEscrowAbi,
    ) =>
      send(label, () =>
        writeContract(wcfg, {
          address: address_,
          abi: abi as never,
          functionName: functionName as never,
          args: args as never,
        }),
      ),
    [cfg.escrow, send, wcfg],
  );

  const signIn = async () => {
    if (!address) return;
    setErr(null);
    try {
      setSession(await api.signIn(address, (message) => signMessage(wcfg, { message })));
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const switchRole = async (r: LocalRole) => {
    await disconnectAsync().catch(() => undefined);
    onRole(r);
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ✓
          </span>{' '}
          PactoraPay
          <span className={`badge ${cfg.mode}`}>
            {cfg.mode === 'local' ? 'LOCAL · MOCK TOKEN' : 'AEVUM TESTNET'}
          </span>
        </div>
        <div className="wallet">
          {cfg.mode === 'local' ? (
            <div className="seg" role="group" aria-label="Act as">
              {LOCAL_ROLES.filter((r) => cfg.roles[r]).map((r) => (
                <button key={r} className={localRole === r ? 'on' : ''} onClick={() => switchRole(r)}>
                  {r}
                </button>
              ))}
            </div>
          ) : address ? null : (
            <button onClick={() => connectAsync({ connector: connectors[0]! })}>Connect wallet</button>
          )}
          {address && (
            <span className="who">
              {short(address)} <em>{role}</em>
            </span>
          )}
          {address &&
            (session?.toLowerCase() === address.toLowerCase() ? (
              <span className="ok">signed in</span>
            ) : (
              <button className="ghost" onClick={signIn}>
                Sign in
              </button>
            ))}
        </div>
      </header>
      {cfg.warning && <div className="banner">{cfg.warning} Shipment data is synthetic (DEMO).</div>}
      {busy && (
        <div className="banner" role="status" aria-live="polite">
          {busy.message} Retrying in {busy.retryInSec} s…
        </div>
      )}
      {err && (
        <div className="banner error" onClick={() => setErr(null)}>
          {err}
        </div>
      )}
      <div className="layout">
        <aside className="sidebar">
          <button
            className="primary block"
            onClick={() => setCreating(true)}
            disabled={role !== 'buyer' && cfg.mode === 'local'}
          >
            New invoice
          </button>
          <ul className="list">
            {invoices.map((i) => (
              <li
                key={i.id}
                className={selected === i.id && !creating ? 'sel' : ''}
                onClick={() => (setSelected(i.id), setCreating(false))}
              >
                <span>#{i.id}</span>
                <span className={`pill s-${i.state}`}>{i.state}</span>
              </li>
            ))}
            {invoices.length === 0 && <li className="muted">No invoices yet</li>}
          </ul>
          <TxList txs={txs} explorer={cfg.explorerUrl} />
        </aside>
        <main className="main">
          {creating ? (
            <NewInvoice
              cfg={cfg}
              write={write}
              send={send}
              address={address}
              setErr={setErr}
              onDone={(id) => (setCreating(false), refreshList(), setSelected(id))}
            />
          ) : selected ? (
            <InvoiceScreen
              key={selected}
              id={selected}
              cfg={cfg}
              address={address}
              session={session}
              write={write}
              onChanged={refreshList}
              setErr={setErr}
            />
          ) : (
            <Empty />
          )}
        </main>
      </div>
    </div>
  );
}

type WriteFn = (
  label: string,
  functionName: string,
  args: unknown[],
  address?: `0x${string}`,
  abi?: unknown,
) => Promise<unknown>;

function NewInvoice({
  cfg,
  write,
  send,
  address,
  onDone,
  setErr,
}: {
  cfg: AppConfig;
  write: WriteFn;
  send: (label: string, fn: () => Promise<`0x${string}`>) => Promise<unknown>;
  address: `0x${string}` | undefined;
  onDone: (id: string) => void;
  setErr: (e: string | null) => void;
}) {
  const wcfg = useConfig();
  const [shipments, setShipments] = useState<Shipment[]>([]);
  const [f, setF] = useState({
    label: '',
    // Aevum faucet gives 1 tUSD8/day, so testnet defaults are small; local mock keeps the 20 / 0.50 example.
    principal: cfg.mode === 'aevum' ? '0.60' : '20',
    budget: cfg.mode === 'aevum' ? '0.30' : '0.50',
    perCap: cfg.mode === 'aevum' ? '0.10' : '0.20',
    totalCap: cfg.mode === 'aevum' ? '0.30' : '0.50',
    min: '2.0',
    max: '8.0',
  });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.shipments().then((s) => (setShipments(s), setF((x) => ({ ...x, label: s[0]?.label ?? '' }))));
  }, []);
  const go = async () => {
    setBusy(true);
    try {
      const block = await getBlock(wcfg);
      const now = block.timestamp;
      const terms = {
        supplier: cfg.roles.supplier!,
        reviewer: cfg.roles.reviewer!,
        provider: cfg.roles.provider!,
        providerSigner: cfg.roles.providerSigner!,
        principal: toUnits(f.principal),
        shipmentId: labelId(f.label),
        evidenceType: labelId('TEMPERATURE_LOG_V1'),
        minTempTenthsC: Math.round(Number(f.min) * 10),
        maxTempTenthsC: Math.round(Number(f.max) * 10),
        coverageStart: now - 2n * 86400n,
        coverageEnd: now - 3600n,
        settlementDeadline: now + 7n * 86400n,
        maxReportAge: 86400,
        reviewWindow: 2 * 86400,
        reviewPolicy: Policy.REVIEWER_MAY_RELEASE | Policy.REVIEWER_MAY_REFUND,
        reviewTimeoutOutcome: TimeoutOutcome.RefundBuyer,
      };
      const need = terms.principal + toUnits(f.budget);
      const allowance = (await readContract(wcfg, {
        address: cfg.token,
        abi: mockUsd8Abi,
        functionName: 'allowance',
        args: [address!, cfg.escrow],
      })) as bigint;
      if (allowance < need)
        await write(
          `Approve ${usd8(need)} ${cfg.tokenSymbol}`,
          'approve',
          [cfg.escrow, need],
          cfg.token,
          mockUsd8Abi,
        );
      const sim = await simulateContract(wcfg, {
        address: cfg.escrow,
        abi: proofPayEscrowAbi,
        functionName: 'createInvoice',
        args: [terms],
      });
      await send('Create invoice (fixed terms)', () => writeContract(wcfg, sim.request));
      const id = sim.result;
      await write(`Fund principal ${f.principal}`, 'fundPrincipal', [id]);
      await write(`Fund evidence budget ${f.budget}`, 'fundEvidenceBudget', [id, toUnits(f.budget)]);
      await write('Authorize agent (scoped grant)', 'grantAgent', [
        id,
        cfg.agent,
        Action.ALL,
        now + 3n * 86400n,
        toUnits(f.perCap),
        toUnits(f.totalCap),
      ]);
      onDone(id.toString());
    } catch (e) {
      setErr((e as Error).message.slice(0, 200));
    } finally {
      setBusy(false);
    }
  };
  const sel = shipments.find((s) => s.label === f.label);
  const field = (k: keyof typeof f, label: string, suffix: string) => (
    <label>
      <span>{label}</span>
      <div className="input">
        <input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} inputMode="decimal" />
        <em>{suffix}</em>
      </div>
    </label>
  );
  return (
    <section className="card">
      <h2>New invoice</h2>
      <p className="muted">
        Terms are fixed at creation and enforced by the escrow contract. The agent can only spend the separate
        evidence budget, on quotes signed by the fixed provider.
      </p>
      <label>
        <span>Shipment (DEMO synthetic)</span>
        <select value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })}>
          {shipments.map((s) => (
            <option key={s.label} value={s.label}>
              {s.label} — {s.scenario}
            </option>
          ))}
        </select>
      </label>
      {sel && <p className="hint">{sel.description}</p>}
      <div className="grid2">
        {field('principal', 'Principal to supplier', cfg.tokenSymbol)}
        {field('budget', 'Evidence budget', cfg.tokenSymbol)}
        {field('perCap', 'Agent per-purchase cap', cfg.tokenSymbol)}
        {field('totalCap', 'Agent total cap', cfg.tokenSymbol)}
        {field('min', 'Min temperature', '°C')}
        {field('max', 'Max temperature', '°C')}
      </div>
      <p className="hint">
        Coverage window: last 48 h to 1 h ago · settlement deadline 7 days · review window 2 days · if review
        lapses, refund buyer · agent grant expires in 3 days.
      </p>
      <button className="primary" disabled={busy || !f.label} onClick={go}>
        {busy ? 'Working…' : 'Create, fund & authorize agent'}
      </button>
    </section>
  );
}

function TxList({ txs, explorer }: { txs: TxState[]; explorer: string | null }) {
  if (!txs.length) return null;
  const txt = {
    wallet: 'Waiting for wallet…',
    pending: 'Submitted, waiting for confirmation',
    confirmed: 'Confirmed',
    failed: 'Failed',
  };
  return (
    <div className="txs">
      <h4>Your transactions</h4>
      {txs
        .slice(-6)
        .reverse()
        .map((t) => (
          <div key={t.id} className={`tx t-${t.status}`}>
            <div>{t.label}</div>
            <small>
              {txt[t.status]}
              {t.error ? ` — ${t.error}` : ''}{' '}
              {t.hash &&
                (explorer ? (
                  <a href={`${explorer}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                    {short(t.hash)}
                  </a>
                ) : (
                  <code>{short(t.hash)}</code>
                ))}
            </small>
          </div>
        ))}
    </div>
  );
}

function Empty() {
  return (
    <section className="card empty">
      <h2>No invoice selected</h2>
      <p className="muted">
        Create an invoice as the buyer. The agent will find the missing temperature report, buy it within the
        evidence budget, and submit it. The contract decides whether the supplier is paid.
      </p>
    </section>
  );
}

function InvoiceScreen(props: {
  id: string;
  cfg: AppConfig;
  address: `0x${string}` | undefined;
  session: string | null;
  write: (label: string, functionName: string, args: unknown[]) => Promise<unknown>;
  onChanged: () => void;
  setErr: (e: string | null) => void;
}) {
  const { id, cfg, address, write, setErr } = props;
  const [d, setD] = useState<InvoiceDetail | null>(null);
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [report, setReport] = useState<Awaited<ReturnType<typeof api.report>> | null>(null);
  const load = useCallback(
    () =>
      api
        .invoice(id)
        .then(setD)
        .catch((e) => setErr(e.message)),
    [id, setErr],
  );

  useEffect(() => {
    load();
    const es = new EventSource(`/api/invoices/${id}/events`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as ActivityEvent;
      setEvents((xs) => (xs.some((x) => x.id === e.id) ? xs : [...xs, e]));
      if (/chain\.|workflow\.|demo\.attack\.result|recovery/.test(e.kind)) load();
    };
    const t = setInterval(load, 8000);
    return () => (es.close(), clearInterval(t));
  }, [id, load]);

  if (!d) return <section className="card">Loading…</section>;
  const inv = d.invoice;
  const t = inv.terms;
  // Role comes from the connected wallet, checked against on-chain invoice parties (the server re-checks).
  const me = address?.toLowerCase();
  const isBuyer = !!me && me === inv.buyer.toLowerCase();
  const isReviewer = !!me && me === t.reviewer.toLowerCase();
  const grantActive =
    inv.grant.agent !== '0x0000000000000000000000000000000000000000' &&
    BigInt(inv.grant.expiry) >= BigInt(d.chainTime);
  const open = inv.stateName === 'Funded' || inv.stateName === 'EvidenceRequested';
  const terminal = inv.stateName === 'Released' || inv.stateName === 'Refunded';
  const pastDeadline = BigInt(d.chainTime) > BigInt(t.settlementDeadline);
  const signedIn =
    props.session && props.session.toLowerCase() === (isReviewer ? t.reviewer : inv.buyer).toLowerCase();
  const act = (fn: () => Promise<unknown>) => () =>
    fn()
      .then(load)
      .then(props.onChanged)
      .catch((e) => setErr((e as Error).message.slice(0, 200)));
  const purchased = d.operations.some((o) => o.kind === 'purchase' && o.status === 'confirmed');
  const steps = [
    { k: 'Evidence missing', done: true },
    { k: 'Quote signed', done: !!d.latestQuote },
    { k: 'Report purchased', done: purchased || BigInt(inv.budgetSpent) > 0n },
    { k: 'Report retrieved', done: d.reports.length > 0 },
    {
      k: 'Submitted on-chain',
      done:
        d.operations.some((o) => o.kind === 'submit' && o.status === 'confirmed') ||
        inv.stateName === 'ReviewRequired' ||
        inv.stateName === 'Released',
    },
    {
      k:
        inv.stateName === 'Refunded'
          ? 'Refunded to buyer'
          : inv.stateName === 'ReviewRequired'
            ? 'Human review'
            : 'Supplier paid',
      done: terminal || inv.stateName === 'ReviewRequired',
    },
  ];

  return (
    <>
      <section className="card head">
        <div className="title">
          <h2>Invoice #{inv.id}</h2>
          <span className={`pill big s-${inv.stateName}`}>{plainState(inv.stateName)}</span>
        </div>
        <p className="muted">
          {d.shipment ? (
            <>
              <span className="tag">DEMO</span> {d.shipment.label} — {d.shipment.description}
            </>
          ) : (
            'Unknown shipment'
          )}
        </p>
        <ol className="steps">
          {steps.map((s, i) => (
            <li key={i} className={s.done ? 'done' : ''}>
              {s.k}
            </li>
          ))}
        </ol>
        {d.final && (
          <p className={`final ${d.final.kind}`}>
            {d.final.kind === 'Released'
              ? `${usd8(d.final.amount)} ${cfg.tokenSymbol} paid to the supplier`
              : `${usd8(d.final.amount)} ${cfg.tokenSymbol} refunded to the buyer`}{' '}
            · {d.final.reason}{' '}
            {d.final.explorer && (
              <a href={d.final.explorer} target="_blank" rel="noreferrer">
                view transaction
              </a>
            )}
          </p>
        )}
      </section>

      <section className="stats">
        <Stat
          label="Principal (to supplier only)"
          value={`${usd8(t.principal)}`}
          unit={cfg.tokenSymbol}
          sub={`Supplier ${short(t.supplier)}`}
        />
        <Stat
          label="Evidence budget left"
          value={usd8(inv.unusedBudget)}
          unit={`of ${usd8(inv.budgetDeposited)}`}
          sub={`Spent ${usd8(inv.budgetSpent)}`}
        />
        <Stat
          label="Quote cost"
          value={d.latestQuote ? usd8(d.latestQuote.quote.price) : '—'}
          unit={cfg.tokenSymbol}
          sub="Signed by fixed provider"
        />
        <Stat
          label="Agent authority"
          value={grantActive ? 'Active' : inv.grant.version > 0 ? 'Revoked / expired' : 'Not granted'}
          unit={`v${inv.grant.version}`}
          sub={
            grantActive
              ? `≤ ${usd8(inv.grant.perPurchaseCap)} each · ${usd8(BigInt(inv.grant.totalCap) - BigInt(inv.grant.spent))} left · expires ${relative(inv.grant.expiry, d.chainTime)}`
              : 'Agent cannot spend'
          }
          tone={grantActive ? 'ok' : 'warn'}
        />
      </section>

      <div className="cols">
        <section className="card">
          <h3>Agreed conditions</h3>
          <dl className="kv">
            <dt>Temperature</dt>
            <dd>
              {tempC(t.minTempTenthsC)} – {tempC(t.maxTempTenthsC)}
            </dd>
            <dt>Coverage window</dt>
            <dd>
              {when(t.coverageStart)} → {when(t.coverageEnd)}
            </dd>
            <dt>Max report age</dt>
            <dd>{t.maxReportAge / 3600} h</dd>
            <dt>Settlement deadline</dt>
            <dd>
              {when(t.settlementDeadline)} ({relative(t.settlementDeadline, d.chainTime)}) — then buyer may
              claim a refund
            </dd>
            <dt>Reviewer</dt>
            <dd>
              {short(t.reviewer)} · may{' '}
              {(t.reviewPolicy & 1 ? ['release'] : [])
                .concat(t.reviewPolicy & 2 ? ['refund'] : [])
                .join(' or ')}{' '}
              · {t.reviewWindow / 86400} d window, then{' '}
              {t.reviewTimeoutOutcome === 0 ? 'refund buyer' : 'release supplier'}
            </dd>
            <dt>Evidence provider</dt>
            <dd>{short(t.provider)} (DEMO, operated by us — not independent)</dd>
          </dl>
          {d.reviewReasons.length > 0 && (
            <div className="alert">
              <strong>Why review is required:</strong>
              <ul>
                {d.reviewReasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {BigInt(d.reviewDeadline) > 0n && (
                <small>Reviewer deadline {relative(d.reviewDeadline, d.chainTime)}</small>
              )}
            </div>
          )}
        </section>

        <section className="card">
          <h3>Actions</h3>
          {d.run?.status === 'queued' && (d.run.queuePosition ?? 0) > 0 && (
            <p className="hint" role="status">
              Agent run is in the waiting room: position {d.run.queuePosition}. It starts automatically when
              capacity frees up.
            </p>
          )}
          {d.run?.status === 'running' && (
            <p className="hint" role="status">
              Agent is working on this invoice…
            </p>
          )}
          <p className="hint" title={cfg.agentModelReason}>
            Agent: <strong>{cfg.agentModelKind === 'llm' ? 'AI model' : 'No-AI fallback'}</strong> —{' '}
            {cfg.agentModelReason}
          </p>
          {!signedIn && (isBuyer || isReviewer) && (
            <p className="hint">
              Sign in (wallet challenge, no transaction) to start the agent or view full evidence.
            </p>
          )}
          <div className="actions">
            {isBuyer && open && grantActive && (
              <button className="primary" disabled={!signedIn} onClick={act(() => api.runAgent(id))}>
                Run agent ({cfg.agentModelLabel})
              </button>
            )}
            {isBuyer && !terminal && grantActive && (
              <button
                className="danger"
                onClick={act(() => write('Revoke agent', 'revokeAgent', [BigInt(id)]))}
              >
                Revoke agent
              </button>
            )}
            {isBuyer && open && pastDeadline && (
              <button
                onClick={act(() => write('Claim deadline refund', 'claimDeadlineRefund', [BigInt(id)]))}
              >
                Claim deadline refund
              </button>
            )}
            {isBuyer && terminal && BigInt(inv.unusedBudget) > 0n && (
              <button
                onClick={act(() => write('Withdraw unused budget', 'withdrawUnusedBudget', [BigInt(id)]))}
              >
                Withdraw unused budget ({usd8(inv.unusedBudget)})
              </button>
            )}
            {isReviewer && inv.stateName === 'ReviewRequired' && (
              <>
                <button
                  disabled={!signedIn}
                  onClick={() =>
                    d.reports.at(-1) &&
                    api
                      .report(id, d.reports.at(-1)!.requestId)
                      .then(setReport)
                      .catch((e) => setErr(e.message))
                  }
                >
                  Inspect evidence
                </button>
                {t.reviewPolicy & 1 ? (
                  <button
                    className="primary"
                    onClick={act(() =>
                      write('Reviewer: release to supplier', 'resolveReview', [BigInt(id), true]).then(() =>
                        api.resumeAgent(id).catch(() => undefined),
                      ),
                    )}
                  >
                    Release to supplier
                  </button>
                ) : null}
                {t.reviewPolicy & 2 ? (
                  <button
                    className="danger"
                    onClick={act(() =>
                      write('Reviewer: refund buyer', 'resolveReview', [BigInt(id), false]).then(() =>
                        api.resumeAgent(id).catch(() => undefined),
                      ),
                    )}
                  >
                    Refund buyer
                  </button>
                ) : null}
                <button
                  onClick={act(() =>
                    write('Reviewer: request more evidence', 'reviewerRequestEvidence', [BigInt(id)]),
                  )}
                >
                  Request more evidence
                </button>
              </>
            )}
            {!isBuyer && !isReviewer && (
              <p className="muted">
                {cfg.mode === 'local'
                  ? 'Switch to the buyer or reviewer role to act.'
                  : 'Connect the buyer or reviewer wallet of this invoice to act.'}
              </p>
            )}
          </div>
          {cfg.demoAttacks && isBuyer && !terminal && (
            <div className="harness">
              <h4>
                DEMO attack harness <span className="tag">deterministic · not the LLM</span>
              </h4>
              <p className="hint">
                Sends a real transaction from the agent wallet that bypasses all off-chain guards, to show the
                contract rejects it.
              </p>
              <div className="actions">
                <button disabled={!signedIn} onClick={act(() => api.attack(id, 'redirect_payee'))}>
                  Try paying an attacker address
                </button>
                <button disabled={!signedIn} onClick={act(() => api.attack(id, 'after_revoke'))}>
                  Try purchase as agent now
                </button>
              </div>
            </div>
          )}
          {report && <EvidencePanel r={report} d={d} onClose={() => setReport(null)} />}
        </section>
      </div>

      <section className="card">
        <h3>Activity</h3>
        <p className="hint">Concise action/result summaries. No hidden model reasoning is shown or stored.</p>
        <ul className="log">
          {events.map((e) => (
            <li key={e.id} className={`l-${e.level}`}>
              <time>{new Date(e.createdAt).toLocaleTimeString()}</time>
              <span>{e.message}</span>
              {typeof e.data?.txHash === 'string' &&
                (cfg.explorerUrl ? (
                  <a href={`${cfg.explorerUrl}/tx/${e.data.txHash}`} target="_blank" rel="noreferrer">
                    tx
                  </a>
                ) : (
                  <code>{short(e.data.txHash as string)}</code>
                ))}
            </li>
          ))}
          {events.length === 0 && <li className="muted">No activity yet.</li>}
        </ul>
      </section>

      <section className="card">
        <h3>On-chain operations (journal)</h3>
        <table className="ops">
          <thead>
            <tr>
              <th>Operation</th>
              <th>Status</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {d.operations.map((o) => (
              <tr key={o.opKey}>
                <td>{o.kind.replace('_', ' ')}</td>
                <td className={`st-${o.status}`}>
                  {plainOp(o.status)}
                  {o.status === 'confirmed' && cfg.mode === 'aevum'
                    ? o.finalized
                      ? ' · L1 finalized'
                      : ' · sequencer-confirmed, L1 finality pending'
                    : ''}
                  {o.errorMessage && o.status === 'failed' ? ` — ${o.errorMessage}` : ''}
                </td>
                <td>
                  {o.txHash ? (
                    o.explorer ? (
                      <a href={o.explorer} target="_blank" rel="noreferrer">
                        {short(o.txHash)}
                      </a>
                    ) : (
                      <code>{short(o.txHash)}</code>
                    )
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            ))}
            {d.operations.length === 0 && (
              <tr>
                <td colSpan={3} className="muted">
                  None yet
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </>
  );
}

function EvidencePanel({
  r,
  d,
  onClose,
}: {
  r: Awaited<ReturnType<typeof api.report>>;
  d: InvoiceDetail;
  onClose: () => void;
}) {
  const t = d.invoice.terms;
  const rows = r.readings;
  const W = 560,
    H = 140,
    lo = Math.min(...rows.map((x) => x.tenthsC), t.minTempTenthsC) - 10,
    hi = Math.max(...rows.map((x) => x.tenthsC), t.maxTempTenthsC) + 10;
  const x = (i: number) => (i / Math.max(1, rows.length - 1)) * W;
  const y = (v: number) => H - ((v - lo) / (hi - lo)) * H;
  const rep = r.report as Record<string, string | number>;
  const checks = [
    {
      k: 'Temperature within range',
      ok:
        Number(rep.observedMinTenthsC) >= t.minTempTenthsC &&
        Number(rep.observedMaxTenthsC) <= t.maxTempTenthsC,
      v: `${tempC(Number(rep.observedMinTenthsC))} – ${tempC(Number(rep.observedMaxTenthsC))}`,
    },
    {
      k: 'Covers full agreed window',
      ok:
        BigInt(rep.coverageStart) <= BigInt(t.coverageStart) &&
        BigInt(rep.coverageEnd) >= BigInt(t.coverageEnd),
      v: `${when(rep.coverageStart)} → ${when(rep.coverageEnd)}`,
    },
    { k: 'Signed by invoice provider signer (ECDSA)', ok: true, v: 'verified on-chain at submission' },
    {
      k: 'Post-quantum attestation (ML-DSA-65)',
      ok: r.postQuantum.status === 'verified',
      v:
        r.postQuantum.status === 'verified'
          ? `verified against pinned key ${r.postQuantum.publicKeyId?.slice(0, 10)}…; on-chain nonce commits to it`
          : r.postQuantum.status === 'absent'
            ? 'not provided'
            : r.postQuantum.status === 'not-pinned'
              ? 'present, but no pinned key configured'
              : `INVALID: ${r.postQuantum.reason ?? ''}`,
    },
  ];
  return (
    <div className="evidence">
      <div className="title">
        <h4>Evidence for review</h4>
        <button className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="spark" role="img" aria-label="Temperature readings">
        <rect
          x="0"
          width={W}
          y={y(t.maxTempTenthsC)}
          height={y(t.minTempTenthsC) - y(t.maxTempTenthsC)}
          className="band"
        />
        <polyline points={rows.map((p, i) => `${x(i)},${y(p.tenthsC)}`).join(' ')} className="line" />
      </svg>
      <table className="ops">
        <tbody>
          {checks.map((c) => (
            <tr key={c.k}>
              <td>
                {c.ok ? '✓' : '✗'} {c.k}
              </td>
              <td>{c.v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">Provider notes (untrusted third-party text, shown escaped):</p>
      <blockquote>{r.notes_untrusted}</blockquote>
      <p className="hint">
        A signed report attests to conditions on behalf of its signer; it does not prove the physical
        shipment. Synthetic DEMO data.
      </p>
    </div>
  );
}

function Stat({
  label,
  value,
  unit,
  sub,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  tone?: 'ok' | 'warn';
}) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <small>{label}</small>
      <div>
        <strong>{value}</strong> {unit && <em>{unit}</em>}
      </div>
      {sub && <small className="muted">{sub}</small>}
    </div>
  );
}

const plainState = (s: string) =>
  ({
    Created: 'Created — not funded',
    Funded: 'Funded — evidence missing',
    EvidenceRequested: 'Evidence purchased',
    ReviewRequired: 'Needs human review',
    Released: 'Paid to supplier',
    Refunded: 'Refunded to buyer',
  })[s] ?? s;
const plainOp = (s: string) =>
  ({
    planned: 'Planned',
    submitted: 'Submitted — awaiting confirmation',
    confirmed: 'Confirmed',
    failed: 'Rejected',
    unknown: 'Outcome unknown — reconciling',
  })[s] ?? s;
