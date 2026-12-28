import crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { emitStockUpdatedForMovements } from "./realtime";

export const MOVEMENT_TYPES = [
  "OPENING",
  "RECEIPT",
  "ISSUE",
  "DISPATCH_OUT",
  "TRANSIT_IN",
  "TRANSIT_OUT",
  "TRANSFER_IN",
  "COUNT_ADJUSTMENT",
  "REGRADE_OUT",
  "REGRADE_IN",
  "CUT_OUT",
  "OFFCUT_IN",
  "OFFCUT_OUT",
  "SCRAP_AUTO",
  "REVERSAL",
] as const;

export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const STOCK_GRADES = ["GOOD", "SECONDS", "SCRAP"] as const;
export type StockGrade = (typeof STOCK_GRADES)[number];

export const REASON_CODES = [
  "breakage",
  "wastage in cutting",
  "miscount",
  "found",
  "sample",
  "theft suspected",
  "other",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface LedgerLegInput {
  itemId: string;
  siteId: string;
  locationId: string;
  grade: StockGrade;
  qtyBase: string;
  pieces?: string | null;
  weightKg?: string | null;
  enteredQty?: string;
  enteredUnit?: string;
  factorUsed?: string;
  movementType: MovementType;
  reasonCode?: ReasonCode | null;
  note?: string | null;
  refType?: string | null;
  refId?: string | null;
  refNo?: string | null;
  unitCost?: string | null;
  reversesId?: string | null;
}

export interface PostMovementsInput {
  companyId: string;
  actorId: string;
  idempotencyKey: string;
  txnId?: string;
  entries: LedgerLegInput[];
}

export class LedgerConflictError extends Error {
  readonly statusCode = 409;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class LedgerNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "NOT_FOUND";
  constructor(message: string) {
    super(message);
  }
}

export class LedgerValidationError extends Error {
  readonly statusCode = 400;
  readonly code = "VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
  }
}

const DECIMAL_RE = /^-?\d+(?:\.\d{1,3})?$/;
const FACTOR_RE = /^\d+(?:\.\d{1,8})?$/;

function assertDecimal3(val: string, field: string): string {
  const trimmed = val.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new LedgerValidationError(`${field} must be a valid decimal with up to 3 decimals`);
  }
  return trimmed;
}

function assertFactor(val: string): string {
  const trimmed = val.trim();
  if (!FACTOR_RE.test(trimmed) || Number(trimmed) <= 0) {
    throw new LedgerValidationError("factorUsed must be a positive decimal with up to 8 decimals");
  }
  return trimmed;
}

function validatePostMovementsInput(input: PostMovementsInput) {
  if (!input.entries.length) {
    throw new LedgerValidationError("At least one movement entry is required");
  }

  for (const leg of input.entries) {
    assertDecimal3(leg.qtyBase, "qtyBase");
    if (leg.pieces !== undefined && leg.pieces !== null) {
      assertDecimal3(leg.pieces, "pieces");
    }
    if (leg.weightKg !== undefined && leg.weightKg !== null) {
      assertDecimal3(leg.weightKg, "weightKg");
    }
    if (leg.enteredQty !== undefined) {
      assertDecimal3(leg.enteredQty, "enteredQty");
    }
    if (leg.factorUsed !== undefined) {
      assertFactor(leg.factorUsed);
    }
    if (leg.reasonCode === "other" && (!leg.note || leg.note.trim().length === 0)) {
      throw new LedgerValidationError("note is required when reasonCode is 'other'");
    }
    if (leg.movementType === "COUNT_ADJUSTMENT" && !leg.reasonCode) {
      throw new LedgerValidationError("reasonCode is required for COUNT_ADJUSTMENT");
    }
  }
}

export async function postMovementsWithClient(client: PoolClient, input: PostMovementsInput) {
  validatePostMovementsInput(input);

  const existing = await client.query(
    `SELECT *
     FROM stock_movements
     WHERE company_id = $1 AND idempotency_key = $2
     ORDER BY occurred_at ASC, id ASC`,
    [input.companyId, input.idempotencyKey]
  );

  if (existing.rows.length > 0) {
    return {
      idempotentReplay: true,
      txnId: existing.rows[0].txn_id,
      movements: existing.rows,
    };
  }

  const txnId = input.txnId ?? crypto.randomUUID();

  // Sort balance keys deterministically to prevent deadlocks across concurrent transactions
  const sortedLegs = [...input.entries].sort((a, b) => {
    const ka = `${a.itemId}:${a.siteId}:${a.locationId}:${a.grade}`;
    const kb = `${b.itemId}:${b.siteId}:${b.locationId}:${b.grade}`;
    return ka.localeCompare(kb);
  });

  const insertedMovements = [];

  for (let legIndex = 0; legIndex < sortedLegs.length; legIndex++) {
    const leg = sortedLegs[legIndex];
    const legIdempotencyKey =
      legIndex === 0 ? input.idempotencyKey : `${input.idempotencyKey}#${legIndex}`;

    await client.query(
      `INSERT INTO stock_balances (company_id, item_id, site_id, location_id, grade, qty_base, pieces, weight_kg)
       VALUES ($1, $2, $3, $4, $5, 0, 0, 0)
       ON CONFLICT (company_id, item_id, site_id, location_id, grade) DO NOTHING`,
      [input.companyId, leg.itemId, leg.siteId, leg.locationId, leg.grade]
    );

    const qtyDelta = leg.qtyBase.trim();
    const piecesDelta = leg.pieces === undefined || leg.pieces === null ? "0" : leg.pieces.trim();
    const weightDelta =
      leg.weightKg === undefined || leg.weightKg === null ? "0" : leg.weightKg.trim();

    const updatedBalance = await client.query(
      `UPDATE stock_balances
       SET qty_base = qty_base + ($6::numeric(14, 3)),
           pieces = COALESCE(pieces, 0) + ($7::numeric(14, 3)),
           weight_kg = COALESCE(weight_kg, 0) + ($8::numeric(14, 3)),
           balance_version = COALESCE(balance_version, 0) + 1,
           updated_at = NOW()
       WHERE company_id = $1
         AND item_id = $2
         AND site_id = $3
         AND location_id = $4
         AND grade = $5
         AND (qty_base + ($6::numeric(14, 3))) >= 0
       RETURNING qty_base`,
      [
        input.companyId,
        leg.itemId,
        leg.siteId,
        leg.locationId,
        leg.grade,
        qtyDelta,
        piecesDelta,
        weightDelta,
      ]
    );

    if (updatedBalance.rowCount === 0) {
      throw new LedgerConflictError(
        "INSUFFICIENT_STOCK",
        `Insufficient stock for item ${leg.itemId} at site ${leg.siteId} (${leg.grade})`
      );
    }

    const enteredQty = (leg.enteredQty ?? leg.qtyBase).trim();
    const enteredUnit = (leg.enteredUnit ?? "BASE").trim();
    const factorUsed = (leg.factorUsed ?? "1").trim();

    try {
      const inserted = await client.query(
        `INSERT INTO stock_movements (
           company_id, txn_id, item_id, site_id, location_id, grade,
           qty_base, pieces, weight_kg,
           entered_qty, entered_unit, factor_used,
           movement_type, reason_code, note,
           ref_type, ref_id, ref_no, unit_cost,
           actor_id, reverses_id, idempotency_key
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::numeric(14, 3), $8::numeric(14, 3), $9::numeric(14, 3),
           $10::numeric(14, 3), $11, $12::numeric(18, 8),
           $13, $14, $15,
           $16, $17, $18, $19::numeric(14, 4),
           $20, $21, $22
         )
         RETURNING *`,
        [
          input.companyId,
          txnId,
          leg.itemId,
          leg.siteId,
          leg.locationId,
          leg.grade,
          qtyDelta,
          leg.pieces ?? null,
          leg.weightKg ?? null,
          enteredQty,
          enteredUnit,
          factorUsed,
          leg.movementType,
          leg.reasonCode ?? null,
          leg.note ?? null,
          leg.refType ?? null,
          leg.refId ?? null,
          leg.refNo ?? null,
          leg.unitCost ?? null,
          input.actorId,
          leg.reversesId ?? null,
          legIdempotencyKey,
        ]
      );

      const movement = inserted.rows[0];
      await client.query(
        `UPDATE stock_balances
         SET last_movement_id = $6
         WHERE company_id = $1
           AND item_id = $2
           AND site_id = $3
           AND location_id = $4
           AND grade = $5`,
        [input.companyId, leg.itemId, leg.siteId, leg.locationId, leg.grade, movement.id]
      );

      insertedMovements.push(movement);
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        throw new LedgerConflictError(
          "DUPLICATE_REVERSAL",
          "This movement has already been reversed or conflicts with a unique ledger constraint"
        );
      }
      throw err;
    }
  }

  return {
    idempotentReplay: false,
    txnId,
    movements: insertedMovements,
  };
}

export async function postMovements(input: PostMovementsInput) {
  validatePostMovementsInput(input);

  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await postMovementsWithClient(client, input);
    await client.query("COMMIT");
    if (!result.idempotentReplay && result.movements.length > 0) {
      await emitStockUpdatedForMovements(input.companyId, result.movements, client);
    }
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function reverseMovement(params: {
  companyId: string;
  actorId: string;
  movementId: string;
  idempotencyKey: string;
  reasonCode?: ReasonCode;
  note?: string;
}) {
  const existingReversal = await pool.query(
    `SELECT * FROM stock_movements WHERE company_id = $1 AND reverses_id = $2`,
    [params.companyId, params.movementId]
  );
  if (existingReversal.rows.length > 0) {
    throw new LedgerConflictError("ALREADY_REVERSED", "Movement has already been reversed");
  }

  const origRes = await pool.query(
    `SELECT * FROM stock_movements WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.movementId]
  );
  if (origRes.rows.length === 0) {
    throw new LedgerNotFoundError("Movement not found");
  }

  const orig = origRes.rows[0];
  const negate = (v: string | null): string | null => {
    if (v === null || v === undefined) return null;
    if (v.startsWith("-")) return v.slice(1);
    if (Number(v) === 0) return v;
    return `-${v}`;
  };

  return postMovements({
    companyId: params.companyId,
    actorId: params.actorId,
    idempotencyKey: params.idempotencyKey,
    entries: [
      {
        itemId: orig.item_id,
        siteId: orig.site_id,
        locationId: orig.location_id,
        grade: orig.grade,
        qtyBase: negate(String(orig.qty_base))!,
        pieces: negate(orig.pieces !== null ? String(orig.pieces) : null),
        weightKg: negate(orig.weight_kg !== null ? String(orig.weight_kg) : null),
        enteredQty: negate(String(orig.entered_qty))!,
        enteredUnit: orig.entered_unit,
        factorUsed: String(orig.factor_used),
        movementType: "REVERSAL",
        reasonCode: params.reasonCode ?? "other",
        note: params.note ?? `Reversal of movement ${orig.id}`,
        refType: "movement",
        refId: orig.id,
        reversesId: orig.id,
      },
    ],
  });
}

export async function getBalances(params: {
  companyId: string;
  role: string;
  itemId?: string;
  siteId?: string;
}) {
  const isShowroom = params.role.toUpperCase().startsWith("SHOWROOM");
  const conditions: string[] = ["company_id = $1"];
  const values: unknown[] = [params.companyId];

  if (isShowroom) {
    values.push("GOOD");
    conditions.push(`grade = $${values.length}`);
  }
  if (params.itemId) {
    values.push(params.itemId);
    conditions.push(`item_id = $${values.length}`);
  }
  if (params.siteId) {
    values.push(params.siteId);
    conditions.push(`site_id = $${values.length}`);
  }

  const res = await pool.query(
    `SELECT company_id, item_id, site_id, location_id, grade,
            qty_base::text AS qty_base,
            pieces::text AS pieces,
            weight_kg::text AS weight_kg,
            COALESCE(balance_version, 0)::int AS balance_version,
            last_movement_id,
            updated_at
     FROM stock_balances
     WHERE ${conditions.join(" AND ")}
     ORDER BY item_id, site_id, location_id, grade`,
    values
  );

  return res.rows;
}

export async function listMovements(params: {
  companyId: string;
  itemId?: string;
  siteId?: string;
  limit: number;
}) {
  const conditions: string[] = ["company_id = $1"];
  const values: unknown[] = [params.companyId];

  if (params.itemId) {
    values.push(params.itemId);
    conditions.push(`item_id = $${values.length}`);
  }
  if (params.siteId) {
    values.push(params.siteId);
    conditions.push(`site_id = $${values.length}`);
  }
  values.push(params.limit);

  const res = await pool.query(
    `SELECT *
     FROM stock_movements
     WHERE ${conditions.join(" AND ")}
     ORDER BY occurred_at DESC, id DESC
     LIMIT $${values.length}`,
    values
  );

  return res.rows;
}

export async function reconcileLedger(companyId: string) {
  const res = await pool.query(
    `WITH ledger_sums AS (
       SELECT company_id, item_id, site_id, location_id, grade,
              COALESCE(SUM(qty_base), 0)::numeric(14, 3) AS ledger_qty_base,
              COALESCE(SUM(pieces), 0)::numeric(14, 3) AS ledger_pieces,
              COALESCE(SUM(weight_kg), 0)::numeric(14, 3) AS ledger_weight_kg
       FROM stock_movements
       WHERE company_id = $1
       GROUP BY company_id, item_id, site_id, location_id, grade
     ),
     balance_rows AS (
       SELECT company_id, item_id, site_id, location_id, grade,
              COALESCE(qty_base, 0)::numeric(14, 3) AS bal_qty_base,
              COALESCE(pieces, 0)::numeric(14, 3) AS bal_pieces,
              COALESCE(weight_kg, 0)::numeric(14, 3) AS bal_weight_kg
       FROM stock_balances
       WHERE company_id = $1
     ),
     combined AS (
       SELECT COALESCE(l.item_id, b.item_id) AS item_id,
              COALESCE(l.site_id, b.site_id) AS site_id,
              COALESCE(l.location_id, b.location_id) AS location_id,
              COALESCE(l.grade, b.grade) AS grade,
              COALESCE(l.ledger_qty_base, 0)::text AS ledger_qty_base,
              COALESCE(b.bal_qty_base, 0)::text AS bal_qty_base,
              COALESCE(l.ledger_pieces, 0)::text AS ledger_pieces,
              COALESCE(b.bal_pieces, 0)::text AS bal_pieces,
              COALESCE(l.ledger_weight_kg, 0)::text AS ledger_weight_kg,
              COALESCE(b.bal_weight_kg, 0)::text AS bal_weight_kg
       FROM ledger_sums l
       FULL OUTER JOIN balance_rows b
         ON l.company_id = b.company_id
        AND l.item_id = b.item_id
        AND l.site_id = b.site_id
        AND l.location_id = b.location_id
        AND l.grade = b.grade
     )
     SELECT *
     FROM combined
     WHERE ledger_qty_base <> bal_qty_base
        OR ledger_pieces <> bal_pieces
        OR ledger_weight_kg <> bal_weight_kg`,
    [companyId]
  );

  return {
    companyId,
    driftedCount: res.rows.length,
    drifts: res.rows,
  };
}