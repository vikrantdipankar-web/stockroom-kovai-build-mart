import crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";
import {
  LedgerConflictError,
  LedgerNotFoundError,
  LedgerValidationError,
  postMovementsWithClient,
  STOCK_GRADES,
  type StockGrade,
} from "./ledger.service";
import { emitStockUpdatedForMovements } from "./realtime";

export const TRANSFER_STATUSES = ["DRAFT", "DISPATCHED", "RECEIVED"] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

const TRANSIT_SITE_NAME = "__SYSTEM_TRANSIT__";
const TRANSIT_LOCATION_NAME = "__SYSTEM_TRANSIT__";
const DECIMAL_3_RE = /^\d+(?:\.\d{1,3})?$/;

export class TransferError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface TransferLineInput {
  itemId: string;
  sourceLocationId: string;
  destinationLocationId: string;
  qtyBase: string;
  grade: StockGrade;
  pieces?: string | null;
  weightKg?: string | null;
}

export interface CreateTransferInput {
  companyId: string;
  actorId: string;
  transferNo: string;
  fromSiteId: string;
  toSiteId: string;
  lines: TransferLineInput[];
}

function parseMilli(value: string, field: string, allowZero = false): number {
  const trimmed = value.trim();
  if (!DECIMAL_3_RE.test(trimmed)) {
    throw new LedgerValidationError(`${field} must be a non-negative decimal with up to 3 decimals`);
  }
  const [whole, fraction = ""] = trimmed.split(".");
  const milli = Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(milli)) {
    throw new LedgerValidationError(`${field} is out of range`);
  }
  if (!allowZero && milli <= 0) {
    throw new LedgerValidationError(`${field} must be greater than 0`);
  }
  return milli;
}

function formatMilli(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const absolute = Math.abs(milli);
  const whole = Math.floor(absolute / 1000);
  const fraction = String(absolute % 1000).padStart(3, "0");
  return `${sign}${whole}.${fraction}`;
}

function normalizeOptionalQuantity(value: string | null | undefined, field: string) {
  return value == null ? null : formatMilli(parseMilli(value, field, true));
}

function signedQuantity(value: string | null, sign: -1 | 1) {
  if (value === null) return null;
  const milli = parseMilli(value, "quantity", true);
  return formatMilli(milli * sign);
}

function normalizeLines(lines: TransferLineInput[]) {
  if (lines.length === 0) {
    throw new TransferError(400, "VALIDATION_ERROR", "At least one transfer line is required");
  }

  return lines.map((line) => ({
    ...line,
    qtyBase: formatMilli(parseMilli(line.qtyBase, "qtyBase")),
    pieces: normalizeOptionalQuantity(line.pieces, "pieces"),
    weightKg: normalizeOptionalQuantity(line.weightKg, "weightKg"),
  }));
}

async function fetchTransfer(db: PoolClient | typeof pool, companyId: string, transferId: string) {
  const transferResult = await db.query(
    `SELECT id, company_id, transfer_no, from_site_id, to_site_id, status,
            created_by, dispatched_by, dispatched_at, received_by, received_at,
            created_at, updated_at
     FROM transfers
     WHERE company_id = $1 AND id = $2`,
    [companyId, transferId]
  );
  if (transferResult.rows.length === 0) return null;

  const lineResult = await db.query(
    `SELECT tl.id, tl.item_id, tl.source_location_id, tl.destination_location_id,
            tl.grade, tl.qty_base::text AS qty_base,
            tl.received_qty_base::text AS received_qty_base,
            CASE WHEN t.status = 'DISPATCHED'
              THEN (tl.qty_base - tl.received_qty_base)::numeric(14, 3)::text
              ELSE '0.000'
            END AS in_transit_qty_base,
            tl.pieces::text AS pieces, tl.weight_kg::text AS weight_kg
     FROM transfer_lines tl
     JOIN transfers t
       ON t.company_id = tl.company_id AND t.id = tl.transfer_id
     WHERE tl.company_id = $1 AND tl.transfer_id = $2
     ORDER BY tl.created_at, tl.id`,
    [companyId, transferId]
  );

  return {
    ...transferResult.rows[0],
    lines: lineResult.rows,
  };
}

async function getTransitLocation(db: PoolClient, companyId: string) {
  const siteResult = await db.query(
    `INSERT INTO sites (company_id, name)
     VALUES ($1, $2)
     ON CONFLICT (company_id, name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [companyId, TRANSIT_SITE_NAME]
  );
  const siteId = siteResult.rows[0].id as string;

  const locationResult = await db.query(
    `INSERT INTO locations (company_id, site_id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (company_id, site_id, name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [companyId, siteId, TRANSIT_LOCATION_NAME]
  );

  return {
    siteId,
    locationId: locationResult.rows[0].id as string,
  };
}

export async function createTransfer(input: CreateTransferInput) {
  const lines = normalizeLines(input.lines);
  if (input.fromSiteId === input.toSiteId) {
    throw new TransferError(400, "INVALID_SITES", "Transfer source and destination sites must differ");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const siteResult = await client.query(
      `SELECT id FROM sites
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [input.companyId, [input.fromSiteId, input.toSiteId]]
    );
    if (siteResult.rows.length !== 2) {
      throw new LedgerNotFoundError("Transfer source or destination site not found for this company");
    }

    const locationIds = [...new Set(lines.flatMap((line) => [
      line.sourceLocationId,
      line.destinationLocationId,
    ]))];
    const locationResult = await client.query(
      `SELECT id, site_id FROM locations
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [input.companyId, locationIds]
    );
    const locations = new Map<string, string>(
      locationResult.rows.map((row: { id: string; site_id: string }) => [row.id, row.site_id])
    );
    for (const line of lines) {
      if (locations.get(line.sourceLocationId) !== input.fromSiteId) {
        throw new TransferError(400, "INVALID_SOURCE_LOCATION", "Source location must belong to the source site");
      }
      if (locations.get(line.destinationLocationId) !== input.toSiteId) {
        throw new TransferError(
          400,
          "INVALID_DESTINATION_LOCATION",
          "Destination location must belong to the destination site"
        );
      }
    }

    const itemIds = [...new Set(lines.map((line) => line.itemId))];
    const itemResult = await client.query(
      `SELECT id FROM item_variants
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [input.companyId, itemIds]
    );
    if (itemResult.rows.length !== itemIds.length) {
      throw new LedgerNotFoundError("One or more transfer items were not found for this company");
    }

    const transferResult = await client.query(
      `INSERT INTO transfers (company_id, transfer_no, from_site_id, to_site_id, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [input.companyId, input.transferNo, input.fromSiteId, input.toSiteId, input.actorId]
    );
    const transferId = transferResult.rows[0].id as string;

    for (const line of lines) {
      await client.query(
        `INSERT INTO transfer_lines (
           company_id, transfer_id, item_id, source_location_id, destination_location_id,
           grade, qty_base, pieces, weight_kg
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::numeric(14, 3), $8::numeric(14, 3), $9::numeric(14, 3))`,
        [
          input.companyId,
          transferId,
          line.itemId,
          line.sourceLocationId,
          line.destinationLocationId,
          line.grade,
          line.qtyBase,
          line.pieces,
          line.weightKg,
        ]
      );
    }

    const transfer = await fetchTransfer(client, input.companyId, transferId);
    await client.query("COMMIT");
    return transfer;
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "23505") {
      throw new TransferError(409, "TRANSFER_NUMBER_EXISTS", "Transfer number already exists for this company");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getTransfer(companyId: string, transferId: string) {
  const transfer = await fetchTransfer(pool, companyId, transferId);
  if (!transfer) throw new LedgerNotFoundError("Transfer not found");
  return transfer;
}

async function loadTransferForUpdate(client: PoolClient, companyId: string, transferId: string) {
  const result = await client.query(
    `SELECT id, company_id, transfer_no, from_site_id, to_site_id, status
     FROM transfers
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [companyId, transferId]
  );
  if (result.rows.length === 0) throw new LedgerNotFoundError("Transfer not found");
  return result.rows[0] as {
    id: string;
    company_id: string;
    transfer_no: string;
    from_site_id: string;
    to_site_id: string;
    status: TransferStatus;
  };
}

async function loadTransferLines(client: PoolClient, companyId: string, transferId: string) {
  const result = await client.query(
    `SELECT id, item_id, source_location_id, destination_location_id,
            grade, qty_base::text AS qty_base,
            pieces::text AS pieces, weight_kg::text AS weight_kg
     FROM transfer_lines
     WHERE company_id = $1 AND transfer_id = $2
     ORDER BY id
     FOR UPDATE`,
    [companyId, transferId]
  );
  if (result.rows.length === 0) {
    throw new TransferError(409, "TRANSFER_HAS_NO_LINES", "Transfer has no lines to process");
  }
  return result.rows as {
    id: string;
    item_id: string;
    source_location_id: string;
    destination_location_id: string;
    grade: StockGrade;
    qty_base: string;
    pieces: string | null;
    weight_kg: string | null;
  }[];
}

export async function dispatchTransfer(companyId: string, actorId: string, transferId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const transfer = await loadTransferForUpdate(client, companyId, transferId);
    if (transfer.status !== "DRAFT") {
      throw new TransferError(
        409,
        "INVALID_TRANSFER_TRANSITION",
        `Cannot dispatch transfer in status ${transfer.status}`
      );
    }

    const lines = await loadTransferLines(client, companyId, transferId);
    const transit = await getTransitLocation(client, companyId);
    const entries = lines.flatMap((line) => {
      const qtyMilli = parseMilli(line.qty_base, "qtyBase");
      const qty = formatMilli(qtyMilli);
      return [
        {
          itemId: line.item_id,
          siteId: transfer.from_site_id,
          locationId: line.source_location_id,
          grade: line.grade,
          qtyBase: formatMilli(-qtyMilli),
          pieces: signedQuantity(line.pieces, -1),
          weightKg: signedQuantity(line.weight_kg, -1),
          movementType: "DISPATCH_OUT" as const,
          refType: "transfer",
          refId: transfer.id,
          refNo: transfer.transfer_no,
        },
        {
          itemId: line.item_id,
          siteId: transit.siteId,
          locationId: transit.locationId,
          grade: line.grade,
          qtyBase: qty,
          pieces: line.pieces,
          weightKg: line.weight_kg,
          movementType: "TRANSIT_IN" as const,
          refType: "transfer",
          refId: transfer.id,
          refNo: transfer.transfer_no,
        },
      ];
    });

    const dispatchMovements = await postMovementsWithClient(client, {
      companyId,
      actorId,
      idempotencyKey: `transfer:${transfer.id}:dispatch`,
      entries,
    });

    await client.query(
      `UPDATE transfers
       SET status = 'DISPATCHED', dispatched_by = $3, dispatched_at = NOW(), updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [companyId, transfer.id, actorId]
    );
    const updated = await fetchTransfer(client, companyId, transfer.id);
    await client.query("COMMIT");
    if (!dispatchMovements.idempotentReplay && dispatchMovements.movements.length > 0) {
      await emitStockUpdatedForMovements(companyId, dispatchMovements.movements, client);
    }
    return updated;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function receiveTransfer(companyId: string, actorId: string, transferId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const transfer = await loadTransferForUpdate(client, companyId, transferId);
    if (transfer.status !== "DISPATCHED") {
      throw new TransferError(
        409,
        "TRANSFER_NOT_DISPATCHED",
        `Cannot receive transfer in status ${transfer.status}`
      );
    }

    const lines = await loadTransferLines(client, companyId, transferId);
    const transit = await getTransitLocation(client, companyId);
    const entries = lines.flatMap((line) => {
      const qtyMilli = parseMilli(line.qty_base, "qtyBase");
      const qty = formatMilli(qtyMilli);
      return [
        {
          itemId: line.item_id,
          siteId: transit.siteId,
          locationId: transit.locationId,
          grade: line.grade,
          qtyBase: formatMilli(-qtyMilli),
          pieces: signedQuantity(line.pieces, -1),
          weightKg: signedQuantity(line.weight_kg, -1),
          movementType: "TRANSIT_OUT" as const,
          refType: "transfer",
          refId: transfer.id,
          refNo: transfer.transfer_no,
        },
        {
          itemId: line.item_id,
          siteId: transfer.to_site_id,
          locationId: line.destination_location_id,
          grade: line.grade,
          qtyBase: qty,
          pieces: line.pieces,
          weightKg: line.weight_kg,
          movementType: "TRANSFER_IN" as const,
          refType: "transfer",
          refId: transfer.id,
          refNo: transfer.transfer_no,
        },
      ];
    });

    const receiveMovements = await postMovementsWithClient(client, {
      companyId,
      actorId,
      idempotencyKey: `transfer:${transfer.id}:receive`,
      entries,
    });

    await client.query(
      `UPDATE transfer_lines
       SET received_qty_base = qty_base
       WHERE company_id = $1 AND transfer_id = $2`,
      [companyId, transfer.id]
    );
    await client.query(
      `UPDATE transfers
       SET status = 'RECEIVED', received_by = $3, received_at = NOW(), updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [companyId, transfer.id, actorId]
    );
    const updated = await fetchTransfer(client, companyId, transfer.id);
    await client.query("COMMIT");
    if (!receiveMovements.idempotentReplay && receiveMovements.movements.length > 0) {
      await emitStockUpdatedForMovements(companyId, receiveMovements.movements, client);
    }
    return updated;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
