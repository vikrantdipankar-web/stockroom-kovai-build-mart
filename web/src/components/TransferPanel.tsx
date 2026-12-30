import { useState } from "react";
import { buildHeaders, type ScopeContext } from "../types";
import { ActionButton, type ButtonAsyncState } from "./ActionButton";

interface TransferPanelProps {
  scope: ScopeContext;
  onStockChanged: () => void;
}

interface ActiveTransfer {
  id: string;
  transferNo: string;
  status: string;
  qtyBase: string;
}

export function TransferPanel({ scope, onStockChanged }: TransferPanelProps) {
  const [transferNo, setTransferNo] = useState(`TRF-KBM-${Date.now().toString().slice(-5)}`);
  const [qtyBase, setQtyBase] = useState("10");
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransfer | null>(null);

  const [createState, setCreateState] = useState<ButtonAsyncState>("idle");
  const [dispatchState, setDispatchState] = useState<ButtonAsyncState>("idle");
  const [receiveState, setReceiveState] = useState<ButtonAsyncState>("idle");
  const [doubleState, setDoubleState] = useState<ButtonAsyncState>("idle");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const origin = scope.apiOrigin.replace(/\/+$/, "");

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    setCreateState("loading");
    try {
      const res = await fetch(`${origin}/api/v1/transfers`, {
        method: "POST",
        headers: buildHeaders(scope, "ADMINISTRATOR"),
        body: JSON.stringify({
          transferNo: transferNo.trim(),
          fromSiteId: scope.siteId.trim(),
          toSiteId: scope.destSiteId.trim(),
          lines: [
            {
              itemId: scope.itemId.trim(),
              sourceLocationId: scope.locationId.trim(),
              destinationLocationId: scope.destLocationId.trim(),
              qtyBase: Number(qtyBase).toFixed(3),
              grade: "GOOD",
            },
          ],
        }),
      });
      const data = (await res.json()) as {
        transfer?: { id: string; transferNo?: string; transfer_no?: string; status: string };
        error?: { code?: string; message?: string };
      };
      if (!res.ok || !data.transfer) {
        throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      }
      setActiveTransfer({
        id: data.transfer.id,
        transferNo: data.transfer.transferNo ?? data.transfer.transfer_no ?? transferNo,
        status: data.transfer.status,
        qtyBase: Number(qtyBase).toFixed(3),
      });
      setTransferNo(`TRF-KBM-${Date.now().toString().slice(-5)}`);
      setCreateState("success");
      setNotice({
        kind: "ok",
        text: `Transfer ${data.transfer.id.slice(0, 8)} created in ${data.transfer.status} state.`,
      });
      window.setTimeout(() => setCreateState("idle"), 1600);
    } catch (err) {
      setCreateState("error");
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      window.setTimeout(() => setCreateState("idle"), 2000);
    }
  }

  async function runTransition(step: "dispatch" | "receive", isDoubleTest = false) {
    if (!activeTransfer) return;
    setNotice(null);
    const setBtn =
      step === "dispatch" ? setDispatchState : isDoubleTest ? setDoubleState : setReceiveState;
    setBtn("loading");
    try {
      const res = await fetch(`${origin}/api/v1/transfers/${activeTransfer.id}/${step}`, {
        method: "POST",
        headers: buildHeaders(scope, "YARD_SUPERVISOR"),
      });
      const data = (await res.json()) as {
        transfer?: { status: string };
        error?: { code?: string; message?: string };
      };
      if (!res.ok || !data.transfer) {
        throw new Error(
          `${data.error?.code ?? `HTTP ${res.status}`}: ${data.error?.message ?? "Rejected"}`
        );
      }
      setActiveTransfer((prev) => (prev ? { ...prev, status: data.transfer!.status } : prev));
      setBtn("success");
      setNotice({
        kind: "ok",
        text:
          step === "dispatch"
            ? `Dispatched ${activeTransfer.qtyBase} units into __SYSTEM_TRANSIT__.`
            : `Received ${activeTransfer.qtyBase} units at destination site.`,
      });
      onStockChanged();
      window.setTimeout(() => setBtn("idle"), 1600);
    } catch (err) {
      setBtn("error");
      const msg = err instanceof Error ? err.message : String(err);
      setNotice({
        kind: isDoubleTest ? "ok" : "err",
        text: isDoubleTest
          ? `Acc 6 guard verified — second receipt blocked (${msg}).`
          : msg,
      });
      window.setTimeout(() => setBtn("idle"), 2000);
    }
  }

  return (
    <>
      <div className="panel-col-left">
        <div className="panel">
          <h3 className="panel__title">1. Create Inter-Site Transfer</h3>
          <p className="panel__desc">
            Walkthrough Acc 6: move stock from the source yard to a destination site through system transit. Ensure source stock is available first.
          </p>
          <form onSubmit={handleCreate}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="transferNo">Transfer Number</label>
                <input
                  id="transferNo"
                  value={transferNo}
                  onChange={(e) => setTransferNo(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="transferQty">Quantity (GOOD)</label>
                <input
                  id="transferQty"
                  type="number"
                  step="0.001"
                  min="0.001"
                  value={qtyBase}
                  onChange={(e) => setQtyBase(e.target.value)}
                  required
                />
              </div>
            </div>
            <div className="actions-row">
              <ActionButton
                type="submit"
                state={createState}
                loadingLabel="Creating..."
                successLabel="Draft Created"
                showArrow
              >
                Create Transfer Draft
              </ActionButton>
            </div>
          </form>
        </div>
      </div>

      <div className="panel-col-right">
        <div className="panel">
          <h3 className="panel__title">2. Two-Step Dispatch &amp; Receive</h3>
          <p className="panel__desc">
            Dispatch moves stock into transit. Receive lands it at the destination. Re-clicking Receive proves double-receipt is rejected.
          </p>

          {activeTransfer ? (
            <div className="meta-row">
              <span>Transfer: {activeTransfer.transferNo}</span>
              <span>Qty: {activeTransfer.qtyBase}</span>
              <span>Status: {activeTransfer.status}</span>
            </div>
          ) : (
            <p className="panel__desc">Create a draft transfer on the left to begin.</p>
          )}

          <div className="actions-row">
            <ActionButton
              type="button"
              disabled={!activeTransfer || activeTransfer.status !== "DRAFT"}
              state={dispatchState}
              loadingLabel="Dispatching..."
              successLabel="Dispatched"
              onClick={() => void runTransition("dispatch")}
              showArrow
            >
              Dispatch to Transit
            </ActionButton>
            <ActionButton
              type="button"
              disabled={!activeTransfer || activeTransfer.status !== "DISPATCHED"}
              state={receiveState}
              loadingLabel="Receiving..."
              successLabel="Received"
              onClick={() => void runTransition("receive", false)}
              showArrow
            >
              Receive at Destination
            </ActionButton>
            <ActionButton
              type="button"
              variant="ghost"
              disabled={!activeTransfer || activeTransfer.status !== "RECEIVED"}
              state={doubleState}
              loadingLabel="Testing..."
              successLabel="Unexpected OK"
              errorLabel="Blocked"
              onClick={() => void runTransition("receive", true)}
            >
              Test Double-Receive Block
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
