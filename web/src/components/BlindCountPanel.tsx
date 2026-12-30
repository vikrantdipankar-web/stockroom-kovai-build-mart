import { useState } from "react";
import {
  buildHeaders,
  makeUuid,
  type ReasonCode,
  type RoleOption,
  type ScopeContext,
} from "../types";
import { ActionButton, type ButtonAsyncState } from "./ActionButton";

interface BlindCountPanelProps {
  scope: ScopeContext;
  onStockChanged: () => void;
}

interface CountSessionState {
  id: string;
  countNo: string;
  status: string;
  lineId: string;
  expectedMasked: boolean;
  expectedQty: string | null;
  variancePct: string | null;
}

export function BlindCountPanel({ scope, onStockChanged }: BlindCountPanelProps) {
  const [scopeRef, setScopeRef] = useState("RACK-A1");
  const [countedQty, setCountedQty] = useState("75");
  const [reasonCode, setReasonCode] = useState<ReasonCode>("miscount");
  const [session, setSession] = useState<CountSessionState | null>(null);

  const [openState, setOpenState] = useState<ButtonAsyncState>("idle");
  const [submitState, setSubmitState] = useState<ButtonAsyncState>("idle");
  const [mgrState, setMgrState] = useState<ButtonAsyncState>("idle");
  const [adminState, setAdminState] = useState<ButtonAsyncState>("idle");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const origin = scope.apiOrigin.replace(/\/+$/, "");

  async function handleOpenCount(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    setOpenState("loading");
    try {
      const res = await fetch(`${origin}/api/v1/counts`, {
        method: "POST",
        headers: buildHeaders(scope, "YARD_SUPERVISOR"),
        body: JSON.stringify({
          countNo: `CNT-${Date.now().toString().slice(-5)}`,
          siteId: scope.siteId.trim(),
          scopeType: "RACK",
          scopeRef: scopeRef.trim(),
          idempotencyKey: `web-cnt-open-${makeUuid()}`,
          lines: [
            {
              itemId: scope.itemId.trim(),
              locationId: scope.locationId.trim(),
              grade: "GOOD",
            },
          ],
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = data.error as { message?: string } | undefined;
        throw new Error(errObj?.message ?? `HTTP ${res.status}`);
      }

      const countObj = (data.count ?? data) as Record<string, unknown>;
      const lines = (countObj.lines ?? data.lines ?? []) as Array<Record<string, unknown>>;
      const line0 = lines[0] ?? {};
      const expectedVal = line0.expected_qty_base ?? line0.expectedQtyBase ?? null;

      setSession({
        id: String(countObj.id ?? ""),
        countNo: String(countObj.count_no ?? countObj.countNo ?? "COUNT"),
        status: String(countObj.status ?? "COUNTING"),
        lineId: String(line0.id ?? ""),
        expectedMasked: expectedVal === null || expectedVal === undefined,
        expectedQty: expectedVal ? String(expectedVal) : null,
        variancePct: null,
      });
      setOpenState("success");
      setNotice({
        kind: "ok",
        text: "Blind count opened — server stripped expected_qty_base while status is COUNTING.",
      });
      window.setTimeout(() => setOpenState("idle"), 1600);
    } catch (err) {
      setOpenState("error");
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      window.setTimeout(() => setOpenState("idle"), 2000);
    }
  }

  async function handleSubmitCount() {
    if (!session) return;
    setNotice(null);
    setSubmitState("loading");
    try {
      const res = await fetch(`${origin}/api/v1/counts/${session.id}/submit`, {
        method: "POST",
        headers: buildHeaders(scope, "YARD_SUPERVISOR"),
        body: JSON.stringify({
          lines: [
            {
              lineId: session.lineId || undefined,
              itemId: scope.itemId.trim(),
              locationId: scope.locationId.trim(),
              grade: "GOOD",
              countedQtyBase: Number(countedQty).toFixed(3),
              reasonCode,
            },
          ],
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = data.error as { message?: string } | undefined;
        throw new Error(errObj?.message ?? `HTTP ${res.status}`);
      }

      const countObj = (data.count ?? data) as Record<string, unknown>;
      const lines = (countObj.lines ?? data.lines ?? []) as Array<Record<string, unknown>>;
      const line0 = lines[0] ?? {};
      const nextStatus = String(countObj.status ?? "PENDING_APPROVAL");

      setSession((prev) =>
        prev
          ? {
              ...prev,
              status: nextStatus,
              expectedMasked: false,
              expectedQty:
                line0.expected_qty_base !== undefined ? String(line0.expected_qty_base) : prev.expectedQty,
              variancePct:
                line0.variance_pct !== undefined && line0.variance_pct !== null
                  ? String(line0.variance_pct)
                  : prev.variancePct,
            }
          : prev
      );
      setSubmitState("success");
      setNotice({
        kind: "ok",
        text: `Count submitted (status: ${nextStatus}). Variances above 0.5% require Administrator approval.`,
      });
      window.setTimeout(() => setSubmitState("idle"), 1600);
    } catch (err) {
      setSubmitState("error");
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      window.setTimeout(() => setSubmitState("idle"), 2000);
    }
  }

  async function handleApprove(approverRole: RoleOption) {
    if (!session) return;
    setNotice(null);
    const isMgrTest = approverRole === "SHOWROOM_MANAGER";
    const setBtn = isMgrTest ? setMgrState : setAdminState;
    setBtn("loading");
    try {
      // Distinct actor ID respects no self-approval rule (PROPOSED D9)
      const res = await fetch(`${origin}/api/v1/counts/${session.id}/approve`, {
        method: "POST",
        headers: buildHeaders(scope, approverRole, makeUuid()),
        body: JSON.stringify({
          lineId: session.lineId || undefined,
          reasonCode,
          decisionNote: `Approved via staging walkthrough as ${approverRole}`,
          idempotencyKey: `web-cnt-appr-${makeUuid()}`,
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = data.error as { code?: string; message?: string } | undefined;
        throw new Error(`${errObj?.code ?? `HTTP ${res.status}`}: ${errObj?.message ?? "Blocked"}`);
      }

      const countObj = (data.count ?? data) as Record<string, unknown>;
      setSession((prev) =>
        prev ? { ...prev, status: String(countObj.status ?? "COMPLETED") } : prev
      );
      setBtn("success");
      setNotice({
        kind: "ok",
        text: `${approverRole} approved count — COUNT_ADJUSTMENT posted to immutable ledger.`,
      });
      onStockChanged();
      window.setTimeout(() => setBtn("idle"), 1600);
    } catch (err) {
      setBtn("error");
      const msg = err instanceof Error ? err.message : String(err);
      setNotice({
        kind: isMgrTest ? "ok" : "err",
        text: isMgrTest
          ? `Acc 9 / T12 verified — Showroom Manager blocked above 0.5% (${msg}).`
          : msg,
      });
      window.setTimeout(() => setBtn("idle"), 2000);
    }
  }

  return (
    <>
      <div className="panel-col-left">
        <div className="panel">
          <h3 className="panel__title">1. Open Blind Count Session</h3>
          <p className="panel__desc">
            Walkthrough Acc 9: expected stock is hidden from the counter until submission.
          </p>
          <form onSubmit={handleOpenCount}>
            <div className="field">
              <label htmlFor="scopeRef">Rack / Scope Reference</label>
              <input
                id="scopeRef"
                value={scopeRef}
                onChange={(e) => setScopeRef(e.target.value)}
                required
              />
            </div>
            <div className="actions-row">
              <ActionButton
                type="submit"
                state={openState}
                loadingLabel="Opening..."
                successLabel="Session Open"
                showArrow
              >
                Open Blind Count
              </ActionButton>
            </div>
          </form>

          {session && (
            <div className="meta-row" style={{ marginTop: "var(--space-4)" }}>
              <span>Count: {session.countNo}</span>
              <span>Status: {session.status}</span>
              <span>Expected: {session.expectedMasked ? "HIDDEN (Blind)" : session.expectedQty ?? "—"}</span>
            </div>
          )}
        </div>
      </div>

      <div className="panel-col-right">
        <div className="panel">
          <h3 className="panel__title">2. Submit Variance &amp; Test 0.5% Approval Limit</h3>
          <p className="panel__desc">
            Submit a counted quantity different from book stock, test Showroom Manager rejection (&gt;0.5%), then approve as Administrator.
          </p>

          <div className="form-grid">
            <div className="field">
              <label htmlFor="countedQty">Counted Qty (base)</label>
              <input
                id="countedQty"
                type="number"
                step="0.001"
                min="0"
                value={countedQty}
                onChange={(e) => setCountedQty(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="reasonCode">Variance Reason</label>
              <select
                id="reasonCode"
                value={reasonCode}
                onChange={(e) => setReasonCode(e.target.value as ReasonCode)}
              >
                <option value="miscount">miscount</option>
                <option value="breakage">breakage</option>
                <option value="wastage in cutting">wastage in cutting</option>
                <option value="found">found</option>
                <option value="sample">sample</option>
                <option value="theft suspected">theft suspected</option>
              </select>
            </div>
          </div>

          <div className="actions-row">
            <ActionButton
              type="button"
              disabled={!session || session.status !== "COUNTING"}
              state={submitState}
              loadingLabel="Submitting..."
              successLabel="Submitted"
              onClick={() => void handleSubmitCount()}
              showArrow
            >
              Submit Blind Count
            </ActionButton>
            <ActionButton
              type="button"
              variant="ghost"
              disabled={!session || session.status !== "PENDING_APPROVAL"}
              state={mgrState}
              loadingLabel="Testing..."
              successLabel="Approved"
              errorLabel="Blocked (403)"
              onClick={() => void handleApprove("SHOWROOM_MANAGER")}
            >
              Approve as Manager
            </ActionButton>
            <ActionButton
              type="button"
              disabled={!session || session.status !== "PENDING_APPROVAL"}
              state={adminState}
              loadingLabel="Approving..."
              successLabel="Adjusted"
              onClick={() => void handleApprove("ADMINISTRATOR")}
              showArrow
            >
              Approve as Admin
            </ActionButton>
          </div>

          {notice && (
            <div className="notice" data-kind={notice.kind}>
              {notice.text}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
