import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import "./App.css";

type StockGrade = "GOOD" | "SECONDS" | "SCRAP";
type RoleOption = "YARD_SUPERVISOR" | "SHOWROOM_STAFF" | "SHOWROOM_MANAGER" | "ADMINISTRATOR";
type MoveAction = "RECEIPT" | "ISSUE" | "OPENING";

interface BalanceRow {
  company_id: string;
  item_id: string;
  site_id: string;
  location_id: string;
  grade: StockGrade;
  qty_base: string;
  pieces: string | null;
  weight_kg: string | null;
  balance_version: number;
  last_movement_id: string | null;
  updated_at: string;
}

interface StockUpdatedEvent {
  companyId: string;
  itemId: string;
  siteId: string;
  locationId: string;
  grade: StockGrade;
  qtyBase: string;
  pieces: string | null;
  weightKg: string | null;
  inTransit: string;
  balanceVersion: number;
  lastMovementId: string | null;
  updatedAt: string;
  emittedAt: string;
}

const DEFAULT_API_ORIGIN =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, "") ||
  "http://localhost:4000";

// Shared deterministic UUIDs so multiple open browser tabs immediately watch the same item
const DEFAULT_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const DEFAULT_SITE_ID = "22222222-2222-4222-8222-222222222222";
const DEFAULT_LOCATION_ID = "33333333-3333-4333-8333-333333333333";
const DEFAULT_ITEM_ID = "44444444-4444-4444-8444-444444444444";

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function formatQty(val: string | number): string {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(3) : String(val);
}

export default function App() {
  const actorIdRef = useRef<string>(makeUuid());
  const socketRef = useRef<Socket | null>(null);

  const [apiOrigin, setApiOrigin] = useState(DEFAULT_API_ORIGIN);
  const [companyId, setCompanyId] = useState(DEFAULT_COMPANY_ID);
  const [siteId, setSiteId] = useState(DEFAULT_SITE_ID);
  const [locationId, setLocationId] = useState(DEFAULT_LOCATION_ID);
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
  const [posting, setPosting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [reconcileMsg, setReconcileMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null
  );

  const appendLog = useCallback((entry: string) => {
    const stamp = new Date().toLocaleTimeString();
    setEventLog((prev) => [`[${stamp}] ${entry}`, ...prev].slice(0, 25));
  }, []);

  const headers = useMemo(
    () => ({
      "Content-Type": "application/json",
      "x-company-id": companyId.trim(),
      "x-actor-id": actorIdRef.current,
      "x-role": role,
    }),
    [companyId, role]
  );

  const fetchBalances = useCallback(async () => {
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
    } catch (err) {
      appendLog(`Fetch error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [apiOrigin, itemId, siteId, headers, appendLog]);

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
    setPosting(true);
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
      setFeedback({
        kind: "ok",
        text: `Posted ${action} (${signedQty} ${grade}) — txn ${data.txnId?.slice(0, 8)}`,
      });
    } catch (err) {
      setFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPosting(false);
    }
  }

  async function handleReconcile() {
    setReconcileMsg(null);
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
        setReconcileMsg({
          kind: "ok",
          text: "Reconciliation passed: stock_balances equals SUM(stock_movements) with 0 differences.",
        });
      } else {
        setReconcileMsg({
          kind: "err",
          text: `Found ${mismatchCount} reconciliation mismatch(es).`,
        });
      }
    } catch (err) {
      setReconcileMsg({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <main className="page">
      <header className="header">
        <div>
          <h1>StockRoom — Live Stock Monitor</h1>
          <p className="subtitle">
            Open this page in two browser tabs and post a movement to watch stock update live via
            Socket.io.
          </p>
        </div>
        <span className={`badge ${connected ? "connected" : "disconnected"}`}>
          <span className="dot" />
          {connected ? "Socket.io Live" : "Disconnected"}
        </span>
      </header>

      <section className="grid">
        <div className="card">
          <h2>Live Stock on Hand (GOOD)</h2>
          <div className={`stock-number ${flash ? "flash" : ""}`} data-testid="live-good-qty">
            {goodTotal}
          </div>
          <div className="meta">
            <span>Version: v{latestVersion}</span>
            <span>In Transit: {inTransit}</span>
            <span>Role: {role}</span>
          </div>

          <table className="table">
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
                    <td>{b.grade}</td>
                    <td>{formatQty(b.qty_base)}</td>
                    <td>v{b.balance_version}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <div className="row" style={{ marginTop: 12 }}>
            <button type="button" className="btn btn-secondary" onClick={() => void fetchBalances()}>
              Refresh Balances
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => void handleReconcile()}>
              Check Reconciliation (T9)
            </button>
          </div>
          {reconcileMsg && (
            <div className={`banner ${reconcileMsg.kind}`}>{reconcileMsg.text}</div>
          )}
        </div>

        <div className="card">
          <h2>Post Stock Movement</h2>
          <form onSubmit={handlePostMovement}>
            <div className="row">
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

            <button type="submit" className="btn btn-primary" disabled={posting}>
              {posting ? "Posting..." : `Post ${action}`}
            </button>
          </form>

          {feedback && <div className={`banner ${feedback.kind}`}>{feedback.text}</div>}
        </div>
      </section>

      <section className="grid">
        <div className="card">
          <h2>Connection & Scope</h2>
          <div className="field">
            <label htmlFor="apiOrigin">API / Socket.io Server URL</label>
            <input
              id="apiOrigin"
              value={apiOrigin}
              onChange={(e) => setApiOrigin(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="role">Viewing Role</label>
            <select
              id="role"
              value={role}
              onChange={(e) => setRole(e.target.value as RoleOption)}
            >
              <option value="YARD_SUPERVISOR">YARD_SUPERVISOR (sees all grades)</option>
              <option value="SHOWROOM_STAFF">SHOWROOM_STAFF (GOOD only — T13)</option>
              <option value="SHOWROOM_MANAGER">SHOWROOM_MANAGER (GOOD only — T13)</option>
              <option value="ADMINISTRATOR">ADMINISTRATOR (sees all grades)</option>
            </select>
          </div>
          <div className="row">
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
              <input id="itemId" value={itemId} onChange={(e) => setItemId(e.target.value)} />
            </div>
          </div>
          <div className="row">
            <div className="field">
              <label htmlFor="siteId">Site ID</label>
              <input id="siteId" value={siteId} onChange={(e) => setSiteId(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="locationId">Location ID</label>
              <input
                id="locationId"
                value={locationId}
                onChange={(e) => setLocationId(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <h2>Real-Time Event Stream</h2>
          {eventLog.length === 0 ? (
            <p className="subtitle">Waiting for Socket.io events...</p>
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
      </section>
    </main>
  );
}
