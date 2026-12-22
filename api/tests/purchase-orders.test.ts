import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app";
import { pool } from "../src/db";

let server: Server;
let baseUrl = "";
const createdCompanies: string[] = [];

function newCompany() {
  const id = crypto.randomUUID();
  createdCompanies.push(id);
  return id;
}

function makeHeaders(companyId: string, actorId = crypto.randomUUID(), role = "ADMINISTRATOR") {
  return {
    "x-company-id": companyId,
    "x-actor-id": actorId,
    "x-role": role,
    "content-type": "application/json",
  };
}

before(async () => {
  const sqlPath = path.resolve(__dirname, "../sql/003_purchase_orders.sql");
  const sql = fs.readFileSync(sqlPath, "utf8").replace(/^\uFEFF/, "");
  await pool.query(sql);

  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
      }
      resolve();
    });
  });
});

after(async () => {
  for (const companyId of createdCompanies) {
    await pool.query("DELETE FROM receipt_lines WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM receipts WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM po_lines WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM purchase_orders WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM stock_balances WHERE company_id = $1", [companyId]);
    await pool.query("ALTER TABLE stock_movements DISABLE TRIGGER trg_stock_movements_immutable");
    await pool.query("DELETE FROM stock_movements WHERE company_id = $1", [companyId]);
    await pool.query("ALTER TABLE stock_movements ENABLE TRIGGER trg_stock_movements_immutable");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  await pool.end();
});

describe("Purchase Order Receiving API", () => {
  test("allows part receipt (3 of 5 leaves 2 open), rejects over-receipt, replays idempotently, and closes PO on completion", async () => {
    const companyId = newCompany();
    const purchaseActor = crypto.randomUUID();
    const yardActor = crypto.randomUUID();
    const supplierId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    // 1. Create PO for 5 units
    const createRes = await fetch(`${baseUrl}/purchase-orders`, {
      method: "POST",
      headers: makeHeaders(companyId, purchaseActor, "PURCHASE"),
      body: JSON.stringify({
        poNo: `PO-${crypto.randomUUID().slice(0, 8)}`,
        supplierId,
        supplierName: "Coimbatore Steel Traders",
        siteId,
        lines: [
          {
            itemId,
            orderedQtyBase: "5.000",
            unit: "BOX",
            unitCost: "385.0000",
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const poId = created.purchaseOrder.id as string;
    const poLineId = created.purchaseOrder.lines[0].id as string;
    assert.equal(created.purchaseOrder.status, "OPEN");
    assert.equal(created.purchaseOrder.lines[0].ordered_qty_base, "5.000");
    assert.equal(created.purchaseOrder.lines[0].received_qty_base, "0.000");
    assert.equal(created.purchaseOrder.lines[0].open_qty_base, "5.000");

    // 2. Part receipt: receive 3 of 5 units
    const firstIdemKey = `rcpt-part-${crypto.randomUUID()}`;
    const partPayload = {
      poId,
      siteId,
      idempotencyKey: firstIdemKey,
      invoiceNo: "INV-1001",
      lines: [
        {
          poLineId,
          locationId,
          qtyBase: "3.000",
          enteredUnit: "BOX",
        },
      ],
    };

    const partRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
      body: JSON.stringify(partPayload),
    });
    assert.equal(partRes.status, 201);
    const partBody = await partRes.json();
    assert.equal(partBody.idempotentReplay, false);
    assert.equal(partBody.purchaseOrder.status, "PARTLY_RECEIVED");
    assert.equal(partBody.purchaseOrder.lines[0].received_qty_base, "3.000");
    assert.equal(partBody.purchaseOrder.lines[0].open_qty_base, "2.000");

    // 3. Re-read PO via GET to verify 2 units remain open
    const getPoRes = await fetch(`${baseUrl}/purchase-orders/${poId}`, {
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
    });
    assert.equal(getPoRes.status, 200);
    const getPoBody = await getPoRes.json();
    assert.equal(getPoBody.purchaseOrder.lines[0].received_qty_base, "3.000");
    assert.equal(getPoBody.purchaseOrder.lines[0].open_qty_base, "2.000");
    assert.equal(getPoBody.purchaseOrder.receipts.length, 1);

    // 4. Idempotent replay returns 200 without duplicating receipt or stock
    const replayRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
      body: JSON.stringify(partPayload),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotentReplay, true);
    assert.equal(replayBody.receipt.id, partBody.receipt.id);

    // 5. Over-receipt attempt: receiving 3 more (total 6 > 5) must fail with 409
    const overRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `rcpt-over-${crypto.randomUUID()}`,
        lines: [
          {
            poLineId,
            locationId,
            qtyBase: "3.000",
          },
        ],
      }),
    });
    assert.equal(overRes.status, 409);
    const overBody = await overRes.json();
    assert.equal(overBody.error.code, "OVER_RECEIPT");

    // Verify stock and PO remained unchanged after rejected over-receipt
    const stockMidRes = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
    });
    const stockMidBody = await stockMidRes.json();
    assert.equal(stockMidBody.balances.length, 1);
    assert.equal(stockMidBody.balances[0].qty_base, "3.000");

    // 6. Receive remaining 2 units -> PO closes
    const finalRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `rcpt-final-${crypto.randomUUID()}`,
        invoiceNo: "INV-1002",
        lines: [
          {
            poLineId,
            locationId,
            qtyBase: "2.000",
            enteredUnit: "BOX",
          },
        ],
      }),
    });
    assert.equal(finalRes.status, 201);
    const finalBody = await finalRes.json();
    assert.equal(finalBody.purchaseOrder.status, "CLOSED");
    assert.equal(finalBody.purchaseOrder.lines[0].received_qty_base, "5.000");
    assert.equal(finalBody.purchaseOrder.lines[0].open_qty_base, "0.000");

    // 7. Further receipt on closed PO is refused
    const closedRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `rcpt-closed-${crypto.randomUUID()}`,
        lines: [{ poLineId, locationId, qtyBase: "1.000" }],
      }),
    });
    assert.equal(closedRes.status, 409);
    const closedBody = await closedRes.json();
    assert.equal(closedBody.error.code, "PO_NOT_RECEIVABLE");

    // 8. Final stock balance = 5.000 and ledger reconciliation has zero drift
    const stockEndRes = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyId, yardActor, "YARD_SUPERVISOR"),
    });
    const stockEndBody = await stockEndRes.json();
    assert.equal(stockEndBody.balances[0].qty_base, "5.000");

    const reconRes = await fetch(`${baseUrl}/ledger/reconcile`, {
      headers: makeHeaders(companyId, yardActor, "ADMINISTRATOR"),
    });
    const reconBody = await reconRes.json();
    assert.equal(reconBody.driftedCount, 0);
  });

  test("prevents over-receipt under 10 concurrent receipt requests (T11)", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    const createRes = await fetch(`${baseUrl}/purchase-orders`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId, "ADMINISTRATOR"),
      body: JSON.stringify({
        poNo: `PO-CONC-${crypto.randomUUID().slice(0, 8)}`,
        supplierId: crypto.randomUUID(),
        siteId,
        lines: [{ itemId, orderedQtyBase: "5.000" }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const poId = created.purchaseOrder.id as string;
    const poLineId = created.purchaseOrder.lines[0].id as string;

    // Fire 10 parallel receipts of 1.000 each against a PO of 5.000
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetch(`${baseUrl}/receipts`, {
          method: "POST",
          headers: makeHeaders(companyId, actorId, "YARD_SUPERVISOR"),
          body: JSON.stringify({
            poId,
            siteId,
            idempotencyKey: `conc-rcpt-${i}-${crypto.randomUUID()}`,
            lines: [{ poLineId, locationId, qtyBase: "1.000" }],
          }),
        })
      )
    );

    const statuses = responses.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 5);
    assert.equal(statuses.filter((s) => s === 409).length, 5);

    const poRes = await fetch(`${baseUrl}/purchase-orders/${poId}`, {
      headers: makeHeaders(companyId, actorId, "ADMINISTRATOR"),
    });
    const poBody = await poRes.json();
    assert.equal(poBody.purchaseOrder.status, "CLOSED");
    assert.equal(poBody.purchaseOrder.lines[0].received_qty_base, "5.000");
    assert.equal(poBody.purchaseOrder.lines[0].open_qty_base, "0.000");

    const reconRes = await fetch(`${baseUrl}/ledger/reconcile`, {
      headers: makeHeaders(companyId, actorId, "ADMINISTRATOR"),
    });
    const reconBody = await reconRes.json();
    assert.equal(reconBody.driftedCount, 0);
  });

  test("records weighbridge net weight, steel pieces, and flags >0.5% variance against invoice weight (R17, R28, R29)", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const steelItemId = crypto.randomUUID();

    const createRes = await fetch(`${baseUrl}/purchase-orders`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId, "PURCHASE"),
      body: JSON.stringify({
        poNo: `PO-STEEL-${crypto.randomUUID().slice(0, 8)}`,
        supplierId: crypto.randomUUID(),
        siteId,
        lines: [{ itemId: steelItemId, orderedQtyBase: "2500.000", unit: "KG" }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const poId = created.purchaseOrder.id as string;
    const poLineId = created.purchaseOrder.lines[0].id as string;

    // Invalid weighbridge entry: gross <= tare must be rejected with 400
    const badWeightRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `bad-wb-${crypto.randomUUID()}`,
        lines: [
          {
            poLineId,
            locationId,
            weighbridgeSlipNo: "WB-001",
            grossKg: "1500.000",
            tareKg: "1500.000",
          },
        ],
      }),
    });
    assert.equal(badWeightRes.status, 400);

    // Valid weighed receipt: gross 3500 - tare 1500 = net 2000 kg vs invoice 1980 kg (~1.01% > 0.5%)
    const okWeightRes = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `ok-wb-${crypto.randomUUID()}`,
        invoiceNo: "STEEL-INV-77",
        lines: [
          {
            poLineId,
            locationId,
            pieces: "188.000",
            weighbridgeSlipNo: "WB-002",
            grossKg: "3500.000",
            tareKg: "1500.000",
            invoiceWeightKg: "1980.000",
            enteredUnit: "KG",
          },
        ],
      }),
    });
    assert.equal(okWeightRes.status, 201);
    const okWeightBody = await okWeightRes.json();
    assert.equal(okWeightBody.receipt.lines[0].net_kg, "2000.000");
    assert.equal(okWeightBody.receipt.lines[0].qty_base, "2000.000");
    assert.equal(okWeightBody.receipt.lines[0].weight_flag, true);
    assert.equal(okWeightBody.purchaseOrder.lines[0].open_qty_base, "500.000");

    // Stock balance records qty_base, pieces, and weight_kg
    const stockRes = await fetch(`${baseUrl}/stock?itemId=${steelItemId}`, {
      headers: makeHeaders(companyId, actorId, "ADMINISTRATOR"),
    });
    const stockBody = await stockRes.json();
    assert.equal(stockBody.balances[0].qty_base, "2000.000");
    assert.equal(stockBody.balances[0].pieces, "188.000");
    assert.equal(stockBody.balances[0].weight_kg, "2000.000");

    // Flagged receipt is queryable for Purchase review
    const flaggedRes = await fetch(`${baseUrl}/receipts?weightFlag=true`, {
      headers: makeHeaders(companyId, actorId, "PURCHASE"),
    });
    assert.equal(flaggedRes.status, 200);
    const flaggedBody = await flaggedRes.json();
    assert.equal(flaggedBody.receipts.length, 1);
    assert.equal(flaggedBody.receipts[0].id, okWeightBody.receipt.id);
  });

  test("enforces role permissions, site matching, and cross-company isolation (T7)", async () => {
    const companyA = newCompany();
    const companyB = newCompany();
    const actorA = crypto.randomUUID();
    const actorB = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const otherSiteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    // SHOWROOM_STAFF cannot create a PO
    const forbiddenPo = await fetch(`${baseUrl}/purchase-orders`, {
      method: "POST",
      headers: makeHeaders(companyA, actorA, "SHOWROOM_STAFF"),
      body: JSON.stringify({
        poNo: `PO-DENY-${crypto.randomUUID().slice(0, 8)}`,
        supplierId: crypto.randomUUID(),
        siteId,
        lines: [{ itemId, orderedQtyBase: "5.000" }],
      }),
    });
    assert.equal(forbiddenPo.status, 403);

    // Create valid PO under Company A
    const createRes = await fetch(`${baseUrl}/purchase-orders`, {
      method: "POST",
      headers: makeHeaders(companyA, actorA, "PURCHASE"),
      body: JSON.stringify({
        poNo: `PO-ISO-${crypto.randomUUID().slice(0, 8)}`,
        supplierId: crypto.randomUUID(),
        siteId,
        lines: [{ itemId, orderedQtyBase: "5.000" }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const poId = created.purchaseOrder.id as string;
    const poLineId = created.purchaseOrder.lines[0].id as string;

    // SHOWROOM_STAFF cannot receive against a PO
    const forbiddenReceipt = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyA, actorA, "SHOWROOM_STAFF"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `forb-rcpt-${crypto.randomUUID()}`,
        lines: [{ poLineId, locationId, qtyBase: "1.000" }],
      }),
    });
    assert.equal(forbiddenReceipt.status, 403);

    // Mismatched siteId is rejected with 400
    const siteMismatch = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyA, actorA, "YARD_SUPERVISOR"),
      body: JSON.stringify({
        poId,
        siteId: otherSiteId,
        idempotencyKey: `site-mismatch-${crypto.randomUUID()}`,
        lines: [{ poLineId, locationId, qtyBase: "1.000" }],
      }),
    });
    assert.equal(siteMismatch.status, 400);
    const siteMismatchBody = await siteMismatch.json();
    assert.equal(siteMismatchBody.error.code, "SITE_MISMATCH");

    // Company B cannot view or receive against Company A's PO (returns 404)
    const crossGet = await fetch(`${baseUrl}/purchase-orders/${poId}`, {
      headers: makeHeaders(companyB, actorB, "ADMINISTRATOR"),
    });
    assert.equal(crossGet.status, 404);

    const crossReceipt = await fetch(`${baseUrl}/receipts`, {
      method: "POST",
      headers: makeHeaders(companyB, actorB, "ADMINISTRATOR"),
      body: JSON.stringify({
        poId,
        siteId,
        idempotencyKey: `cross-rcpt-${crypto.randomUUID()}`,
        lines: [{ poLineId, locationId, qtyBase: "1.000" }],
      }),
    });
    assert.equal(crossReceipt.status, 404);
  });
});