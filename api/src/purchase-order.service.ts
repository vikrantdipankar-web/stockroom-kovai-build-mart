import crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { postMovementsWithClient } from "./ledger.service";
import { emitStockUpdatedForMovements, type CommittedMovementLike } from "./realtime";

export const PO_STATUSES = ["OPEN", "PARTLY_RECEIVED", "CLOSED", "CANCELLED"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export class PurchaseOrderError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CreatePoLineInput {
  itemId: string;
  orderedQtyBase: string;
  unit?: string;
  factorToBase?: string;
  unitCost?: string | null;
}

export interface CreatePurchaseOrderInput {
  companyId: string;
  actorId: string;
  role: string;
  poNo: string;
  supplierId: string;
  supplierName?: string | null;
  siteId: string;
  note?: string | null;
  lines: CreatePoLineInput[];
}

export interface ReceiptLineInput {
  poLineId: string;
  locationId: string;
  qtyBase?: string;
  enteredQty?: string;
  enteredUnit?: string;
  factorUsed?: string;
  pieces?: string | null;
  weighbridgeSlipNo?: string | null;
  grossKg?: string | null;
  tareKg?: string | null;
  invoiceWeightKg?: string | null;
  unitCost?: string | null;
}

export interface PostReceiptInput {
  companyId: string;
  actorId: string;
  role: string;
  poId: string;
  siteId: string;
  idempotencyKey: string;
  invoiceNo?: string | null;
  note?: string | null;
  lines: ReceiptLineInput[];
}

const DECIMAL_3_RE = /^\d+(?:\.\d{1,3})?$/;
const DECIMAL_4_RE = /^\d+(?:\.\d{1,4})?$/;
const FACTOR_RE = /^\d+(?:\.\d{1,8})?$/;

const PO_CREATE_ROLES = new Set(["ADMINISTRATOR", "PURCHASE"]);
const PO_RECEIVE_ROLES = new Set(["ADMINISTRATOR", "YARD_SUPERVISOR"]);

function parseMilli(val: string, field: string, allowZero = false): number {
  const trimmed = val.trim();
  if (!DECIMAL_3_RE.test(trimmed)) {
    throw new PurchaseOrderError(
      400,
      "VALIDATION_ERROR",
      `${field} must be a non-negative decimal with up to 3 decimals`
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  const milli = Number(whole) * 1000 + Number(frac.padEnd(3, "0"));
  if (!Number.isSafeInteger(milli)) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", `${field} is out of range`);
  }
  if (!allowZero && milli <= 0) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", `${field} must be greater than 0`);
  }
  return milli;
}

function formatMilli(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const abs = Math.abs(milli);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000).padStart(3, "0");
  return `${sign}${whole}.${frac}`;
}

function assertPositiveFactor(val: string, field: string): string {
  const trimmed = val.trim();
  if (!FACTOR_RE.test(trimmed) || Number(trimmed) <= 0) {
    throw new PurchaseOrderError(
      400,
      "VALIDATION_ERROR",
      `${field} must be a positive decimal with up to 8 decimals`
    );
  }
  return trimmed;
}

function assertUnitCost(val: string): string {
  const trimmed = val.trim();
  if (!DECIMAL_4_RE.test(trimmed)) {
    throw new PurchaseOrderError(
      400,
      "VALIDATION_ERROR",
      "unitCost must be a non-negative decimal with up to 4 decimals"
    );
  }
  return trimmed;
}

async function fetchPurchaseOrderWithLines(
  db: PoolClient | typeof pool,
  companyId: string,
  poId: string
) {
  const poRes = await db.query(
    `SELECT id, company_id, po_no, supplier_id, supplier_name, site_id,
            status, note, ordered_at, created_by, created_at, updated_at
     FROM purchase_orders
     WHERE company_id = $1 AND id = $2`,
    [companyId, poId]
  );

  if (poRes.rows.length === 0) {
    return null;
  }

  const linesRes = await db.query(
    `SELECT id, company_id, po_id, item_id,
            ordered_qty_base::text AS ordered_qty_base,
            received_qty_base::text AS received_qty_base,
            (ordered_qty_base - received_qty_base)::numeric(14, 3)::text AS open_qty_base,
            unit,
            factor_to_base::text AS factor_to_base,
            unit_cost::text AS unit_cost,
            created_at, updated_at
     FROM po_lines
     WHERE company_id = $1 AND po_id = $2
     ORDER BY created_at ASC, id ASC`,
    [companyId, poId]
  );

  return {
    ...poRes.rows[0],
    lines: linesRes.rows,
  };
}

async function fetchReceiptWithLines(
  db: PoolClient | typeof pool,
  companyId: string,
  receiptId: string
) {
  const receiptRes = await db.query(
    `SELECT id, company_id, po_id, site_id, received_at, received_by,
            invoice_no, note, idempotency_key
     FROM receipts
     WHERE company_id = $1 AND id = $2`,
    [companyId, receiptId]
  );

  if (receiptRes.rows.length === 0) {
    return null;
  }

  const linesRes = await db.query(
    `SELECT id, company_id, receipt_id, po_line_id, item_id, location_id,
            qty_base::text AS qty_base,
            entered_qty::text AS entered_qty,
            entered_unit,
            factor_used::text AS factor_used,
            pieces::text AS pieces,
            weighbridge_slip_no,
            gross_kg::text AS gross_kg,
            tare_kg::text AS tare_kg,
            net_kg::text AS net_kg,
            invoice_weight_kg::text AS invoice_weight_kg,
            weight_variance_pct::text AS weight_variance_pct,
            weight_flag,
            unit_cost::text AS unit_cost,
            movement_id
     FROM receipt_lines
     WHERE company_id = $1 AND receipt_id = $2
     ORDER BY id ASC`,
    [companyId, receiptId]
  );

  return {
    ...receiptRes.rows[0],
    lines: linesRes.rows,
  };
}

export async function createPurchaseOrder(input: CreatePurchaseOrderInput) {
  if (!PO_CREATE_ROLES.has(input.role.toUpperCase())) {
    throw new PurchaseOrderError(
      403,
      "FORBIDDEN",
      "Only ADMINISTRATOR or PURCHASE roles may create purchase orders"
    );
  }

  const poNo = input.poNo.trim();
  if (!poNo) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", "poNo is required");
  }
  if (!input.lines.length) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", "At least one PO line is required");
  }

  const seenItems = new Set<string>();
  const normalizedLines = input.lines.map((line) => {
    if (seenItems.has(line.itemId)) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        `Duplicate itemId ${line.itemId} on the same purchase order`
      );
    }
    seenItems.add(line.itemId);

    const orderedMilli = parseMilli(line.orderedQtyBase, "orderedQtyBase", false);
    const factorToBase = line.factorToBase
      ? assertPositiveFactor(line.factorToBase, "factorToBase")
      : "1";
    const unitCost =
      line.unitCost !== undefined && line.unitCost !== null
        ? assertUnitCost(line.unitCost)
        : null;

    return {
      itemId: line.itemId,
      orderedQtyBase: formatMilli(orderedMilli),
      unit: (line.unit ?? "BASE").trim() || "BASE",
      factorToBase,
      unitCost,
    };
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const poRes = await client.query(
      `INSERT INTO purchase_orders (
         company_id, po_no, supplier_id, supplier_name, site_id, status, note, created_by
       )
       VALUES ($1, $2, $3, $4, $5, 'OPEN', $6, $7)
       RETURNING id`,
      [
        input.companyId,
        poNo,
        input.supplierId,
        input.supplierName?.trim() || null,
        input.siteId,
        input.note?.trim() || null,
        input.actorId,
      ]
    );
    const poId = poRes.rows[0].id as string;

    for (const line of normalizedLines) {
      await client.query(
        `INSERT INTO po_lines (
           company_id, po_id, item_id, ordered_qty_base, received_qty_base,
           unit, factor_to_base, unit_cost
         )
         VALUES ($1, $2, $3, $4::numeric(14, 3), 0, $5, $6::numeric(18, 8), $7::numeric(14, 4))`,
        [
          input.companyId,
          poId,
          line.itemId,
          line.orderedQtyBase,
          line.unit,
          line.factorToBase,
          line.unitCost,
        ]
      );
    }

    const created = await fetchPurchaseOrderWithLines(client, input.companyId, poId);
    await client.query("COMMIT");
    return created!;
  } catch (err: unknown) {
    await client.query("ROLLBACK").catch(() => {});
    const pgErr = err as { code?: string };
    if (pgErr.code === "23505") {
      throw new PurchaseOrderError(
        409,
        "DUPLICATE_PO_NUMBER",
        `Purchase order ${poNo} already exists for this company`
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function getPurchaseOrder(companyId: string, poId: string) {
  const po = await fetchPurchaseOrderWithLines(pool, companyId, poId);
  if (!po) {
    throw new PurchaseOrderError(404, "NOT_FOUND", "Purchase order not found");
  }

  const receiptsRes = await pool.query(
    `SELECT id, po_id, site_id, received_at, received_by, invoice_no, note, idempotency_key
     FROM receipts
     WHERE company_id = $1 AND po_id = $2
     ORDER BY received_at DESC, id DESC`,
    [companyId, poId]
  );

  return {
    ...po,
    receipts: receiptsRes.rows,
  };
}

export async function listPurchaseOrders(params: {
  companyId: string;
  siteId?: string;
  status?: PoStatus;
  limit: number;
}) {
  const conditions: string[] = ["company_id = $1"];
  const values: unknown[] = [params.companyId];

  if (params.siteId) {
    values.push(params.siteId);
    conditions.push(`site_id = $${values.length}`);
  }
  if (params.status) {
    values.push(params.status);
    conditions.push(`status = $${values.length}`);
  }
  values.push(params.limit);

  const poRes = await pool.query(
    `SELECT id, company_id, po_no, supplier_id, supplier_name, site_id,
            status, note, ordered_at, created_by, created_at, updated_at
     FROM purchase_orders
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT $${values.length}`,
    values
  );

  if (poRes.rows.length === 0) {
    return [];
  }

  const poIds = poRes.rows.map((row) => row.id as string);
  const linesRes = await pool.query(
    `SELECT id, company_id, po_id, item_id,
            ordered_qty_base::text AS ordered_qty_base,
            received_qty_base::text AS received_qty_base,
            (ordered_qty_base - received_qty_base)::numeric(14, 3)::text AS open_qty_base,
            unit,
            factor_to_base::text AS factor_to_base,
            unit_cost::text AS unit_cost
     FROM po_lines
     WHERE company_id = $1 AND po_id = ANY($2::uuid[])
     ORDER BY created_at ASC, id ASC`,
    [params.companyId, poIds]
  );

  const linesByPo = new Map<string, typeof linesRes.rows>();
  for (const line of linesRes.rows) {
    const key = line.po_id as string;
    const list = linesByPo.get(key) ?? [];
    list.push(line);
    linesByPo.set(key, list);
  }

  return poRes.rows.map((po) => ({
    ...po,
    lines: linesByPo.get(po.id as string) ?? [],
  }));
}

interface NormalizedReceiptLine {
  poLineId: string;
  locationId: string;
  qtyMilli: number;
  qtyBase: string;
  enteredQty: string;
  enteredUnit: string;
  factorUsed: string;
  pieces: string | null;
  weighbridgeSlipNo: string | null;
  grossKg: string | null;
  tareKg: string | null;
  netKg: string | null;
  invoiceWeightKg: string | null;
  weightVariancePct: string | null;
  weightFlag: boolean;
  unitCost: string | null;
}

function normalizeReceiptLine(line: ReceiptLineInput): NormalizedReceiptLine {
  const hasWeightFields =
    Boolean(line.weighbridgeSlipNo?.trim()) ||
    (line.grossKg !== undefined && line.grossKg !== null) ||
    (line.tareKg !== undefined && line.tareKg !== null) ||
    (line.invoiceWeightKg !== undefined && line.invoiceWeightKg !== null);

  let qtyMilli: number;
  let weighbridgeSlipNo: string | null = null;
  let grossKg: string | null = null;
  let tareKg: string | null = null;
  let netKg: string | null = null;
  let invoiceWeightKg: string | null = null;
  let weightVariancePct: string | null = null;
  let weightFlag = false;

  if (hasWeightFields) {
    weighbridgeSlipNo = line.weighbridgeSlipNo?.trim() || null;
    if (!weighbridgeSlipNo) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        "weighbridgeSlipNo is required when receiving by weight"
      );
    }
    if (line.grossKg === undefined || line.grossKg === null) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        "grossKg is required when receiving by weight"
      );
    }
    if (line.tareKg === undefined || line.tareKg === null) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        "tareKg is required when receiving by weight"
      );
    }

    const grossMilli = parseMilli(line.grossKg, "grossKg", false);
    const tareMilli = parseMilli(line.tareKg, "tareKg", true);
    if (grossMilli <= tareMilli) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        "grossKg must be greater than tareKg"
      );
    }

    const netMilli = grossMilli - tareMilli;
    grossKg = formatMilli(grossMilli);
    tareKg = formatMilli(tareMilli);
    netKg = formatMilli(netMilli);

    if (line.qtyBase !== undefined && line.qtyBase.trim() !== "") {
      const providedQtyMilli = parseMilli(line.qtyBase, "qtyBase", false);
      if (providedQtyMilli !== netMilli) {
        throw new PurchaseOrderError(
          400,
          "VALIDATION_ERROR",
          `For weighed receipts, qtyBase (${formatMilli(providedQtyMilli)}) must equal net weight (${netKg})`
        );
      }
    }
    qtyMilli = netMilli;

    if (line.invoiceWeightKg !== undefined && line.invoiceWeightKg !== null) {
      const invoiceMilli = parseMilli(line.invoiceWeightKg, "invoiceWeightKg", false);
      invoiceWeightKg = formatMilli(invoiceMilli);
      const diffMilli = Math.abs(netMilli - invoiceMilli);
      // Flag when |net - invoice| / invoice > 0.5% (1/200) per BRD R29, Rule 8
      weightFlag = diffMilli * 200 > invoiceMilli;
      const pct = (diffMilli / invoiceMilli) * 100;
      weightVariancePct = pct.toFixed(4);
    }
  } else {
    if (!line.qtyBase || line.qtyBase.trim() === "") {
      throw new PurchaseOrderError(400, "VALIDATION_ERROR", "qtyBase is required");
    }
    qtyMilli = parseMilli(line.qtyBase, "qtyBase", false);
  }

  const qtyBase = formatMilli(qtyMilli);
  const enteredQty =
    line.enteredQty !== undefined && line.enteredQty.trim() !== ""
      ? formatMilli(parseMilli(line.enteredQty, "enteredQty", false))
      : qtyBase;
  const enteredUnit = (line.enteredUnit ?? (hasWeightFields ? "KG" : "BASE")).trim() || "BASE";
  const factorUsed = line.factorUsed ? assertPositiveFactor(line.factorUsed, "factorUsed") : "1";
  const pieces =
    line.pieces !== undefined && line.pieces !== null
      ? formatMilli(parseMilli(line.pieces, "pieces", false))
      : null;
  const unitCost =
    line.unitCost !== undefined && line.unitCost !== null
      ? assertUnitCost(line.unitCost)
      : null;

  return {
    poLineId: line.poLineId,
    locationId: line.locationId,
    qtyMilli,
    qtyBase,
    enteredQty,
    enteredUnit,
    factorUsed,
    pieces,
    weighbridgeSlipNo,
    grossKg,
    tareKg,
    netKg,
    invoiceWeightKg,
    weightVariancePct,
    weightFlag,
    unitCost,
  };
}

export async function postReceipt(input: PostReceiptInput) {
  if (!PO_RECEIVE_ROLES.has(input.role.toUpperCase())) {
    throw new PurchaseOrderError(
      403,
      "FORBIDDEN",
      "Only ADMINISTRATOR or YARD_SUPERVISOR roles may post receipts against a purchase order"
    );
  }
  if (!input.lines.length) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", "At least one receipt line is required");
  }

  const seenPoLines = new Set<string>();
  const normalizedLines = input.lines.map((line) => {
    if (seenPoLines.has(line.poLineId)) {
      throw new PurchaseOrderError(
        400,
        "VALIDATION_ERROR",
        `Duplicate poLineId ${line.poLineId} in the same receipt`
      );
    }
    seenPoLines.add(line.poLineId);
    return normalizeReceiptLine(line);
  });

  // Lock PO lines in deterministic order to prevent deadlocks across concurrent receipts
  normalizedLines.sort((a, b) => a.poLineId.localeCompare(b.poLineId));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existingReceipt = await client.query(
      `SELECT id, po_id
       FROM receipts
       WHERE company_id = $1 AND idempotency_key = $2`,
      [input.companyId, input.idempotencyKey]
    );

    if (existingReceipt.rows.length > 0) {
      const receipt = await fetchReceiptWithLines(
        client,
        input.companyId,
        existingReceipt.rows[0].id as string
      );
      const purchaseOrder = await fetchPurchaseOrderWithLines(
        client,
        input.companyId,
        existingReceipt.rows[0].po_id as string
      );
      await client.query("COMMIT");
      return {
        idempotentReplay: true,
        receipt,
        purchaseOrder,
      };
    }

    const poRes = await client.query(
      `SELECT id, company_id, po_no, site_id, status
       FROM purchase_orders
       WHERE company_id = $1 AND id = $2
       FOR UPDATE`,
      [input.companyId, input.poId]
    );

    if (poRes.rows.length === 0) {
      throw new PurchaseOrderError(404, "NOT_FOUND", "Purchase order not found");
    }

    const po = poRes.rows[0] as {
      id: string;
      company_id: string;
      po_no: string;
      site_id: string;
      status: PoStatus;
    };

    if (po.site_id !== input.siteId) {
      throw new PurchaseOrderError(
        400,
        "SITE_MISMATCH",
        `Receipt siteId (${input.siteId}) does not match purchase order siteId (${po.site_id})`
      );
    }

    if (po.status === "CANCELLED" || po.status === "CLOSED") {
      throw new PurchaseOrderError(
        409,
        "PO_NOT_RECEIVABLE",
        `Cannot receive against purchase order in status ${po.status}`
      );
    }

    const lockedLines = new Map<
      string,
      {
        id: string;
        item_id: string;
        ordered_qty_base: string;
        received_qty_base: string;
        unit_cost: string | null;
      }
    >();

    for (const line of normalizedLines) {
      const lineRes = await client.query(
        `SELECT id, item_id,
                ordered_qty_base::text AS ordered_qty_base,
                received_qty_base::text AS received_qty_base,
                unit_cost::text AS unit_cost
         FROM po_lines
         WHERE company_id = $1 AND po_id = $2 AND id = $3
         FOR UPDATE`,
        [input.companyId, po.id, line.poLineId]
      );

      if (lineRes.rows.length === 0) {
        throw new PurchaseOrderError(
          404,
          "NOT_FOUND",
          `Purchase order line ${line.poLineId} not found`
        );
      }

      const poLine = lineRes.rows[0];
      const orderedMilli = parseMilli(poLine.ordered_qty_base, "ordered_qty_base", false);
      const receivedMilli = parseMilli(poLine.received_qty_base, "received_qty_base", true);
      const openMilli = orderedMilli - receivedMilli;

      if (receivedMilli + line.qtyMilli > orderedMilli) {
        throw new PurchaseOrderError(
          409,
          "OVER_RECEIPT",
          `Over-receipt rejected for PO line ${line.poLineId}: attempted ${line.qtyBase}, only ${formatMilli(openMilli)} open (ordered ${formatMilli(orderedMilli)}, already received ${formatMilli(receivedMilli)})`
        );
      }

      lockedLines.set(line.poLineId, poLine);
    }

    const receiptInsert = await client.query(
      `INSERT INTO receipts (
         company_id, po_id, site_id, received_by, invoice_no, note, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        input.companyId,
        po.id,
        po.site_id,
        input.actorId,
        input.invoiceNo?.trim() || null,
        input.note?.trim() || null,
        input.idempotencyKey,
      ]
    );
    const receiptId = receiptInsert.rows[0].id as string;
    const txnId = crypto.randomUUID();
    const postedMovements: CommittedMovementLike[] = [];

    for (let i = 0; i < normalizedLines.length; i++) {
      const line = normalizedLines[i];
      const poLine = lockedLines.get(line.poLineId)!;
      const effectiveUnitCost = line.unitCost ?? poLine.unit_cost ?? null;

      const movementResult = await postMovementsWithClient(client, {
        companyId: input.companyId,
        actorId: input.actorId,
        idempotencyKey: `po-receipt:${receiptId}:line:${i}`,
        txnId,
        entries: [
          {
            itemId: poLine.item_id,
            siteId: po.site_id,
            locationId: line.locationId,
            grade: "GOOD",
            qtyBase: line.qtyBase,
            pieces: line.pieces,
            weightKg: line.netKg,
            enteredQty: line.enteredQty,
            enteredUnit: line.enteredUnit,
            factorUsed: line.factorUsed,
            movementType: "RECEIPT",
            note: input.note?.trim() || null,
            refType: "receipt",
            refId: receiptId,
            refNo: po.po_no,
            unitCost: effectiveUnitCost,
          },
        ],
      });

      const movementId = movementResult.movements[0].id as string;
      postedMovements.push(...movementResult.movements);

      await client.query(
        `INSERT INTO receipt_lines (
           company_id, receipt_id, po_line_id, item_id, location_id,
           qty_base, entered_qty, entered_unit, factor_used, pieces,
           weighbridge_slip_no, gross_kg, tare_kg, net_kg,
           invoice_weight_kg, weight_variance_pct, weight_flag,
           unit_cost, movement_id
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6::numeric(14, 3), $7::numeric(14, 3), $8, $9::numeric(18, 8), $10::numeric(14, 3),
           $11, $12::numeric(14, 3), $13::numeric(14, 3), $14::numeric(14, 3),
           $15::numeric(14, 3), $16::numeric(8, 4), $17,
           $18::numeric(14, 4), $19
         )`,
        [
          input.companyId,
          receiptId,
          line.poLineId,
          poLine.item_id,
          line.locationId,
          line.qtyBase,
          line.enteredQty,
          line.enteredUnit,
          line.factorUsed,
          line.pieces,
          line.weighbridgeSlipNo,
          line.grossKg,
          line.tareKg,
          line.netKg,
          line.invoiceWeightKg,
          line.weightVariancePct,
          line.weightFlag,
          effectiveUnitCost,
          movementId,
        ]
      );

      await client.query(
        `UPDATE po_lines
         SET received_qty_base = received_qty_base + $3::numeric(14, 3),
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [input.companyId, line.poLineId, line.qtyBase]
      );
    }

    const summaryRes = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE received_qty_base < ordered_qty_base) AS open_lines,
         COUNT(*) FILTER (WHERE received_qty_base > 0) AS received_lines
       FROM po_lines
       WHERE company_id = $1 AND po_id = $2`,
      [input.companyId, po.id]
    );

    const openLines = Number(summaryRes.rows[0].open_lines);
    const receivedLines = Number(summaryRes.rows[0].received_lines);
    const nextStatus: PoStatus =
      openLines === 0 ? "CLOSED" : receivedLines > 0 ? "PARTLY_RECEIVED" : "OPEN";

    await client.query(
      `UPDATE purchase_orders
       SET status = $3, updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [input.companyId, po.id, nextStatus]
    );

    const receipt = await fetchReceiptWithLines(client, input.companyId, receiptId);
    const purchaseOrder = await fetchPurchaseOrderWithLines(client, input.companyId, po.id);

    await client.query("COMMIT");

    if (postedMovements.length > 0) {

      await emitStockUpdatedForMovements(input.companyId, postedMovements, client);

    }
    return {
      idempotentReplay: false,
      receipt,
      purchaseOrder,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getReceipt(companyId: string, receiptId: string) {
  const receipt = await fetchReceiptWithLines(pool, companyId, receiptId);
  if (!receipt) {
    throw new PurchaseOrderError(404, "NOT_FOUND", "Receipt not found");
  }
  return receipt;
}

export async function listReceipts(params: {
  companyId: string;
  poId?: string;
  weightFlag?: boolean;
  limit: number;
}) {
  const conditions: string[] = ["r.company_id = $1"];
  const values: unknown[] = [params.companyId];

  if (params.poId) {
    values.push(params.poId);
    conditions.push(`r.po_id = $${values.length}`);
  }
  if (params.weightFlag !== undefined) {
    values.push(params.weightFlag);
    conditions.push(
      `EXISTS (SELECT 1 FROM receipt_lines rl WHERE rl.company_id = r.company_id AND rl.receipt_id = r.id AND rl.weight_flag = $${values.length})`
    );
  }
  values.push(params.limit);

  const receiptsRes = await pool.query(
    `SELECT r.id, r.company_id, r.po_id, r.site_id, r.received_at,
            r.received_by, r.invoice_no, r.note, r.idempotency_key
     FROM receipts r
     WHERE ${conditions.join(" AND ")}
     ORDER BY r.received_at DESC, r.id DESC
     LIMIT $${values.length}`,
    values
  );

  if (receiptsRes.rows.length === 0) {
    return [];
  }

  const receiptIds = receiptsRes.rows.map((r) => r.id as string);
  const linesRes = await pool.query(
    `SELECT id, company_id, receipt_id, po_line_id, item_id, location_id,
            qty_base::text AS qty_base,
            entered_qty::text AS entered_qty,
            entered_unit,
            factor_used::text AS factor_used,
            pieces::text AS pieces,
            weighbridge_slip_no,
            gross_kg::text AS gross_kg,
            tare_kg::text AS tare_kg,
            net_kg::text AS net_kg,
            invoice_weight_kg::text AS invoice_weight_kg,
            weight_variance_pct::text AS weight_variance_pct,
            weight_flag,
            unit_cost::text AS unit_cost,
            movement_id
     FROM receipt_lines
     WHERE company_id = $1 AND receipt_id = ANY($2::uuid[])
     ORDER BY id ASC`,
    [params.companyId, receiptIds]
  );

  const linesByReceipt = new Map<string, typeof linesRes.rows>();
  for (const line of linesRes.rows) {
    const key = line.receipt_id as string;
    const list = linesByReceipt.get(key) ?? [];
    list.push(line);
    linesByReceipt.set(key, list);
  }

  return receiptsRes.rows.map((receipt) => ({
    ...receipt,
    lines: linesByReceipt.get(receipt.id as string) ?? [],
  }));
}