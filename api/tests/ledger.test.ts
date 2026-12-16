import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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

describe("Stock Movement Ledger API", () => {
  test("posts movement, replays idempotently, reverses once, and blocks direct DB mutation (T8)", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const idemKey = `open-${crypto.randomUUID()}`;

    const payload = {
      idempotencyKey: idemKey,
      entries: [
        {
          itemId,
          siteId,
          locationId,
          grade: "GOOD",
          qtyBase: "100.000",
          pieces: "10.000",
          weightKg: "100.000",
          enteredQty: "100.000",
          enteredUnit: "KG",
          factorUsed: "1",
          movementType: "OPENING",
        },
      ],
    };

    const res1 = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify(payload),
    });
    assert.equal(res1.status, 201);
    const body1 = await res1.json();
    assert.equal(body1.idempotentReplay, false);
    assert.equal(body1.movements.length, 1);

    // Idempotent replay
    const res2 = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify(payload),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.idempotentReplay, true);
    assert.equal(body2.movements[0].id, body1.movements[0].id);

    // Immutability trigger check (T8)
    const movId = body1.movements[0].id as string;
    await assert.rejects(
      pool.query("UPDATE stock_movements SET note = 'tampered' WHERE id = $1", [movId]),
      /append-only/
    );
    await assert.rejects(
      pool.query("DELETE FROM stock_movements WHERE id = $1", [movId]),
      /append-only/
    );

    // Reversal
    const revRes = await fetch(`${baseUrl}/movements/${movId}/reverse`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify({
        idempotencyKey: `rev-${crypto.randomUUID()}`,
        reasonCode: "other",
        note: "Reversing test opening",
      }),
    });
    assert.equal(revRes.status, 201);

    // Second reversal of same movement must fail with 409
    const dupRevRes = await fetch(`${baseUrl}/movements/${movId}/reverse`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify({
        idempotencyKey: `rev2-${crypto.randomUUID()}`,
        reasonCode: "other",
        note: "Duplicate reversal",
      }),
    });
    assert.equal(dupRevRes.status, 409);

    // Balance is back to 0.000 and reconciled
    const stockRes = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyId, actorId),
    });
    const stockBody = await stockRes.json();
    assert.equal(stockBody.balances[0].qty_base, "0.000");

    const reconRes = await fetch(`${baseUrl}/ledger/reconcile`, {
      headers: makeHeaders(companyId, actorId),
    });
    const reconBody = await reconRes.json();
    assert.equal(reconBody.driftedCount, 0);
  });

  test("handles 20 concurrent issues without negative stock or lost updates (T3)", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();

    // Seed 10.000 units
    const seedRes = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify({
        idempotencyKey: `seed-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId,
            locationId,
            grade: "GOOD",
            qtyBase: "10.000",
            movementType: "OPENING",
          },
        ],
      }),
    });
    assert.equal(seedRes.status, 201);

    // Fire 20 parallel issues of 1.000 each
    const requests = Array.from({ length: 20 }, (_, i) =>
      fetch(`${baseUrl}/movements`, {
        method: "POST",
        headers: makeHeaders(companyId, actorId),
        body: JSON.stringify({
          idempotencyKey: `issue-${i}-${crypto.randomUUID()}`,
          entries: [
            {
              itemId,
              siteId,
              locationId,
              grade: "GOOD",
              qtyBase: "-1.000",
              movementType: "ISSUE",
              refNo: `SLIP-${i}`,
            },
          ],
        }),
      })
    );

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status);
    const okCount = statuses.filter((s) => s === 201).length;
    const conflictCount = statuses.filter((s) => s === 409).length;

    assert.equal(okCount, 10);
    assert.equal(conflictCount, 10);

    const stockRes = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyId, actorId),
    });
    const stockBody = await stockRes.json();
    assert.equal(stockBody.balances[0].qty_base, "0.000");

    const reconRes = await fetch(`${baseUrl}/ledger/reconcile`, {
      headers: makeHeaders(companyId, actorId),
    });
    const reconBody = await reconRes.json();
    assert.equal(reconBody.driftedCount, 0);
  });

  test("enforces company isolation (T7) and hides SECONDS/SCRAP from showroom roles (T13)", async () => {
    const companyA = newCompany();
    const companyB = newCompany();
    const actorA = crypto.randomUUID();
    const actorB = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();

    const postRes = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyA, actorA),
      body: JSON.stringify({
        idempotencyKey: `grades-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId,
            locationId,
            grade: "GOOD",
            qtyBase: "25.000",
            movementType: "RECEIPT",
          },
          {
            itemId,
            siteId,
            locationId,
            grade: "SECONDS",
            qtyBase: "5.000",
            movementType: "RECEIPT",
          },
          {
            itemId,
            siteId,
            locationId,
            grade: "SCRAP",
            qtyBase: "2.000",
            movementType: "RECEIPT",
          },
        ],
      }),
    });
    assert.equal(postRes.status, 201);
    const postBody = await postRes.json();
    const movId = postBody.movements[0].id as string;

    // Showroom role sees only GOOD grade (T13)
    const showroomStock = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyA, actorA, "SHOWROOM_STAFF"),
    });
    const showroomBody = await showroomStock.json();
    assert.equal(showroomBody.balances.length, 1);
    assert.equal(showroomBody.balances[0].grade, "GOOD");
    assert.equal(showroomBody.balances[0].qty_base, "25.000");

    // Admin sees all 3 grades
    const adminStock = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyA, actorA, "ADMINISTRATOR"),
    });
    const adminBody = await adminStock.json();
    assert.equal(adminBody.balances.length, 3);

    // Company B cannot see Company A stock or reverse Company A movement (T7)
    const crossStock = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: makeHeaders(companyB, actorB),
    });
    const crossStockBody = await crossStock.json();
    assert.equal(crossStockBody.balances.length, 0);

    const crossRev = await fetch(`${baseUrl}/movements/${movId}/reverse`, {
      method: "POST",
      headers: makeHeaders(companyB, actorB),
      body: JSON.stringify({
        idempotencyKey: `cross-rev-${crypto.randomUUID()}`,
        reasonCode: "other",
        note: "Cross-tenant test",
      }),
    });
    assert.equal(crossRev.status, 404);
  });

  test("rejects missing required notes and reason codes with 400", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const baseEntry = {
      itemId: crypto.randomUUID(),
      siteId: crypto.randomUUID(),
      locationId: crypto.randomUUID(),
      grade: "GOOD",
      qtyBase: "5.000",
    };

    const missingNoteRes = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify({
        idempotencyKey: `val-note-${crypto.randomUUID()}`,
        entries: [{ ...baseEntry, movementType: "RECEIPT", reasonCode: "other" }],
      }),
    });
    assert.equal(missingNoteRes.status, 400);

    const missingReasonRes = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId),
      body: JSON.stringify({
        idempotencyKey: `val-reason-${crypto.randomUUID()}`,
        entries: [{ ...baseEntry, movementType: "COUNT_ADJUSTMENT" }],
      }),
    });
    assert.equal(missingReasonRes.status, 400);
  });

  test("defaults missing x-role to SHOWROOM_STAFF and rejects invalid query UUIDs with 400", async () => {
    const companyId = newCompany();
    const actorId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();

    // Seed GOOD and SCRAP stock
    const seedRes = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: makeHeaders(companyId, actorId, "ADMINISTRATOR"),
      body: JSON.stringify({
        idempotencyKey: `default-role-${crypto.randomUUID()}`,
        entries: [
          { itemId, siteId, locationId, grade: "GOOD", qtyBase: "10.000", movementType: "RECEIPT" },
          { itemId, siteId, locationId, grade: "SCRAP", qtyBase: "4.000", movementType: "RECEIPT" },
        ],
      }),
    });
    assert.equal(seedRes.status, 201);

    // Omit x-role header -> must default to lowest privilege (SHOWROOM_STAFF, GOOD only)
    const noRoleStock = await fetch(`${baseUrl}/stock?itemId=${itemId}`, {
      headers: {
        "x-company-id": companyId,
        "x-actor-id": actorId,
      },
    });
    assert.equal(noRoleStock.status, 200);
    const noRoleBody = await noRoleStock.json();
    assert.equal(noRoleBody.balances.length, 1);
    assert.equal(noRoleBody.balances[0].grade, "GOOD");

    // Invalid UUID query params -> must return 400 instead of 500
    const badMovements = await fetch(`${baseUrl}/movements?itemId=abc`, {
      headers: makeHeaders(companyId, actorId),
    });
    assert.equal(badMovements.status, 400);

    const badStock = await fetch(`${baseUrl}/stock?siteId=not-a-uuid`, {
      headers: makeHeaders(companyId, actorId),
    });
    assert.equal(badStock.status, 400);
  });
});