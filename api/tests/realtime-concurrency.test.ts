import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http, { type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import type { Server as SocketIOServer } from "socket.io";
import { io as ioClient, type Socket } from "socket.io-client";
import { createApp } from "../src/app";
import { pool } from "../src/db";
import { runMigrations } from "../src/migrate";
import { attachRealtimeServer, type StockUpdatedEvent } from "../src/realtime";

let server: Server | undefined;
let ioServer: SocketIOServer | undefined;
let originUrl = "";
let apiBaseUrl = "";

function headersFor(companyId: string, role: string, actorId = crypto.randomUUID()) {
  return {
    "x-company-id": companyId,
    "x-actor-id": actorId,
    "x-role": role,
    "content-type": "application/json",
  };
}

async function apiJson(
  path: string,
  options: { method?: string; headers: Record<string, string>; body?: unknown }
) {
  const res = await fetch(`${apiBaseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: options.headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

async function connectSocket(auth: {
  companyId: string;
  actorId?: string;
  role: string;
}): Promise<Socket> {
  const socket = ioClient(originUrl, {
    transports: ["websocket"],
    reconnection: false,
    auth: {
      companyId: auth.companyId,
      actorId: auth.actorId ?? crypto.randomUUID(),
      role: auth.role,
    },
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for realtime.ready")), 4000);
    socket.once("realtime.ready", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return socket;
}

function waitForStockEvent(
  socket: Socket,
  predicate: (event: StockUpdatedEvent) => boolean,
  timeoutMs = 3000
): Promise<StockUpdatedEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("stock.updated", handler);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching stock.updated event`));
    }, timeoutMs);

    const handler = (event: StockUpdatedEvent) => {
      if (predicate(event)) {
        clearTimeout(timer);
        socket.off("stock.updated", handler);
        resolve(event);
      }
    };

    socket.on("stock.updated", handler);
  });
}

before(async () => {
  await runMigrations();
  const app = createApp();
  server = http.createServer(app);
  ioServer = attachRealtimeServer(server);

  await new Promise<void>((resolve) => {
    server!.listen(0, () => {
      const address = server!.address();
      if (address && typeof address === "object") {
        originUrl = `http://127.0.0.1:${address.port}`;
        apiBaseUrl = `${originUrl}/api/v1`;
      }
      resolve();
    });
  });
});

after(async () => {
  server?.closeIdleConnections?.();
  if (ioServer) {
    await new Promise<void>((resolve) => ioServer!.close(() => resolve()));
  } else if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await pool.end();
});

describe("Real-time Socket.io & 50-Parallel Concurrency", () => {
  test("handles 50 parallel mixed receipts and issues on one item with zero negative stock, <5s latency, and exact ledger reconciliation (T3, T4, T9)", async () => {
    const companyId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const actorId = crypto.randomUUID();

    // Seed opening balance: 100.000 units, 100.000 pieces, 500.000 kg
    const opening = await apiJson("/movements", {
      method: "POST",
      headers: headersFor(companyId, "ADMINISTRATOR", actorId),
      body: {
        idempotencyKey: `t3-opening-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId,
            locationId,
            grade: "GOOD",
            qtyBase: "100.000",
            pieces: "100.000",
            weightKg: "500.000",
            movementType: "OPENING",
          },
        ],
      },
    });
    assert.equal(opening.status, 201);

    // Build 50 parallel requests on the exact same item:
    // 15 receipts of +5.000 (+75.000 total) and 35 issues of -10.000 (-350.000 attempted > 175 max stock)
    const tasks: Array<{ delta: number; run: () => Promise<{ status: number; body: any }> }> = [];

    for (let i = 0; i < 50; i++) {
      const isReceipt = i % 3 === 0 && i < 45; // exactly 15 receipts, 35 issues
      const delta = isReceipt ? 5 : -10;
      const piecesDelta = isReceipt ? "5.000" : "-10.000";
      const weightDelta = isReceipt ? "25.000" : "-50.000";

      tasks.push({
        delta,
        run: () =>
          apiJson("/movements", {
            method: "POST",
            headers: headersFor(companyId, "YARD_SUPERVISOR", actorId),
            body: {
              idempotencyKey: `t3-parallel-${companyId}-${i}`,
              entries: [
                {
                  itemId,
                  siteId,
                  locationId,
                  grade: "GOOD",
                  qtyBase: delta > 0 ? "5.000" : "-10.000",
                  pieces: piecesDelta,
                  weightKg: weightDelta,
                  movementType: isReceipt ? "RECEIPT" : "ISSUE",
                },
              ],
            },
          }),
      });
    }

    const startedAt = Date.now();
    const settled = await Promise.all(
      tasks.map(async (t) => ({ delta: t.delta, res: await t.run() }))
    );
    const elapsedMs = Date.now() - startedAt;

    // T4: all 50 parallel requests complete within 5 seconds
    assert.ok(elapsedMs < 5000, `Expected 50 parallel requests under 5000ms, got ${elapsedMs}ms`);

    let acceptedCount = 0;
    let rejectedCount = 0;
    let acceptedDeltaSum = 0;

    for (const { delta, res } of settled) {
      if (res.status === 201) {
        acceptedCount++;
        acceptedDeltaSum += delta;
      } else {
        assert.equal(
          res.status,
          409,
          `Unexpected HTTP status ${res.status}: ${JSON.stringify(res.body)}`
        );
        assert.equal(res.body.error?.code, "INSUFFICIENT_STOCK");
        rejectedCount++;
      }
    }

    assert.equal(acceptedCount + rejectedCount, 50);
    assert.ok(acceptedCount >= 15, `Expected at least all 15 receipts accepted, got ${acceptedCount}`);
    assert.ok(rejectedCount > 0, "Expected excess issues to be rejected with 409 INSUFFICIENT_STOCK");

    const expectedFinalQty = 100 + acceptedDeltaSum;
    assert.ok(expectedFinalQty >= 0, `Final stock must never be negative, got ${expectedFinalQty}`);

    // Verify stock_balances matches opening + accepted entries and monotonic balance_version
    const stockRes = await apiJson(`/stock?itemId=${itemId}&siteId=${siteId}`, {
      headers: headersFor(companyId, "ADMINISTRATOR", actorId),
    });
    assert.equal(stockRes.status, 200);
    assert.equal(stockRes.body.balances.length, 1);

    const balanceRow = stockRes.body.balances[0];
    assert.equal(Number(balanceRow.qty_base), expectedFinalQty);
    assert.equal(Number(balanceRow.balance_version), 1 + acceptedCount);

    // T9: Direct SQL check — stock_balances equals SUM(stock_movements) for qty, pieces, weight
    const sumRes = await pool.query(
      `SELECT COALESCE(SUM(qty_base), 0)::numeric(14, 3)::text AS sum_qty,
              COALESCE(SUM(pieces), 0)::numeric(14, 3)::text AS sum_pieces,
              COALESCE(SUM(weight_kg), 0)::numeric(14, 3)::text AS sum_weight,
              COUNT(*)::int AS movement_count
       FROM stock_movements
       WHERE company_id = $1 AND item_id = $2 AND site_id = $3 AND location_id = $4 AND grade = 'GOOD'`,
      [companyId, itemId, siteId, locationId]
    );
    const ledgerSum = sumRes.rows[0];
    assert.equal(ledgerSum.movement_count, 1 + acceptedCount);
    assert.equal(Number(balanceRow.qty_base), Number(ledgerSum.sum_qty));
    assert.equal(Number(balanceRow.pieces), Number(ledgerSum.sum_pieces));
    assert.equal(Number(balanceRow.weight_kg), Number(ledgerSum.sum_weight));

    // Also verify the /api/v1/ledger/reconcile endpoint reports zero mismatches
    const reconcileRes = await apiJson("/ledger/reconcile", {
      headers: headersFor(companyId, "ADMINISTRATOR", actorId),
    });
    assert.equal(reconcileRes.status, 200);
    if ("ok" in reconcileRes.body) {
      assert.equal(reconcileRes.body.ok, true);
    }
    if (Array.isArray(reconcileRes.body.mismatches)) {
      assert.equal(reconcileRes.body.mismatches.length, 0);
    }
    if (Array.isArray(reconcileRes.body.differences)) {
      assert.equal(reconcileRes.body.differences.length, 0);
    }
  });

  test("broadcasts stock.updated via Socket.io within 3s (T5) while enforcing company isolation (T7) and showroom GOOD-only filtering (T13)", async () => {
    const companyA = crypto.randomUUID();
    const companyB = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    // Unauthenticated socket handshake must be rejected
    await new Promise<void>((resolve, reject) => {
      const badSocket = ioClient(originUrl, {
        transports: ["websocket"],
        reconnection: false,
        auth: { companyId: "not-a-uuid", actorId: "bad" },
      });
      badSocket.once("connect", () => {
        badSocket.disconnect();
        reject(new Error("Expected unauthenticated socket to be rejected"));
      });
      badSocket.once("connect_error", (err) => {
        assert.match(err.message, /UNAUTHORIZED/);
        badSocket.disconnect();
        resolve();
      });
    });

    const showroomA = await connectSocket({ companyId: companyA, role: "SHOWROOM_STAFF" });
    const yardA = await connectSocket({ companyId: companyA, role: "YARD_SUPERVISOR" });
    const adminB = await connectSocket({ companyId: companyB, role: "ADMINISTRATOR" });

    try {
      // Cross-company item room join must be ignored/rejected (T7)
      const crossJoinAck = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        adminB.emit("subscribe:item", { companyId: companyA, itemId }, resolve);
      });
      assert.equal(crossJoinAck.ok, false);
      assert.equal(crossJoinAck.error, "FORBIDDEN_COMPANY");

      // Valid item subscription for Company A showroom tab
      const validJoinAck = await new Promise<{ ok: boolean; room?: string }>((resolve) => {
        showroomA.emit("subscribe:item", { itemId }, resolve);
      });
      assert.equal(validJoinAck.ok, true);

      const companyBEvents: StockUpdatedEvent[] = [];
      adminB.on("stock.updated", (ev: StockUpdatedEvent) => companyBEvents.push(ev));

      const showroomEvents: StockUpdatedEvent[] = [];
      showroomA.on("stock.updated", (ev: StockUpdatedEvent) => showroomEvents.push(ev));

      // 1. Post GOOD movement in Company A -> both showroomA and yardA receive stock.updated within 3s (T5)
      const t0 = Date.now();
      const showroomGoodPromise = waitForStockEvent(
        showroomA,
        (ev) => ev.itemId === itemId && ev.grade === "GOOD"
      );
      const yardGoodPromise = waitForStockEvent(
        yardA,
        (ev) => ev.itemId === itemId && ev.grade === "GOOD"
      );

      const goodPost = await apiJson("/movements", {
        method: "POST",
        headers: headersFor(companyA, "YARD_SUPERVISOR"),
        body: {
          idempotencyKey: `rt-good-${crypto.randomUUID()}`,
          entries: [
            {
              itemId,
              siteId,
              locationId,
              grade: "GOOD",
              qtyBase: "42.500",
              movementType: "RECEIPT",
            },
          ],
        },
      });
      assert.equal(goodPost.status, 201);

      const [showroomGoodEv, yardGoodEv] = await Promise.all([
        showroomGoodPromise,
        yardGoodPromise,
      ]);
      const deliveryMs = Date.now() - t0;

      assert.ok(deliveryMs < 3000, `Expected Socket.io delivery under 3000ms, got ${deliveryMs}ms`);
      assert.equal(showroomGoodEv.qtyBase, "42.500");
      assert.equal(showroomGoodEv.balanceVersion, 1);
      assert.equal(yardGoodEv.qtyBase, "42.500");

      // 2. Post SECONDS movement in Company A -> yardA receives it, showroomA does NOT (T13)
      const yardSecondsPromise = waitForStockEvent(
        yardA,
        (ev) => ev.itemId === itemId && ev.grade === "SECONDS"
      );

      const secondsPost = await apiJson("/movements", {
        method: "POST",
        headers: headersFor(companyA, "YARD_SUPERVISOR"),
        body: {
          idempotencyKey: `rt-seconds-${crypto.randomUUID()}`,
          entries: [
            {
              itemId,
              siteId,
              locationId,
              grade: "SECONDS",
              qtyBase: "7.000",
              movementType: "OPENING",
            },
          ],
        },
      });
      assert.equal(secondsPost.status, 201);

      const yardSecEv = await yardSecondsPromise;
      assert.equal(yardSecEv.qtyBase, "7.000");
      assert.equal(yardSecEv.grade, "SECONDS");

      // Give a brief window to ensure no leaked events arrive at showroomA or adminB
      await new Promise((resolve) => setTimeout(resolve, 250));

      assert.equal(
        showroomEvents.some((ev) => ev.grade !== "GOOD"),
        false,
        "Showroom socket must never receive SECONDS or SCRAP events (T13)"
      );
      assert.equal(
        companyBEvents.length,
        0,
        "Company B socket must never receive Company A stock events (T7)"
      );
    } finally {
      showroomA.disconnect();
      yardA.disconnect();
      adminB.disconnect();
    }
  });

  test("resyncs missed balance updates on reconnect within 3s (T6)", async () => {
    const companyId = crypto.randomUUID();
    const siteId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    // Seed initial stock
    const seed = await apiJson("/movements", {
      method: "POST",
      headers: headersFor(companyId, "YARD_SUPERVISOR"),
      body: {
        idempotencyKey: `t6-seed-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId,
            locationId,
            grade: "GOOD",
            qtyBase: "50.000",
            movementType: "OPENING",
          },
        ],
      },
    });
    assert.equal(seed.status, 201);

    // Connect showroom client and force disconnect to simulate dropped connection
    const client1 = await connectSocket({ companyId, role: "SHOWROOM_STAFF" });
    client1.disconnect();

    // Post movement while client is offline
    const offlineMove = await apiJson("/movements", {
      method: "POST",
      headers: headersFor(companyId, "YARD_SUPERVISOR"),
      body: {
        idempotencyKey: `t6-offline-${crypto.randomUUID()}`,
        entries: [
          {
            itemId,
            siteId,
            locationId,
            grade: "GOOD",
            qtyBase: "-12.500",
            movementType: "ISSUE",
          },
        ],
      },
    });
    assert.equal(offlineMove.status, 201);

    // Reconnect and re-fetch committed balance (same flow used by web client on reconnect)
    const reconnectStarted = Date.now();
    const client2 = await connectSocket({ companyId, role: "SHOWROOM_STAFF" });
    try {
      const resync = await apiJson(`/stock?itemId=${itemId}&siteId=${siteId}`, {
        headers: headersFor(companyId, "SHOWROOM_STAFF"),
      });
      const reconnectMs = Date.now() - reconnectStarted;

      assert.equal(resync.status, 200);
      assert.ok(reconnectMs < 3000, `Expected reconnect resync under 3000ms, got ${reconnectMs}ms`);
      assert.equal(resync.body.balances[0].qty_base, "37.500");
      assert.equal(resync.body.balances[0].balance_version, 2);
    } finally {
      client2.disconnect();
    }
  });
});
