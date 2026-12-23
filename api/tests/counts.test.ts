import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app";
import { pool } from "../src/db";
import { postMovements, type StockGrade } from "../src/ledger.service";
import { runMigrations } from "../src/migrate";

let server: Server | undefined;
let baseUrl = "";
const createdCompanies: string[] = [];

function headersFor(
  companyId: string,
  role: string,
  actorId = crypto.randomUUID(),
  extra: Record<string, string> = {}
) {
  return {
    "x-company-id": companyId,
    "x-actor-id": actorId,
    "x-role": role,
    "content-type": "application/json",
    ...extra,
  };
}

async function apiJson(
  path: string,
  options: { method?: string; headers: Record<string, string>; body?: unknown }
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: options.headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

async function seedStock(params: {
  companyId: string;
  siteId: string;
  locationId: string;
  itemId: string;
  qtyBase: string;
  grade?: StockGrade;
}) {
  await postMovements({
    companyId: params.companyId,
    actorId: crypto.randomUUID(),
    idempotencyKey: `seed-count-${crypto.randomUUID()}`,
    entries: [
      {
        itemId: params.itemId,
        siteId: params.siteId,
        locationId: params.locationId,
        grade: params.grade ?? "GOOD",
        qtyBase: params.qtyBase,
        movementType: "OPENING",
      },
    ],
  });
}

async function getBalance(
  companyId: string,
  siteId: string,
  locationId: string,
  itemId: string,
  grade: StockGrade = "GOOD"
) {
  const res = await pool.query(
    `SELECT qty_base::numeric(14, 3)::text AS qty_base
     FROM stock_balances
     WHERE company_id = $1
       AND site_id = $2
       AND location_id = $3
       AND item_id = $4
       AND grade = $5`,
    [companyId, siteId, locationId, itemId, grade]
  );
  return res.rowCount ? (res.rows[0].qty_base as string) : "0.000";
}

async function getAdjustmentMovements(companyId: string, countId: string) {
  const res = await pool.query(
    `SELECT id, item_id, grade, qty_base::numeric(14, 3)::text AS qty_base, reason_code, note
     FROM stock_movements
     WHERE company_id = $1
       AND ref_type = 'COUNT'
       AND ref_id = $2
       AND movement_type = 'COUNT_ADJUSTMENT'
     ORDER BY occurred_at ASC, id ASC`,
    [companyId, countId]
  );
  return res.rows;
}

before(async () => {
  await runMigrations();
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server?.address();
      if (address && typeof address === "object") {
        baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
      }
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  if (createdCompanies.length > 0) {
    await pool.query(`DELETE FROM count_lines WHERE company_id = ANY($1::uuid[])`, [
      createdCompanies,
    ]);
    await pool.query(`DELETE FROM counts WHERE company_id = ANY($1::uuid[])`, [
      createdCompanies,
    ]);
  }
  await pool.end();
});

describe("Blind Counts & Approvals API", () => {
  test("hides expected qty from counter, holds differences in PENDING_APPROVAL, and posts COUNT_ADJUSTMENT only after approval (R24, R25)", async () => {
    const companyId = crypto.randomUUID();
    createdCompanies.push(companyId);
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemShort = crypto.randomUUID();
    const itemExact = crypto.randomUUID();
    const counterId = crypto.randomUUID();
    const managerId = crypto.randomUUID();

    await seedStock({ companyId, siteId, locationId, itemId: itemShort, qtyBase: "1000.000" });
    await seedStock({ companyId, siteId, locationId, itemId: itemExact, qtyBase: "200.000" });

    // 1. Open blind count in COUNTING state
    const opened = await apiJson("/counts", {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_STAFF", counterId),
      body: {
        siteId,
        scopeType: "RACK",
        scopeRef: "RACK-A1",
        lines: [
          { itemId: itemShort, locationId },
          { itemId: itemExact, locationId },
        ],
      },
    });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.count.status, "COUNTING");
    for (const line of opened.body.count.lines) {
      assert.equal("expected_qty_base" in line, false);
      assert.equal("difference_qty" in line, false);
    }

    const countId = opened.body.count.id as string;
    const shortLineId = opened.body.count.lines.find((l: any) => l.item_id === itemShort).id;
    const exactLineId = opened.body.count.lines.find((l: any) => l.item_id === itemExact).id;

    // Even an approver cannot see expected qty while COUNTING
    const adminOpenView = await apiJson(`/counts/${countId}`, {
      headers: headersFor(companyId, "ADMINISTRATOR"),
    });
    assert.equal(adminOpenView.status, 200);
    assert.equal("expected_qty_base" in adminOpenView.body.count.lines[0], false);

    // 2. Counter submits physical quantities (-0.4% shortage on itemShort, exact match on itemExact)
    const submitted = await apiJson(`/counts/${countId}/submit`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_STAFF", counterId),
      body: {
        lines: [
          { lineId: shortLineId, countedQtyBase: "996" },
          { lineId: exactLineId, countedQtyBase: "200" },
        ],
      },
    });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.count.status, "PENDING_APPROVAL");

    const submittedShort = submitted.body.count.lines.find((l: any) => l.id === shortLineId);
    const submittedExact = submitted.body.count.lines.find((l: any) => l.id === exactLineId);
    assert.equal(submittedShort.status, "WITHIN_LIMIT");
    assert.equal(submittedExact.status, "NO_DIFFERENCE");
    // Blind rule: counter still never sees expected_qty_base or difference_qty
    assert.equal("expected_qty_base" in submittedShort, false);
    assert.equal("difference_qty" in submittedShort, false);

    // Stock must remain untouched while pending approval
    assert.equal(await getBalance(companyId, siteId, locationId, itemShort), "1000.000");
    assert.equal((await getAdjustmentMovements(companyId, countId)).length, 0);

    // 3. Independent Showroom Manager sees expected/variance and current balance for review
    const managerView = await apiJson(`/counts/${countId}`, {
      headers: headersFor(companyId, "SHOWROOM_MANAGER", managerId),
    });
    assert.equal(managerView.status, 200);
    const mgrShort = managerView.body.count.lines.find((l: any) => l.id === shortLineId);
    assert.equal(mgrShort.expected_qty_base, "1000.000");
    assert.equal(mgrShort.difference_qty, "-4.000");
    assert.equal(mgrShort.difference_pct, "-0.4000");
    assert.equal(mgrShort.current_balance_qty_base, "1000.000");

    // 4. Reason code validation on approval (Rule 9)
    const missingReason = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_MANAGER", managerId),
      body: { lineId: shortLineId },
    });
    assert.equal(missingReason.status, 400);

    const otherWithoutNote = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_MANAGER", managerId),
      body: { lineId: shortLineId, reasonCode: "other" },
    });
    assert.equal(otherWithoutNote.status, 400);

    // 5. Approve within-limit variance -> posts COUNT_ADJUSTMENT atomically
    const approveKey = `approve-${crypto.randomUUID()}`;
    const approved = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_MANAGER", managerId, {
        "idempotency-key": approveKey,
      }),
      body: {
        lineId: shortLineId,
        reasonCode: "miscount",
        decisionNote: "Verified shelf count",
      },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.idempotentReplay, false);
    assert.equal(approved.body.count.status, "COMPLETED");
    const adjustedLine = approved.body.count.lines.find((l: any) => l.id === shortLineId);
    assert.equal(adjustedLine.status, "ADJUSTED");
    assert.ok(adjustedLine.adjustment_movement_id);

    assert.equal(await getBalance(companyId, siteId, locationId, itemShort), "996.000");
    const adjMovements = await getAdjustmentMovements(companyId, countId);
    assert.equal(adjMovements.length, 1);
    assert.equal(adjMovements[0].qty_base, "-4.000");
    assert.equal(adjMovements[0].reason_code, "miscount");

    // 6. Idempotent replay does not double-adjust stock
    const replay = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_MANAGER", managerId, {
        "idempotency-key": approveKey,
      }),
      body: { lineId: shortLineId, reasonCode: "miscount" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotentReplay, true);
    assert.equal(await getBalance(companyId, siteId, locationId, itemShort), "996.000");
    assert.equal((await getAdjustmentMovements(companyId, countId)).length, 1);
  });

  test("enforces >0.5% admin-only limit (T12), zero-expected rule (Q19), no self-approval (D9), and clean rejection", async () => {
    const companyId = crypto.randomUUID();
    createdCompanies.push(companyId);
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemLargeDiff = crypto.randomUUID();
    const itemZeroExpected = crypto.randomUUID();

    const counterSupId = crypto.randomUUID();
    const otherSupId = crypto.randomUUID();
    const showroomMgrId = crypto.randomUUID();
    const adminId = crypto.randomUUID();

    await seedStock({
      companyId,
      siteId,
      locationId,
      itemId: itemLargeDiff,
      qtyBase: "100.000",
    });

    // 1-step open + submit by Yard Supervisor
    const created = await apiJson("/counts", {
      method: "POST",
      headers: headersFor(companyId, "YARD_SUPERVISOR", counterSupId),
      body: {
        siteId,
        scopeType: "ITEM_GROUP",
        scopeRef: "CEMENT",
        lines: [
          { itemId: itemLargeDiff, locationId, countedQtyBase: "99" }, // -1% -> ABOVE_LIMIT
          { itemId: itemZeroExpected, locationId, countedQtyBase: "5" }, // expected 0 -> ABOVE_LIMIT
        ],
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.count.status, "PENDING_APPROVAL");

    const countId = created.body.count.id as string;
    const largeLine = created.body.count.lines.find((l: any) => l.item_id === itemLargeDiff);
    const zeroLine = created.body.count.lines.find((l: any) => l.item_id === itemZeroExpected);
    assert.equal(largeLine.status, "ABOVE_LIMIT");
    assert.equal(zeroLine.status, "ABOVE_LIMIT");
    // Counter cannot see expected qty on their own pending submission
    assert.equal("expected_qty_base" in largeLine, false);

    // Self-approval blocked (D9)
    const selfApprove = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "YARD_SUPERVISOR", counterSupId),
      body: { lineId: largeLine.id, reasonCode: "breakage" },
    });
    assert.equal(selfApprove.status, 403);
    assert.equal(selfApprove.body.error.code, "SELF_APPROVAL_NOT_ALLOWED");

    // Showroom manager blocked on >0.5% difference (T12 / Acc 9)
    const mgrBlocked = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "SHOWROOM_MANAGER", showroomMgrId),
      body: { lineId: largeLine.id, reasonCode: "breakage" },
    });
    assert.equal(mgrBlocked.status, 403);
    assert.equal(mgrBlocked.body.error.code, "APPROVAL_LIMIT_EXCEEDED");

    // Another yard supervisor also blocked on >0.5% and expected=0
    const supBlocked = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "YARD_SUPERVISOR", otherSupId),
      body: { lineId: zeroLine.id, reasonCode: "found" },
    });
    assert.equal(supBlocked.status, 403);
    assert.equal(supBlocked.body.error.code, "APPROVAL_LIMIT_EXCEEDED");

    // Admin rejects largeLine -> stock stays 100.000, count still PENDING_APPROVAL for zeroLine
    const rejected = await apiJson(`/counts/${countId}/reject`, {
      method: "POST",
      headers: headersFor(companyId, "ADMINISTRATOR", adminId),
      body: { lineId: largeLine.id, decisionNote: "Recount required" },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.count.status, "PENDING_APPROVAL");
    assert.equal(
      rejected.body.count.lines.find((l: any) => l.id === largeLine.id).status,
      "REJECTED"
    );
    assert.equal(await getBalance(companyId, siteId, locationId, itemLargeDiff), "100.000");

    // Admin approves zero-expected line -> stock increases to 5.000 and count completes
    const approvedZero = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "ADMINISTRATOR", adminId),
      body: { lineId: zeroLine.id, reasonCode: "found" },
    });
    assert.equal(approvedZero.status, 200);
    assert.equal(approvedZero.body.count.status, "COMPLETED");
    assert.equal(await getBalance(companyId, siteId, locationId, itemZeroExpected), "5.000");

    // Approving again after completion is rejected with 409
    const doubleApprove = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyId, "ADMINISTRATOR", adminId),
      body: { reasonCode: "found" },
    });
    assert.equal(doubleApprove.status, 409);
  });

  test("enforces company isolation (T7) and hides SECONDS/SCRAP from showroom roles (T13)", async () => {
    const companyA = crypto.randomUUID();
    const companyB = crypto.randomUUID();
    createdCompanies.push(companyA, companyB);

    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const yardSupId = crypto.randomUUID();
    const adminAId = crypto.randomUUID();

    await seedStock({
      companyId: companyA,
      siteId,
      locationId,
      itemId,
      qtyBase: "50.000",
      grade: "SECONDS",
    });

    // Showroom cannot create a SECONDS count
    const showroomCreate = await apiJson("/counts", {
      method: "POST",
      headers: headersFor(companyA, "SHOWROOM_MANAGER"),
      body: {
        siteId,
        scopeType: "RACK",
        scopeRef: "SEC-BAY-1",
        lines: [{ itemId, locationId, grade: "SECONDS", countedQtyBase: "49.9" }],
      },
    });
    assert.equal(showroomCreate.status, 403);

    // Yard supervisor submits a SECONDS count (-0.2% -> WITHIN_LIMIT)
    const yardCreate = await apiJson("/counts", {
      method: "POST",
      headers: headersFor(companyA, "YARD_SUPERVISOR", yardSupId),
      body: {
        siteId,
        scopeType: "RACK",
        scopeRef: "SEC-BAY-1",
        lines: [{ itemId, locationId, grade: "SECONDS", countedQtyBase: "49.9" }],
      },
    });
    assert.equal(yardCreate.status, 201);
    const countId = yardCreate.body.count.id as string;
    const secLineId = yardCreate.body.count.lines[0].id as string;

    // Showroom role cannot see SECONDS lines or approve them (T13)
    const showroomView = await apiJson(`/counts/${countId}`, {
      headers: headersFor(companyA, "SHOWROOM_MANAGER"),
    });
    assert.equal(showroomView.status, 200);
    assert.equal(showroomView.body.count.lines.length, 0);

    const showroomApprove = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyA, "SHOWROOM_MANAGER"),
      body: { lineId: secLineId, reasonCode: "breakage" },
    });
    assert.equal(showroomApprove.status, 403);

    // Cross-company read & approve return 404 (T7)
    const crossRead = await apiJson(`/counts/${countId}`, {
      headers: headersFor(companyB, "ADMINISTRATOR"),
    });
    assert.equal(crossRead.status, 404);

    const crossApprove = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyB, "ADMINISTRATOR"),
      body: { lineId: secLineId, reasonCode: "breakage" },
    });
    assert.equal(crossApprove.status, 404);

    // Company A Admin approves with reasonCode='other' + mandatory note
    const adminApprove = await apiJson(`/counts/${countId}/approve`, {
      method: "POST",
      headers: headersFor(companyA, "ADMINISTRATOR", adminAId),
      body: {
        lineId: secLineId,
        reasonCode: "other",
        note: "Corner chipped on seconds pallet",
      },
    });
    assert.equal(adminApprove.status, 200);
    assert.equal(adminApprove.body.count.status, "COMPLETED");
    assert.equal(
      await getBalance(companyA, siteId, locationId, itemId, "SECONDS"),
      "49.900"
    );
  });
});
