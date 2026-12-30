import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { io, type Socket } from "socket.io-client";
import "./App.css";
import { ActionButton, type ButtonAsyncState } from "./components/ActionButton";
import { BlindCountPanel } from "./components/BlindCountPanel";
import { GlassFanFallback } from "./components/GlassFanFallback";
import { GridOverlay } from "./components/GridOverlay";
import { PurchaseOrderPanel } from "./components/PurchaseOrderPanel";
import { StaggeredHeadline } from "./components/StaggeredHeadline";
import { TransferPanel } from "./components/TransferPanel";
import { useScrollShowcase } from "./hooks/useScrollShowcase";
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_COMPANY_ID,
  DEFAULT_DEST_LOCATION_ID,
  DEFAULT_DEST_SITE_ID,
  DEFAULT_ITEM_ID,
  DEFAULT_LOCATION_ID,
  DEFAULT_SITE_ID,
  buildHeaders,
  formatQty,
  makeUuid,
  type BalanceRow,
  type MoveAction,
  type RoleOption,
  type ScopeContext,
  type StockGrade,
  type StockUpdatedEvent,
} from "./types";

const GlassFanHero = lazy(() => import("./components/GlassFanHero"));

type WorkspaceTab = "live" | "po" | "transfer" | "count";

const PINNED_STEPS = [
  {
    code: "01 / IMMUTABLE LEDGER",
    metric: "50 PARALLEL WRITES · 0 DIFFS",
    title: "Every bag, bar, and tile accounted for.",
    desc: "Append-only PostgreSQL movements guarded against UPDATE, DELETE, and TRUNCATE. Stock balances stay locked to SUM(stock_movements) under high concurrency.",
  },
  {
    code: "02 / PO & TRANSIT GUARDS",
    metric: "HTTP 409 OVER-RECEIPT BLOCK",
    title: "No over-receipts. No ghost transfers.",
    desc: "Partial receipts capture weighbridge weights while rejecting quantities above the purchase order. Inter-site transfers hold stock inside __SYSTEM_TRANSIT__ until destination receipt.",
  },
  {
    code: "03 / BLIND COUNTS & ROLES",
    metric: ">0.5% VARIANCE · ADMIN ONLY",
    title: "Variance discipline built into the API.",
    desc: "Counters never see expected stock during a blind count. Variances above 0.5% require an Administrator, and showroom staff only ever receive GOOD grade balances.",
  },
] as const;

export default function App() {
  const actorIdRef = useRef<string>(makeUuid());
  const socketRef = useRef<Socket | null>(null);

  const heroRef = useRef<HTMLElement | null>(null);
  const pinnedRef = useRef<HTMLElement | null>(null);
  const bgLayerRef = useRef<HTMLDivElement | null>(null);
  const fgLayerRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);

  const { activePinStep, isLightTheme } = useScrollShowcase({
    heroRef,
    pinnedRef,
    bgLayerRef,
    fgLayerRef,
  });

  const [displayPinStep, setDisplayPinStep] = useState(0);
  const [heroReady, setHeroReady] = useState(false);
  const [mount3D, setMount3D] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("live");
  const [scopeOpen, setScopeOpen] = useState(false);

  const [apiOrigin, setApiOrigin] = useState(DEFAULT_API_ORIGIN);
  const [companyId, setCompanyId] = useState(DEFAULT_COMPANY_ID);
  const [siteId, setSiteId] = useState(DEFAULT_SITE_ID);
  const [destSiteId, setDestSiteId] = useState(DEFAULT_DEST_SITE_ID);
  const [locationId, setLocationId] = useState(DEFAULT_LOCATION_ID);
  const [destLocationId, setDestLocationId] = useState(DEFAULT_DEST_LOCATION_ID);
  const [itemId, setItemId] = useState(DEFAULT_ITEM_ID);
  const [role, setRole] = useState<RoleOption>("YARD_SUPERVISOR");

  const [connected, setConnected] = useState(false);
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [inTransit, setInTransit] = useState("0.000");
  const [flash, setFlash] = useState(false);
  const [eventLog, setEventLog] = useState<string[]>([]);

  const [action, setAction] = useState<MoveAction>("RECEIPT");
  const [grade, setGrade] = useState<StockGrade>("GOOD");
  const [qtyInput, setQtyInput] = useState("10");

  const [postState, setPostState] = useState<ButtonAsyncState>("idle");
  const [refreshState, setRefreshState] = useState<ButtonAsyncState>("idle");
  const [reconcileState, setReconcileState] = useState<ButtonAsyncState>("idle");

  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [reconcileMsg, setReconcileMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null
  );

  useEffect(() => {
    setDisplayPinStep(activePinStep);
  }, [activePinStep]);

  // Rule 5 & 6: Trigger headline reveal immediately, defer 3D bundle until after text paints
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setHeroReady(true));
    const timer = window.setTimeout(() => setMount3D(true), 220);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, []);

  const appendLog = useCallback((entry: string) => {
    const stamp = new Date().toLocaleTimeString();
    setEventLog((prev) => [`[${stamp}] ${entry}`, ...prev].slice(0, 25));
  }, []);

  const scope = useMemo<ScopeContext>(
    () => ({
      apiOrigin,
      companyId,
      actorId: actorIdRef.current,
      role,
      siteId,
      destSiteId,
      locationId,
      destLocationId,
      itemId,
    }),
    [apiOrigin, companyId, role, siteId, destSiteId, locationId, destLocationId, itemId]
  );

  const headers = useMemo(() => buildHeaders(scope), [scope]);

  const fetchBalances = useCallback(
    async (showButtonState = false) => {
      if (showButtonState) setRefreshState("loading");
      try {
        const url = `${apiOrigin.replace(/\/+$/, "")}/api/v1/stock?itemId=${encodeURIComponent(
          itemId.trim()
        )}&siteId=${encodeURIComponent(siteId.trim())}`;
        const res = await fetch(url, { headers });
        const data = (await res.json()) as {
          balances?: BalanceRow[];
          error?: { message?: string };
        };
        if (!res.ok) {
          throw new Error(data.error?.message ?? `HTTP ${res.status}`);
        }
        setBalances(data.balances ?? []);
        if (showButtonState) {
          setRefreshState("success");
          window.setTimeout(() => setRefreshState("idle"), 1400);
        }
      } catch (err) {
        appendLog(`Fetch error: ${err instanceof Error ? err.message : String(err)}`);
        if (showButtonState) {
          setRefreshState("error");
          window.setTimeout(() => setRefreshState("idle"), 1800);
        }
      }
    },
    [apiOrigin, itemId, siteId, headers, appendLog]
  );

  useEffect(() => {
    const cleanOrigin = apiOrigin.replace(/\/+$/, "");
    const socket = io(cleanOrigin, {
      transports: ["websocket", "polling"],
      auth: {
        companyId: companyId.trim(),
        actorId: actorIdRef.current,
        role,
      },
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setConnected(true);
      socket.emit("subscribe:item", { itemId: itemId.trim() });
      appendLog(`Socket connected (${role}) — synced balances`);
      void fetchBalances();
    });

    socket.on("disconnect", (reason) => {
      setConnected(false);
      appendLog(`Socket disconnected (${reason})`);
    });

    socket.on("connect_error", (err) => {
      setConnected(false);
      appendLog(`Socket error: ${err.message}`);
    });

    socket.on("stock.updated", (ev: StockUpdatedEvent) => {
      if (ev.itemId !== itemId.trim() || ev.siteId !== siteId.trim()) {
        return;
      }
      setInTransit(ev.inTransit);
      setBalances((prev) => {
        const idx = prev.findIndex(
          (row) =>
            row.item_id === ev.itemId &&
            row.site_id === ev.siteId &&
            row.location_id === ev.locationId &&
            row.grade === ev.grade
        );
        const nextRow: BalanceRow = {
          company_id: ev.companyId,
          item_id: ev.itemId,
          site_id: ev.siteId,
          location_id: ev.locationId,
          grade: ev.grade,
          qty_base: ev.qtyBase,
          pieces: ev.pieces,
          weight_kg: ev.weightKg,
          balance_version: ev.balanceVersion,
          last_movement_id: ev.lastMovementId,
          updated_at: ev.updatedAt,
        };
        if (idx === -1) {
          return [...prev, nextRow];
        }
        if (ev.balanceVersion < prev[idx].balance_version) {
          return prev;
        }
        const copy = [...prev];
        copy[idx] = nextRow;
        return copy;
      });

      setFlash(true);
      window.setTimeout(() => setFlash(false), 600);
      appendLog(
        `LIVE stock.updated: grade=${ev.grade} qty=${ev.qtyBase} v${ev.balanceVersion} (inTransit=${ev.inTransit})`
      );
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [apiOrigin, companyId, itemId, siteId, role, fetchBalances, appendLog]);

  const goodTotal = useMemo(() => {
    const sum = balances
      .filter((b) => b.grade === "GOOD")
      .reduce((acc, b) => acc + Number(b.qty_base), 0);
    return sum.toFixed(3);
  }, [balances]);

  const latestVersion = useMemo(() => {
    return balances.reduce((max, b) => Math.max(max, Number(b.balance_version || 0)), 0);
  }, [balances]);

  async function handlePostMovement(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);

    const parsed = Number(qtyInput);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setFeedback({ kind: "err", text: "Quantity must be a positive number." });
      return;
    }

    const signedQty = action === "ISSUE" ? `-${parsed.toFixed(3)}` : parsed.toFixed(3);
    setPostState("loading");
    try {
      const res = await fetch(`${apiOrigin.replace(/\/+$/, "")}/api/v1/movements`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotencyKey: `web-live-${makeUuid()}`,
          entries: [
            {
              itemId: itemId.trim(),
              siteId: siteId.trim(),
              locationId: locationId.trim(),
              grade,
              qtyBase: signedQty,
              movementType: action,
            },
          ],
        }),
      });
      const data = (await res.json()) as {
        txnId?: string;
        error?: { code?: string; message?: string };
      };
      if (!res.ok) {
        throw new Error(data.error?.message ?? `Request failed with HTTP ${res.status}`);
      }
      setPostState("success");
      setFeedback({
        kind: "ok",
        text: `Posted ${action} (${signedQty} ${grade}) — txn ${data.txnId?.slice(0, 8)}`,
      });
      window.setTimeout(() => setPostState("idle"), 1600);
    } catch (err) {
      setPostState("error");
      setFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
      window.setTimeout(() => setPostState("idle"), 2000);
    }
  }

  async function handleReconcile() {
    setReconcileMsg(null);
    setReconcileState("loading");
    try {
      const res = await fetch(`${apiOrigin.replace(/\/+$/, "")}/api/v1/ledger/reconcile`, {
        headers,
      });
      const data = (await res.json()) as {
        ok?: boolean;
        mismatches?: unknown[];
        differences?: unknown[];
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      }
      const mismatchCount =
        (Array.isArray(data.mismatches) ? data.mismatches.length : 0) +
        (Array.isArray(data.differences) ? data.differences.length : 0);
      if (mismatchCount === 0) {
        setReconcileState("success");
        setReconcileMsg({
          kind: "ok",
          text: "Reconciliation passed: stock_balances equals SUM(stock_movements) with 0 differences.",
        });
      } else {
        setReconcileState("error");
        setReconcileMsg({
          kind: "err",
          text: `Found ${mismatchCount} reconciliation mismatch(es).`,
        });
      }
      window.setTimeout(() => setReconcileState("idle"), 1800);
    } catch (err) {
      setReconcileState("error");
      setReconcileMsg({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
      window.setTimeout(() => setReconcileState("idle"), 2000);
    }
  }

  const jumpToWorkspace = () => {
    workspaceRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const currentPin = PINNED_STEPS[displayPinStep] ?? PINNED_STEPS[0];

  return (
    <div className="shell" data-theme={isLightTheme ? "light" : "dark"}>
      <GridOverlay />

      <header className="topbar">
        <div className="grid-container">
          <a href="#top" className="topbar__brand">
            <span className="topbar__dot" aria-hidden="true" />
            StockRoom
          </a>
          <nav className="topbar__nav" aria-label="Primary">
            <a href="#architecture" className="text-link">
              Guarantees
            </a>
            <a href="#workspace" className="text-link">
              Live Workspace
            </a>
          </nav>
        </div>
      </header>

      <section id="top" ref={heroRef} className={`hero ${heroReady ? "is-ready" : ""}`}>
        <div ref={bgLayerRef} className="hero__bg-layer" aria-hidden="true">
          <div className="hero__rails">
            <div className="hero__rail" />
            <div className="hero__rail" />
            <div className="hero__rail" />
          </div>
        </div>

        <div className="grid-container">
          <div className="hero__copy">
            <StaggeredHeadline text="Live ledger inventory for Kovai Build Mart." />
            <p className="hero__sentence">
              Every yard receipt, inter-site transfer, and blind count syncs across showroom and
              yard screens in real time without losing a single unit.
            </p>
            <div className="hero__cta-wrap">
              <ActionButton type="button" onClick={jumpToWorkspace} showArrow>
                Open Live Workspace
              </ActionButton>
            </div>
          </div>

          <div ref={fgLayerRef} className="hero__visual">
            {mount3D ? (
              <Suspense fallback={<GlassFanFallback />}>
                <GlassFanHero />
              </Suspense>
            ) : (
              <GlassFanFallback />
            )}
          </div>
        </div>
      </section>

      <section id="architecture" ref={pinnedRef} className="pinned-band">
        <div className="pinned-band__sticky">
          <div className="grid-container">
            <div className="pinned-card">
              <div className="pinned-card__index" role="tablist" aria-label="System guarantees">
                {PINNED_STEPS.map((step, idx) => (
                  <button
                    key={step.code}
                    type="button"
                    role="tab"
                    aria-selected={idx === displayPinStep}
                    className={`pinned-step ${idx === displayPinStep ? "is-active" : ""}`}
                    onClick={() => setDisplayPinStep(idx)}
                  >
                    <span className="pinned-step__dot" aria-hidden="true" />
                    {step.code}
                  </button>
                ))}
              </div>
              <div key={currentPin.code} className="pinned-card__body">
                <p className="pinned-card__metric">{currentPin.metric}</p>
                <h2 className="pinned-card__title">{currentPin.title}</h2>
                <p className="pinned-card__desc">{currentPin.desc}</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <main id="workspace" ref={workspaceRef} className="workspace">
        <div className="grid-container">
          <div className="workspace__head">
            <h2 className="workspace__title">Staging Operations Workspace</h2>
            <p className="workspace__lead">
              Open this page in two browser tabs and run live stock movements, PO receiving,
              two-step transfers, and blind counts against the StockRoom API.
            </p>
          </div>

          <div className="workspace__controls">
            <label className="role-pill" htmlFor="quickRole">
              <span>Role</span>
              <select
                id="quickRole"
                className="role-pill__select"
                value={role}
                onChange={(e) => setRole(e.target.value as RoleOption)}
              >
                <option value="YARD_SUPERVISOR">YARD_SUPERVISOR</option>
                <option value="SHOWROOM_STAFF">SHOWROOM_STAFF (GOOD only)</option>
                <option value="SHOWROOM_MANAGER">SHOWROOM_MANAGER (GOOD only)</option>
                <option value="ADMINISTRATOR">ADMINISTRATOR</option>
              </select>
            </label>
            <span className={`live-indicator ${connected ? "is-live" : ""}`}>
              <span className="live-indicator__dot" aria-hidden="true" />
              {connected ? "Socket.io Live" : "Disconnected"}
            </span>
          </div>

          <div className="tabs-bar" role="tablist" aria-label="Staging walkthrough workflows">
            {(
              [
                ["01", "live", "Live Stock & Sync"],
                ["02", "po", "PO Receiving"],
                ["03", "transfer", "Transfers"],
                ["04", "count", "Blind Counts"],
              ] as const
            ).map(([num, key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeTab === key}
                className={`tab-btn ${activeTab === key ? "is-active" : ""}`}
                onClick={() => setActiveTab(key)}
              >
                <span className="tab-btn__num">{num}</span>
                <span>{label}</span>
              </button>
            ))}
          </div>

          {activeTab === "live" && (
            <>
              <div className="panel-col-left">
                <div className="panel">
                  <h3 className="panel__title">Live Stock on Hand (GOOD)</h3>
                  <div
                    className={`kpi-value ${flash ? "is-flash" : ""}`}
                    data-testid="live-good-qty"
                  >
                    {goodTotal}
                  </div>
                  <div className="meta-row">
                    <span>Version v{latestVersion}</span>
                    <span>In Transit {inTransit}</span>
                    <span>SKU TMT-12MM-FE550</span>
                  </div>

                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Grade</th>
                        <th>Qty Base</th>
                        <th>Version</th>
                      </tr>
                    </thead>
                    <tbody>
                      {balances.length === 0 ? (
                        <tr>
                          <td colSpan={3}>No balance yet — post an OPENING or RECEIPT movement.</td>
                        </tr>
                      ) : (
                        balances.map((b) => (
                          <tr key={`${b.item_id}:${b.location_id}:${b.grade}`}>
                            <td className="mono">{b.grade}</td>
                            <td className="mono">{formatQty(b.qty_base)}</td>
                            <td className="mono">v{b.balance_version}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>

                  <div className="actions-row">
                    <ActionButton
                      type="button"
                      variant="ghost"
                      state={refreshState}
                      loadingLabel="Refreshing..."
                      successLabel="Synced"
                      onClick={() => void fetchBalances(true)}
                    >
                      Refresh Balances
                    </ActionButton>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      state={reconcileState}
                      loadingLabel="Checking..."
                      successLabel="0 Diffs"
                      onClick={() => void handleReconcile()}
                    >
                      Check Reconciliation (T9)
                    </ActionButton>
                  </div>

                  {reconcileMsg && (
                    <div className="notice" data-kind={reconcileMsg.kind}>
                      {reconcileMsg.text}
                    </div>
                  )}
                </div>
              </div>

              <div className="panel-col-right">
                <div className="panel">
                  <h3 className="panel__title">Post Stock Movement</h3>
                  <p className="panel__desc">
                    Posts directly to /api/v1/movements and broadcasts stock.updated across tabs.
                  </p>
                  <form onSubmit={handlePostMovement}>
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="action">Movement Type</label>
                        <select
                          id="action"
                          value={action}
                          onChange={(e) => setAction(e.target.value as MoveAction)}
                        >
                          <option value="RECEIPT">RECEIPT (+)</option>
                          <option value="ISSUE">ISSUE (-)</option>
                          <option value="OPENING">OPENING (+)</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="grade">Grade</label>
                        <select
                          id="grade"
                          value={grade}
                          onChange={(e) => setGrade(e.target.value as StockGrade)}
                        >
                          <option value="GOOD">GOOD</option>
                          <option value="SECONDS">SECONDS</option>
                          <option value="SCRAP">SCRAP</option>
                        </select>
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="qty">Quantity (base units)</label>
                      <input
                        id="qty"
                        type="number"
                        step="0.001"
                        min="0.001"
                        value={qtyInput}
                        onChange={(e) => setQtyInput(e.target.value)}
                        required
                      />
                    </div>

                    <div className="actions-row">
                      <ActionButton
                        type="submit"
                        state={postState}
                        loadingLabel="Posting..."
                        successLabel="Posted"
                        showArrow
                      >
                        Post {action}
                      </ActionButton>
                    </div>
                  </form>

                  {feedback && (
                    <div className="notice" data-kind={feedback.kind}>
                      {feedback.text}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {activeTab === "po" && (
            <PurchaseOrderPanel scope={scope} onStockChanged={() => void fetchBalances()} />
          )}

          {activeTab === "transfer" && (
            <TransferPanel scope={scope} onStockChanged={() => void fetchBalances()} />
          )}

          {activeTab === "count" && (
            <BlindCountPanel scope={scope} onStockChanged={() => void fetchBalances()} />
          )}

          <div className="scope-bar">
            <button
              type="button"
              className="scope-bar__toggle"
              aria-expanded={scopeOpen}
              onClick={() => setScopeOpen((prev) => !prev)}
            >
              <span className="scope-bar__summary">
                <span className="scope-bar__label">Connection &amp; Scope</span>
                <span className="scope-bar__meta">{apiOrigin}</span>
                <span className="scope-bar__meta">Item {itemId.slice(0, 8)}</span>
              </span>
              <span className="scope-bar__action">
                {scopeOpen ? "Hide settings" : "Configure server & IDs"}
              </span>
            </button>

            {scopeOpen && (
              <div className="scope-bar__body">
                <div className="field">
                  <label htmlFor="apiOrigin">API / Socket.io Server URL</label>
                  <input
                    id="apiOrigin"
                    value={apiOrigin}
                    onChange={(e) => setApiOrigin(e.target.value)}
                  />
                </div>
                <div className="scope-grid">
                  <div className="field">
                    <label htmlFor="companyId">Company ID</label>
                    <input
                      id="companyId"
                      value={companyId}
                      onChange={(e) => setCompanyId(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="itemId">Item ID</label>
                    <input
                      id="itemId"
                      value={itemId}
                      onChange={(e) => setItemId(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="siteId">Source Site ID</label>
                    <input
                      id="siteId"
                      value={siteId}
                      onChange={(e) => setSiteId(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="locationId">Source Location ID</label>
                    <input
                      id="locationId"
                      value={locationId}
                      onChange={(e) => setLocationId(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="destSiteId">Destination Site ID</label>
                    <input
                      id="destSiteId"
                      value={destSiteId}
                      onChange={(e) => setDestSiteId(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="destLocationId">Destination Location ID</label>
                    <input
                      id="destLocationId"
                      value={destLocationId}
                      onChange={(e) => setDestLocationId(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="panel-col-full">
            <div className="panel">
              <div className="panel__head">
                <h3 className="panel__title">Real-Time Event Stream</h3>
                <span className="mono">{eventLog.length} events</span>
              </div>
              {eventLog.length === 0 ? (
                <p className="panel__desc" style={{ marginBottom: 0 }}>
                  Waiting for Socket.io events...
                </p>
              ) : (
                <ul className="log-list">
                  {eventLog.map((line, idx) => (
                    <li key={`${idx}-${line}`} className="log-item">
                      {line}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
