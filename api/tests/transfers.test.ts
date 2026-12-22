import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app";
import { pool } from "../src/db";
import { runMigrations } from "../src/migrate";

let server: Server;
let baseUrl = "";
const createdCompanies: string[] = [];

function makeHeaders(companyId: string, actorId = crypto.randomUUID()) {
  return {
    "x-company-id": companyId,
    "x-actor-id": actorId,
    "x-role": "ADMINISTRATOR",
    "content-type": "application/json",
  };
}

async function getTransitQty(companyId: string, itemId: string) {
  const result = await pool.query(
    `SELECT COALESCE(SUM(b.qty_base), 0)::numeric(14, 3)::text AS qty_base
     FROM stock_balances b
     JOIN sites s ON s.company_id = b.company_id AND s.id = b.site_id
     JOIN locations l
       ON l.company_id = b.company_id AND l.site_id = b.site_id AND l.id = b.location_id
     WHERE b.company_id = $1 AND b.item_id = $2
       AND s.name = '__SYSTEM_TRANSIT__'
       AND l.name = '__SYSTEM_TRANSIT__'`,
    [companyId, itemId]
  );
  return result.rows[0].qty_base as string;
}

before(async () => {
  await runMigrations();
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      if (address && typeof address === "object") {
        baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
      }
      resolve();
    });
  });
});

after(async () => {
  for (const companyId of createdCompanies) {
    await pool.query("DELETE FROM transfer_lines WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM transfers WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM stock_balances WHERE company_id = $1", [companyId]);
    await pool.query("ALTER TABLE stock_movements DISABLE TRIGGER trg_stock_movements_immutable");
    try {
      await pool.query("DELETE FROM stock_movements WHERE company_id = $1", [companyId]);
    } finally {
      await pool.query("ALTER TABLE stock_movements ENABLE TRIGGER trg_stock_movements_immutable");
    }
    await pool.query("DELETE FROM item_variants WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM locations WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM sites WHERE company_id = $1", [companyId]);
    await pool.query("DELETE FROM companies WHERE id = $1", [companyId]);
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await pool.end();
});

describe("Transfer API", () => {
  test("dispatches to transit, receives into destination, and rejects receiving a draft", async () => {
    const companyId = crypto.randomUUID();
    createdCompanies.push(companyId);
    const actorId = crypto.randomUUID();
    const fromSiteId = crypto.randomUUID();
    const toSiteId = crypto.randomUUID();
    const sourceLocationId = crypto.randomUUID();
    const destinationLocationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const transferNo = `TR-${crypto.randomUUID()}`;
    const headers = makeHeaders(companyId, actorId);

    await pool.query("INSERT INTO companies (id, name) VALUES ($1, $2)", [companyId, "Transfer test"]);
    await pool.query(
      `INSERT INTO sites (id, company_id, name) VALUES
         ($1, $3, 'Transfer source'),
         ($2, $3, 'Transfer destination')`,
      [fromSiteId, toSiteId, companyId]
    );
    await pool.query(
      `INSERT INTO locations (id, company_id, site_id, name) VALUES
         ($1, $3, $4, 'Source stock'),
         ($2, $3, $5, 'Destination stock')`,
      [sourceLocationId, destinationLocationId, companyId, fromSiteId, toSiteId]
    );
    await pool.query(
      "INSERT INTO item_variants (id, company_id, code, name) VALUES ($1, $2, $3, $4)",
      [itemId, companyId, `ITEM-${crypto.randomUUID()}`, "Transfer item"]
    );

    const openingResponse = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        idempotencyKey: `transfer-opening-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId: fromSiteId,
            locationId: sourceLocationId,
            grade: "GOOD",
            qtyBase: "10.000",
            movementType: "OPENING",
          },
        ],
      }),
    });
    assert.equal(openingResponse.status, 201);

    const createResponse = await fetch(`${baseUrl}/transfers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        transferNo,
        fromSiteId,
        toSiteId,
        lines: [
          {
            itemId,
            sourceLocationId,
            destinationLocationId,
            qtyBase: "4.500",
            grade: "GOOD",
          },
        ],
      }),
    });
    assert.equal(createResponse.status, 201);
    const created = await createResponse.json();
    const transferId = created.transfer.id as string;
    assert.equal(created.transfer.status, "DRAFT");
    assert.equal(created.transfer.lines[0].in_transit_qty_base, "0.000");

    const earlyReceiveResponse = await fetch(`${baseUrl}/transfers/${transferId}/receive`, {
      method: "POST",
      headers,
    });
    assert.equal(earlyReceiveResponse.status, 409);
    const earlyReceive = await earlyReceiveResponse.json();
    assert.equal(earlyReceive.error.code, "TRANSFER_NOT_DISPATCHED");

    const dispatchResponse = await fetch(`${baseUrl}/transfers/${transferId}/dispatch`, {
      method: "POST",
      headers,
    });
    assert.equal(dispatchResponse.status, 200);
    const dispatched = await dispatchResponse.json();
    assert.equal(dispatched.transfer.status, "DISPATCHED");
    assert.equal(dispatched.transfer.lines[0].in_transit_qty_base, "4.500");
    assert.equal(await getTransitQty(companyId, itemId), "4.500");

    const repeatDispatchResponse = await fetch(`${baseUrl}/transfers/${transferId}/dispatch`, {
      method: "POST",
      headers,
    });
    assert.equal(repeatDispatchResponse.status, 409);

    const receiveResponse = await fetch(`${baseUrl}/transfers/${transferId}/receive`, {
      method: "POST",
      headers,
    });
    assert.equal(receiveResponse.status, 200);
    const received = await receiveResponse.json();
    assert.equal(received.transfer.status, "RECEIVED");
    assert.equal(received.transfer.lines[0].received_qty_base, "4.500");
    assert.equal(received.transfer.lines[0].in_transit_qty_base, "0.000");
    assert.equal(await getTransitQty(companyId, itemId), "0.000");

    const repeatReceiveResponse = await fetch(`${baseUrl}/transfers/${transferId}/receive`, {
      method: "POST",
      headers,
    });
    assert.equal(repeatReceiveResponse.status, 409);
  });
});
