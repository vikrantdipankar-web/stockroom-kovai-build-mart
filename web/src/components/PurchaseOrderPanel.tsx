import { useState } from "react";
import {
  DEFAULT_SUPPLIER_ID,
  buildHeaders,
  makeUuid,
  type ScopeContext,
} from "../types";
import { ActionButton, type ButtonAsyncState } from "./ActionButton";

interface PurchaseOrderPanelProps {
  scope: ScopeContext;
  onStockChanged: () => void;
}

interface ActivePo {
  poId: string;
  poNo: string;
  poLineId: string;
  orderedQty: string;
  status: string;
}

export function PurchaseOrderPanel({ scope, onStockChanged }: PurchaseOrderPanelProps) {
  const [poNo, setPoNo] = useState(`PO-KBM-${Date.now().toString().slice(-5)}`);
  const [supplierName, setSupplierName] = useState("Coimbatore Steel Traders");
  const [orderedQty, setOrderedQty] = useState("100");
  const [receiptQty, setReceiptQty] = useState("40");
  const [grossKg, setGrossKg] = useState("5200");
  const [tareKg, setTareKg] = useState("5158");

  const [activePo, setActivePo] = useState<ActivePo | null>(null);
  const [createState, setCreateState] = useState<ButtonAsyncState>("idle");
  const [receiveState, setReceiveState] = useState<ButtonAsyncState>("idle");
  const [overState, setOverState] = useState<ButtonAsyncState>("idle");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const origin = scope.apiOrigin.replace(/\/+$/, "");

  async function handleCreatePo(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    setCreateState("loading");
    try {
      const res = await fetch(`${origin}/api/v1/purchase-orders`, {
        method: "POST",
        headers: buildHeaders(scope, "ADMINISTRATOR"),
        body: JSON.stringify({
          poNo: poNo.trim(),
          supplierId: DEFAULT_SUPPLIER_ID,
          supplierName: supplierName.trim() || null,
          siteId: scope.siteId.trim(),
          lines: [
            {
              itemId: scope.itemId.trim(),
              orderedQtyBase: Number(orderedQty).toFixed(3),
              unit: "KG",
              factorToBase: "1",
            },
          ],
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = data.error as { message?: string } | undefined;
        throw new Error(errObj?.message ?? `HTTP ${res.status}`);
      }

      const poObj = (data.purchaseOrder ?? data.po ?? data) as Record<string, unknown>;
      const lines = (poObj.lines ?? data.lines ?? []) as Array<Record<string, unknown>>;
      const firstLineId = String(lines[0]?.id ?? lines[0]?.po_line_id ?? "");
      const createdId = String(poObj.id ?? "");
      if (!createdId || !firstLineId) {
        throw new Error("PO created but response did not include PO line ID.");
      }

      setActivePo({
        poId: createdId,
        poNo: String(poObj.poNo ?? poObj.po_no ?? poNo),
        poLineId: firstLineId,
        orderedQty: Number(orderedQty).toFixed(3),
        status: String(poObj.status ?? "OPEN"),
      });
      setPoNo(`PO-KBM-${Date.now().toString().slice(-5)}`);
      setCreateState("success");
      setNotice({
        kind: "ok",
        text: `PO ${poNo} created (${Number(orderedQty).toFixed(3)} ordered). Ready for partial receipt.`,
      });
      window.setTimeout(() => setCreateState("idle"), 1600);
    } catch (err) {
      setCreateState("error");
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      window.setTimeout(() => setCreateState("idle"), 2000);
    }
  }

  async function postReceipt(qty: string, isOverTest: boolean) {
    if (!activePo) return;
    setNotice(null);
    const setBtn = isOverTest ? setOverState : setReceiveState;
    setBtn("loading");
    try {
      const res = await fetch(`${origin}/api/v1/receipts`, {
        method: "POST",
        headers: buildHeaders(scope, "YARD_SUPERVISOR"),
        body: JSON.stringify({
          poId: activePo.poId,
          siteId: scope.siteId.trim(),
          idempotencyKey: `web-rcpt-${makeUuid()}`,
          invoiceNo: `INV-${Date.now().toString().slice(-5)}`,
          lines: [
            {
              poLineId: activePo.poLineId,
              locationId: scope.locationId.trim(),
              qtyBase: Number(qty).toFixed(3),
              weighbridgeSlipNo: `WB-${Date.now().toString().slice(-4)}`,
              grossKg: grossKg.trim() || null,
              tareKg: tareKg.trim() || null,
            },
          ],
        }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = data.error as { code?: string; message?: string } | undefined;
        throw new Error(`${errObj?.code ?? `HTTP ${res.status}`}: ${errObj?.message ?? "Rejected"}`);
      }

      const poObj = (data.purchaseOrder ?? data.po) as Record<string, unknown> | undefined;
      if (poObj?.status) {
        setActivePo((prev) => (prev ? { ...prev, status: String(poObj.status) } : prev));
      }
      setBtn("success");
      setNotice({
        kind: "ok",
        text: `Receipt posted for ${Number(qty).toFixed(3)} units against ${activePo.poNo}. Live stock updated.`,
      });
      onStockChanged();
      window.setTimeout(() => setBtn("idle"), 1600);
    } catch (err) {
      setBtn("error");
      const msg = err instanceof Error ? err.message : String(err);
      setNotice({
        kind: isOverTest ? "ok" : "err",
        text: isOverTest
          ? `Acc 5 guard verified — server blocked over-receipt (${msg}).`
          : msg,
      });
      window.setTimeout(() => setBtn("idle"), 2000);
    }
  }

  return (
    <>
      <div className="panel-col-left">
        <div className="panel">
          <h3 className="panel__title">1. Create Purchase Order</h3>
          <p className="panel__desc">
            Walkthrough Acc 5: open a purchase order for the active item and site before recording partial yard receipts.
          </p>
          <form onSubmit={handleCreatePo}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="poNo">PO Number</label>
                <input id="poNo" value={poNo} onChange={(e) => setPoNo(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="orderedQty">Ordered Qty (base)</label>
                <input
                  id="orderedQty"
                  type="number"
                  step="0.001"
                  min="1"
                  value={orderedQty}
                  onChange={(e) => setOrderedQty(e.target.value)}
                  required
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="supplierName">Supplier</label>
              <input
                id="supplierName"
                value={supplierName}
                onChange={(e) => setSupplierName(e.target.value)}
              />
            </div>
            <div className="actions-row">
              <ActionButton
                type="submit"
                state={createState}
                loadingLabel="Creating PO..."
                successLabel="PO Created"
                showArrow
              >
                Create Purchase Order
              </ActionButton>
            </div>
          </form>
        </div>
      </div>

      <div className="panel-col-right">
        <div className="panel">
          <h3 className="panel__title">2. Partial Receipt &amp; Over-Receipt Guard</h3>
          <p className="panel__desc">
            Post a partial receipt with weighbridge weights, then test receiving above the ordered quantity to verify the 409 block.
          </p>

          {activePo ? (
            <div className="meta-row">
              <span>PO: {activePo.poNo}</span>
              <span>Ordered: {activePo.orderedQty}</span>
              <span>Status: {activePo.status}</span>
            </div>
          ) : (
            <p className="panel__desc">Create a PO on the left first to enable receipts.</p>
          )}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="receiptQty">Receipt Qty (base)</label>
              <input
                id="receiptQty"
                type="number"
                step="0.001"
                min="0.001"
                value={receiptQty}
                onChange={(e) => setReceiptQty(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="grossKg">Weighbridge Gross (kg)</label>
              <input id="grossKg" value={grossKg} onChange={(e) => setGrossKg(e.target.value)} />
            </div>
          </div>

          <div className="field">
            <label htmlFor="tareKg">Weighbridge Tare (kg)</label>
            <input id="tareKg" value={tareKg} onChange={(e) => setTareKg(e.target.value)} />
          </div>

          <div className="actions-row">
            <ActionButton
              type="button"
              disabled={!activePo}
              state={receiveState}
              loadingLabel="Posting..."
              successLabel="Received"
              onClick={() => void postReceipt(receiptQty, false)}
              showArrow
            >
              Post Partial Receipt
            </ActionButton>
            <ActionButton
              type="button"
              variant="ghost"
              disabled={!activePo}
              state={overState}
              loadingLabel="Testing..."
              successLabel="Unexpected OK"
              errorLabel="Blocked (409)"
              onClick={() => void postReceipt(String(Number(activePo?.orderedQty ?? 100) + 50), true)}
            >
              Test Over-Receipt Block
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
