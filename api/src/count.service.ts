import crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { emitStockUpdatedForMovements, type CommittedMovementLike } from "./realtime";
import {
  postMovementsWithClient,
  REASON_CODES,
  STOCK_GRADES,
  type ReasonCode,
  type StockGrade,
} from "./ledger.service";

export const COUNT_SCOPE_TYPES = ["RACK", "ITEM_GROUP"] as const;
export type CountScopeType = (typeof COUNT_SCOPE_TYPES)[number];

export const COUNT_STATUSES = [
  "COUNTING",
  "SUBMITTED",
  "PENDING_APPROVAL",
  "COMPLETED",
] as const;
export type CountStatus = (typeof COUNT_STATUSES)[number];

export const COUNT_LINE_STATUSES = [
  "COUNTING",
  "SUBMITTED",
  "WITHIN_LIMIT",
  "ABOVE_LIMIT",
  "APPROVED",
  "REJECTED",
  "ADJUSTED",
  "NO_DIFFERENCE",
] as const;
export type CountLineStatus = (typeof COUNT_LINE_STATUSES)[number];

const COUNT_CREATE_ROLES = new Set([
  "ADMINISTRATOR",
  "YARD_SUPERVISOR",
  "SHOWROOM_MANAGER",
  "SHOWROOM_STAFF",
]);
const COUNT_APPROVER_ROLES = new Set([
  "ADMINISTRATOR",
  "YARD_SUPERVISOR",
  "SHOWROOM_MANAGER",
]);
const VALID_REASON_CODES = new Set<string>(REASON_CODES);
const VALID_GRADES = new Set<string>(STOCK_GRADES);

const NON_NEGATIVE_DECIMAL_3_RE = /^\d+(?:\.\d{1,3})?$/;
const MAX_QTY_MILLI = 99_999_999_999_999n; // fits NUMERIC(14, 3)
const MAX_PCT_SCALED_4 = 99_999_999_999_999n; // fits NUMERIC(14, 4)

export class CountError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CountViewer {
  companyId: string;
  actorId: string;
  role: string;
}

export interface CreateCountLineInput {
  itemId: string;
  locationId: string;
  grade?: StockGrade;
  countedQtyBase?: string;
  reasonCode?: ReasonCode | null;
  note?: string | null;
}

export interface CreateCountInput extends CountViewer {
  countNo?: string;
  siteId: string;
  scopeType: CountScopeType;
  scopeRef: string;
  note?: string | null;
  idempotencyKey?: string;
  lines: CreateCountLineInput[];
}

export interface SubmitCountLineInput {
  lineId?: string;
  itemId?: string;
  locationId?: string;
  grade?: StockGrade;
  countedQtyBase: string;
  reasonCode?: ReasonCode | null;
  note?: string | null;
}

export interface SubmitCountInput extends CountViewer {
  countId: string;
  lines: SubmitCountLineInput[];
}

export interface DecideCountInput extends CountViewer {
  countId: string;
  lineId?: string;
  lineIds?: string[];
  reasonCode?: ReasonCode | null;
  note?: string | null;
  decisionNote?: string | null;
  idempotencyKey?: string;
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

interface CountRow {
  id: string;
  company_id: string;
  count_no: string;
  site_id: string;
  scope_type: CountScopeType;
  scope_ref: string;
  status: CountStatus;
  started_by: string;
  started_at: Date | string;
  submitted_by: string | null;
  submitted_at: Date | string | null;
  completed_at: Date | string | null;
  note: string | null;
  idempotency_key: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CountLineRow {
  id: string;
  company_id: string;
  count_id: string;
  item_id: string;
  location_id: string;
  grade: StockGrade;
  counted_qty_base: string | null;
  expected_qty_base: string | null;
  difference_qty: string | null;
  difference_pct: string | null;
  balance_at_decision: string | null;
  current_balance_qty_base?: string;
  status: CountLineStatus;
  reason_code: ReasonCode | null;
  note: string | null;
  submitted_by: string | null;
  submitted_at: Date | string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  rejected_by: string | null;
  rejected_at: Date | string | null;
  decision_note: string | null;
  decision_idempotency_key: string | null;
  adjustment_movement_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function normalizeRole(role: string): string {
  return role.trim().toUpperCase();
}

function isShowroomRole(role: string): boolean {
  return normalizeRole(role).startsWith("SHOWROOM");
}

function formatMilli(milli: bigint): string {
  const negative = milli < 0n;
  const abs = negative ? -milli : milli;
  const intPart = abs / 1000n;
  const fracPart = (abs % 1000n).toString().padStart(3, "0");
  return `${negative ? "-" : ""}${intPart.toString()}.${fracPart}`;
}

function formatScaled4(scaled: bigint): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const intPart = abs / 10000n;
  const fracPart = (abs % 10000n).toString().padStart(4, "0");
  return `${negative ? "-" : ""}${intPart.toString()}.${fracPart}`;
}

function parseNonNegativeDecimal3(value: string, field: string): { text: string; milli: bigint } {
  const trimmed = value.trim();
  if (!NON_NEGATIVE_DECIMAL_3_RE.test(trimmed)) {
    throw new CountError(
      400,
      "VALIDATION_ERROR",
      `${field} must be a non-negative decimal with up to 3 decimal places`
    );
  }
  const [intPart, fracPart = ""] = trimmed.split(".");
  const milli = BigInt(intPart) * 1000n + BigInt(fracPart.padEnd(3, "0"));
  if (milli > MAX_QTY_MILLI) {
    throw new CountError(400, "VALIDATION_ERROR", `${field} is out of range`);
  }
  return { text: formatMilli(milli), milli };
}

function parseSignedDecimal3ToMilli(value: string): bigint {
  const trimmed = value.trim();
  const negative = trimmed.startsWith("-");
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart, fracPart = ""] = unsigned.split(".");
  const mag = BigInt(intPart) * 1000n + BigInt(fracPart.padEnd(3, "0"));
  return negative ? -mag : mag;
}

function assertReasonAndNote(
  reasonCode: string | null | undefined,
  note: string | null | undefined,
  required: boolean
): { reasonCode: ReasonCode | null; note: string | null } {
  const trimmedNote = note?.trim() ? note.trim() : null;
  if (reasonCode === undefined || reasonCode === null || reasonCode.trim() === "") {
    if (required) {
      throw new CountError(
        400,
        "VALIDATION_ERROR",
        "reasonCode is required to approve a count adjustment"
      );
    }
    return { reasonCode: null, note: trimmedNote };
  }
  const normalizedReason = reasonCode.trim();
  if (!VALID_REASON_CODES.has(normalizedReason)) {
    throw new CountError(
      400,
      "VALIDATION_ERROR",
      `reasonCode must be one of: ${REASON_CODES.join(", ")}`
    );
  }
  if (normalizedReason === "other" && !trimmedNote) {
    throw new CountError(400, "VALIDATION_ERROR", "note is required when reasonCode is 'other'");
  }
  return { reasonCode: normalizedReason as ReasonCode, note: trimmedNote };
}

function evaluateVariance(countedMilli: bigint, expectedMilli: bigint): {
  diffMilli: bigint;
  diffQty: string;
  diffPct: string | null;
  status: "NO_DIFFERENCE" | "WITHIN_LIMIT" | "ABOVE_LIMIT";
} {
  const diffMilli = countedMilli - expectedMilli;
  if (diffMilli === 0n) {
    return {
      diffMilli,
      diffQty: "0.000",
      diffPct: "0.0000",
      status: "NO_DIFFERENCE",
    };
  }
  if (expectedMilli === 0n) {
    return {
      diffMilli,
      diffQty: formatMilli(diffMilli),
      diffPct: null,
      status: "ABOVE_LIMIT",
    };
  }

  const absDiff = diffMilli < 0n ? -diffMilli : diffMilli;
  // |counted - expected| / expected <= 0.5%  <=>  |diff| * 200 <= expected
  const withinLimit = absDiff * 200n <= expectedMilli;
  const absPctScaled = (absDiff * 1_000_000n + expectedMilli / 2n) / expectedMilli;
  const diffPct =
    absPctScaled > MAX_PCT_SCALED_4
      ? null
      : formatScaled4(diffMilli < 0n ? -absPctScaled : absPctScaled);

  return {
    diffMilli,
    diffQty: formatMilli(diffMilli),
    diffPct,
    status: withinLimit ? "WITHIN_LIMIT" : "ABOVE_LIMIT",
  };
}

function canViewerSeeExpected(line: CountLineRow, viewer: CountViewer): boolean {
  const role = normalizeRole(viewer.role);
  if (!COUNT_APPROVER_ROLES.has(role)) {
    return false;
  }
  if (line.status === "COUNTING" || line.status === "SUBMITTED") {
    return false;
  }
  if (
    (line.status === "WITHIN_LIMIT" || line.status === "ABOVE_LIMIT") &&
    line.submitted_by === viewer.actorId
  ) {
    return false;
  }
  return true;
}

function sanitizeCountLine(line: CountLineRow, viewer: CountViewer) {
  const base = {
    id: line.id,
    company_id: line.company_id,
    count_id: line.count_id,
    item_id: line.item_id,
    location_id: line.location_id,
    grade: line.grade,
    counted_qty_base: line.counted_qty_base,
    status: line.status,
    reason_code: line.reason_code,
    note: line.note,
    submitted_by: line.submitted_by,
    submitted_at: line.submitted_at,
    approved_by: line.approved_by,
    approved_at: line.approved_at,
    rejected_by: line.rejected_by,
    rejected_at: line.rejected_at,
    decision_note: line.decision_note,
    adjustment_movement_id: line.adjustment_movement_id,
    created_at: line.created_at,
    updated_at: line.updated_at,
  };

  if (!canViewerSeeExpected(line, viewer)) {
    return base;
  }

  return {
    ...base,
    expected_qty_base: line.expected_qty_base,
    difference_qty: line.difference_qty,
    difference_pct: line.difference_pct,
    balance_at_decision: line.balance_at_decision,
    ...(line.current_balance_qty_base !== undefined
      ? { current_balance_qty_base: line.current_balance_qty_base }
      : {}),
  };
}

async function readCurrentBalance(
  db: Queryable,
  companyId: string,
  siteId: string,
  itemId: string,
  locationId: string,
  grade: StockGrade
): Promise<{ text: string; milli: bigint }> {
  const res = await db.query(
    `SELECT qty_base::numeric(14, 3)::text AS qty_base
     FROM stock_balances
     WHERE company_id = $1
       AND item_id = $2
       AND site_id = $3
       AND location_id = $4
       AND grade = $5`,
    [companyId, itemId, siteId, locationId, grade]
  );
  const text = res.rowCount ? (res.rows[0].qty_base as string) : "0.000";
  return { text, milli: parseSignedDecimal3ToMilli(text) };
}

async function fetchCountWithLines(
  db: Queryable,
  viewer: CountViewer,
  countId: string
) {
  const countRes = await db.query(
    `SELECT * FROM counts WHERE company_id = $1 AND id = $2`,
    [viewer.companyId, countId]
  );
  if (countRes.rowCount === 0) {
    return null;
  }
  const countRow = countRes.rows[0] as CountRow;

  const linesRes = await db.query(
    `SELECT cl.*,
            COALESCE(sb.qty_base, 0)::numeric(14, 3)::text AS current_balance_qty_base
     FROM count_lines cl
     LEFT JOIN stock_balances sb
       ON sb.company_id = cl.company_id
      AND sb.item_id = cl.item_id
      AND sb.site_id = $3
      AND sb.location_id = cl.location_id
      AND sb.grade = cl.grade
     WHERE cl.company_id = $1 AND cl.count_id = $2
     ORDER BY cl.created_at ASC, cl.id ASC`,
    [viewer.companyId, countId, countRow.site_id]
  );

  const lineRows = linesRes.rows as CountLineRow[];
  const visibleRows = isShowroomRole(viewer.role)
    ? lineRows.filter((row) => row.grade === "GOOD")
    : lineRows;

  return {
    ...countRow,
    lines: visibleRows.map((row) => sanitizeCountLine(row, viewer)),
  };
}

async function recomputeCountStatus(
  client: PoolClient,
  companyId: string,
  countId: string
): Promise<CountStatus> {
  const res = await client.query<{ status: CountLineStatus }>(
    `SELECT status FROM count_lines WHERE company_id = $1 AND count_id = $2`,
    [companyId, countId]
  );
  const statuses = res.rows.map((r) => r.status);
  let nextStatus: CountStatus = "COMPLETED";
  if (statuses.includes("COUNTING")) {
    nextStatus = "COUNTING";
  } else if (statuses.includes("SUBMITTED")) {
    nextStatus = "SUBMITTED";
  } else if (statuses.includes("WITHIN_LIMIT") || statuses.includes("ABOVE_LIMIT")) {
    nextStatus = "PENDING_APPROVAL";
  }

  await client.query(
    `UPDATE counts
     SET status = $3,
         completed_at = CASE WHEN $3 = 'COMPLETED' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
         updated_at = NOW()
     WHERE company_id = $1 AND id = $2`,
    [companyId, countId, nextStatus]
  );
  return nextStatus;
}

export async function createCount(input: CreateCountInput) {
  const role = normalizeRole(input.role);
  if (!COUNT_CREATE_ROLES.has(role)) {
    throw new CountError(
      403,
      "FORBIDDEN",
      "Only ADMINISTRATOR, YARD_SUPERVISOR, SHOWROOM_MANAGER, or SHOWROOM_STAFF roles may open or enter counts"
    );
  }
  if (!input.lines.length) {
    throw new CountError(400, "VALIDATION_ERROR", "At least one count line is required");
  }
  const scopeRef = input.scopeRef.trim();
  if (!scopeRef) {
    throw new CountError(400, "VALIDATION_ERROR", "scopeRef is required");
  }

  const seenKeys = new Set<string>();
  const preparedLines = input.lines.map((line, index) => {
    const grade = (line.grade ?? "GOOD") as StockGrade;
    if (!VALID_GRADES.has(grade)) {
      throw new CountError(400, "VALIDATION_ERROR", `Invalid grade on line ${index + 1}`);
    }
    if (isShowroomRole(role) && grade !== "GOOD") {
      throw new CountError(
        403,
        "FORBIDDEN",
        "Showroom roles may only count GOOD grade stock"
      );
    }
    const lineKey = `${line.itemId}:${line.locationId}:${grade}`;
    if (seenKeys.has(lineKey)) {
      throw new CountError(
        400,
        "VALIDATION_ERROR",
        `Duplicate count line for item ${line.itemId} at location ${line.locationId} (${grade})`
      );
    }
    seenKeys.add(lineKey);

    const counted =
      line.countedQtyBase !== undefined
        ? parseNonNegativeDecimal3(line.countedQtyBase, `lines[${index}].countedQtyBase`)
        : null;
    const reasonAndNote = assertReasonAndNote(line.reasonCode, line.note, false);

    return {
      itemId: line.itemId,
      locationId: line.locationId,
      grade,
      counted,
      reasonCode: reasonAndNote.reasonCode,
      note: reasonAndNote.note,
    };
  });

  const countNo = input.countNo?.trim() || `CNT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const idempotencyKey = input.idempotencyKey?.trim() || `cnt-open-${crypto.randomUUID()}`;
  const countNote = input.note?.trim() ? input.note.trim() : null;
  const hasAnyCounted = preparedLines.some((line) => line.counted !== null);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query<{ id: string }>(
      `SELECT id FROM counts WHERE company_id = $1 AND idempotency_key = $2`,
      [input.companyId, idempotencyKey]
    );
    if ((existing.rowCount ?? 0) > 0) {
      const replay = await fetchCountWithLines(client, input, existing.rows[0].id);
      await client.query("COMMIT");
      return { idempotentReplay: true, count: replay };
    }

    const insertedCount = await client.query<{ id: string }>(
      `INSERT INTO counts (
         company_id, count_no, site_id, scope_type, scope_ref, status,
         started_by, submitted_by, submitted_at, note, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, 'COUNTING', $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        input.companyId,
        countNo,
        input.siteId,
        input.scopeType,
        scopeRef,
        input.actorId,
        hasAnyCounted ? input.actorId : null,
        hasAnyCounted ? new Date() : null,
        countNote,
        idempotencyKey,
      ]
    );
    const countId = insertedCount.rows[0].id;

    for (const line of preparedLines) {
      if (line.counted === null) {
        await client.query(
          `INSERT INTO count_lines (
             company_id, count_id, item_id, location_id, grade,
             status, reason_code, note
           )
           VALUES ($1, $2, $3, $4, $5, 'COUNTING', $6, $7)`,
          [
            input.companyId,
            countId,
            line.itemId,
            line.locationId,
            line.grade,
            line.reasonCode,
            line.note,
          ]
        );
      } else {
        // Read expected balance without locking stock (selling continues during counts, BRD R26)
        const expected = await readCurrentBalance(
          client,
          input.companyId,
          input.siteId,
          line.itemId,
          line.locationId,
          line.grade
        );
        const variance = evaluateVariance(line.counted.milli, expected.milli);

        await client.query(
          `INSERT INTO count_lines (
             company_id, count_id, item_id, location_id, grade,
             counted_qty_base, expected_qty_base, difference_qty, difference_pct,
             status, reason_code, note, submitted_by, submitted_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())`,
          [
            input.companyId,
            countId,
            line.itemId,
            line.locationId,
            line.grade,
            line.counted.text,
            expected.text,
            variance.diffQty,
            variance.diffPct,
            variance.status,
            line.reasonCode,
            line.note,
            input.actorId,
          ]
        );
      }
    }

    await recomputeCountStatus(client, input.companyId, countId);
    const created = await fetchCountWithLines(client, input, countId);
    await client.query("COMMIT");
    return { idempotentReplay: false, count: created };
  } catch (err: unknown) {
    await client.query("ROLLBACK").catch(() => {});
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === "23505" && pgErr.constraint?.includes("count_no")) {
      throw new CountError(
        409,
        "DUPLICATE_COUNT_NO",
        `Count number ${countNo} already exists for this company`
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function getCount(viewer: CountViewer, countId: string) {
  const count = await fetchCountWithLines(pool, viewer, countId);
  if (!count) {
    throw new CountError(404, "NOT_FOUND", "Count not found");
  }
  return count;
}

export async function listCounts(params: CountViewer & {
  siteId?: string;
  status?: CountStatus;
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

  const countRows = await pool.query<CountRow>(
    `SELECT *
     FROM counts
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT $${values.length}`,
    values
  );

  const results = [];
  for (const row of countRows.rows) {
    const detailed = await fetchCountWithLines(pool, params, row.id);
    if (!detailed) continue;
    if (isShowroomRole(params.role) && detailed.lines.length === 0) continue;
    results.push(detailed);
  }
  return results;
}

export async function submitCount(input: SubmitCountInput) {
  const role = normalizeRole(input.role);
  if (!COUNT_CREATE_ROLES.has(role)) {
    throw new CountError(
      403,
      "FORBIDDEN",
      "Only ADMINISTRATOR, YARD_SUPERVISOR, SHOWROOM_MANAGER, or SHOWROOM_STAFF roles may submit counts"
    );
  }
  if (!input.lines.length) {
    throw new CountError(400, "VALIDATION_ERROR", "At least one count line is required");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const countRes = await client.query<CountRow>(
      `SELECT * FROM counts WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [input.companyId, input.countId]
    );
    if (countRes.rowCount === 0) {
      throw new CountError(404, "NOT_FOUND", "Count not found");
    }
    const countRow = countRes.rows[0];

    const lineRowsRes = await client.query<CountLineRow>(
      `SELECT * FROM count_lines WHERE company_id = $1 AND count_id = $2 ORDER BY id ASC FOR UPDATE`,
      [input.companyId, input.countId]
    );
    const byId = new Map(lineRowsRes.rows.map((r) => [r.id, r]));
    const byKey = new Map(
      lineRowsRes.rows.map((r) => [`${r.item_id}:${r.location_id}:${r.grade}`, r])
    );

    const touchedLineIds = new Set<string>();

    for (let i = 0; i < input.lines.length; i++) {
      const entry = input.lines[i];
      let target: CountLineRow | undefined;

      if (entry.lineId) {
        target = byId.get(entry.lineId);
      } else if (entry.itemId && entry.locationId) {
        const grade = entry.grade ?? "GOOD";
        target = byKey.get(`${entry.itemId}:${entry.locationId}:${grade}`);
      } else {
        throw new CountError(
          400,
          "VALIDATION_ERROR",
          `lines[${i}] must specify lineId or (itemId and locationId)`
        );
      }

      if (!target) {
        throw new CountError(404, "NOT_FOUND", `Count line not found for lines[${i}]`);
      }
      if (isShowroomRole(role) && target.grade !== "GOOD") {
        throw new CountError(
          403,
          "FORBIDDEN",
          "Showroom roles may only submit GOOD grade count lines"
        );
      }
      if (touchedLineIds.has(target.id)) {
        throw new CountError(
          400,
          "VALIDATION_ERROR",
          `Duplicate submission entry for count line ${target.id}`
        );
      }
      if (target.status !== "COUNTING") {
        throw new CountError(
          409,
          "INVALID_STATE",
          `Count line ${target.id} cannot be submitted from status ${target.status}`
        );
      }
      touchedLineIds.add(target.id);

      const counted = parseNonNegativeDecimal3(
        entry.countedQtyBase,
        `lines[${i}].countedQtyBase`
      );
      const effectiveReason = entry.reasonCode !== undefined ? entry.reasonCode : target.reason_code;
      const effectiveNote = entry.note !== undefined ? entry.note : target.note;
      const reasonAndNote = assertReasonAndNote(effectiveReason, effectiveNote, false);

      // Read expected balance without locking stock (BRD R26)
      const expected = await readCurrentBalance(
        client,
        input.companyId,
        countRow.site_id,
        target.item_id,
        target.location_id,
        target.grade
      );
      const variance = evaluateVariance(counted.milli, expected.milli);

      await client.query(
        `UPDATE count_lines
         SET counted_qty_base = $3,
             expected_qty_base = $4,
             difference_qty = $5,
             difference_pct = $6,
             status = $7,
             reason_code = $8,
             note = $9,
             submitted_by = $10,
             submitted_at = NOW(),
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [
          input.companyId,
          target.id,
          counted.text,
          expected.text,
          variance.diffQty,
          variance.diffPct,
          variance.status,
          reasonAndNote.reasonCode,
          reasonAndNote.note,
          input.actorId,
        ]
      );
    }

    await client.query(
      `UPDATE counts
       SET submitted_by = $3,
           submitted_at = NOW(),
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [input.companyId, input.countId, input.actorId]
    );

    await recomputeCountStatus(client, input.companyId, input.countId);
    const updated = await fetchCountWithLines(client, input, input.countId);
    await client.query("COMMIT");
    return updated;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function decideCount(input: DecideCountInput, action: "APPROVE" | "REJECT") {
  const role = normalizeRole(input.role);
  if (!COUNT_APPROVER_ROLES.has(role)) {
    throw new CountError(
      403,
      "FORBIDDEN",
      "Only ADMINISTRATOR, YARD_SUPERVISOR, or SHOWROOM_MANAGER roles may approve or reject counts"
    );
  }

  const baseIdempotencyKey =
    input.idempotencyKey?.trim() ||
    `cnt-${action.toLowerCase()}-${crypto.randomUUID()}`;
  const decisionNote = input.decisionNote?.trim() ? input.decisionNote.trim() : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const countRes = await client.query<CountRow>(
      `SELECT * FROM counts WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [input.companyId, input.countId]
    );
    if (countRes.rowCount === 0) {
      throw new CountError(404, "NOT_FOUND", "Count not found");
    }
    const countRow = countRes.rows[0];

    if (input.idempotencyKey?.trim()) {
      const replayCheck = await client.query<{ id: string }>(
        `SELECT id
         FROM count_lines
         WHERE company_id = $1
           AND count_id = $2
           AND (
             decision_idempotency_key = $3
             OR starts_with(decision_idempotency_key, $3 || '#')
           )`,
        [input.companyId, input.countId, baseIdempotencyKey]
      );
      if ((replayCheck.rowCount ?? 0) > 0) {
        const count = await fetchCountWithLines(client, input, input.countId);
        await client.query("COMMIT");
        return { idempotentReplay: true, count, movements: [] };
      }
    }

    const lineRowsRes = await client.query<CountLineRow>(
      `SELECT * FROM count_lines WHERE company_id = $1 AND count_id = $2 ORDER BY id ASC FOR UPDATE`,
      [input.companyId, input.countId]
    );

    const requestedIds = new Set<string>();
    if (input.lineId) requestedIds.add(input.lineId);
    if (input.lineIds) {
      for (const id of input.lineIds) requestedIds.add(id);
    }

    let targets: CountLineRow[];
    if (requestedIds.size > 0) {
      targets = lineRowsRes.rows.filter((row) => requestedIds.has(row.id));
      if (targets.length !== requestedIds.size) {
        throw new CountError(404, "NOT_FOUND", "One or more specified count lines were not found");
      }
      for (const line of targets) {
        if (line.status !== "WITHIN_LIMIT" && line.status !== "ABOVE_LIMIT") {
          throw new CountError(
            409,
            "INVALID_STATE",
            `Count line ${line.id} cannot be ${action.toLowerCase()}d from status ${line.status}`
          );
        }
      }
    } else {
      targets = lineRowsRes.rows.filter(
        (row) => row.status === "WITHIN_LIMIT" || row.status === "ABOVE_LIMIT"
      );
      if (targets.length === 0) {
        throw new CountError(
          409,
          "INVALID_STATE",
          `Count has no pending lines awaiting approval (current status: ${countRow.status})`
        );
      }
    }

    const insertedMovements: CommittedMovementLike[] = [];

    for (let idx = 0; idx < targets.length; idx++) {
      const line = targets[idx];
      if (isShowroomRole(role) && line.grade !== "GOOD") {
        throw new CountError(
          403,
          "FORBIDDEN",
          "Showroom roles may only approve or reject GOOD grade stock adjustments"
        );
      }
      // Decision D9: counter may not approve or reject their own count
      if (line.submitted_by === input.actorId) {
        throw new CountError(
          403,
          "SELF_APPROVAL_NOT_ALLOWED",
          "You cannot approve or reject a count line that you submitted"
        );
      }
      // BRD Rule 6 / Acc 9 / T12: above 0.5% (or expected = 0) requires ADMINISTRATOR
      if (line.status === "ABOVE_LIMIT" && role !== "ADMINISTRATOR") {
        throw new CountError(
          403,
          "APPROVAL_LIMIT_EXCEEDED",
          `Count line ${line.id} variance exceeds 0.5% (or expected balance was zero); ADMINISTRATOR approval is required`
        );
      }

      const currentBalance = await readCurrentBalance(
        client,
        input.companyId,
        countRow.site_id,
        line.item_id,
        line.location_id,
        line.grade
      );
      const lineIdemKey = idx === 0 ? baseIdempotencyKey : `${baseIdempotencyKey}#${line.id}`;

      if (action === "REJECT") {
        await client.query(
          `UPDATE count_lines
           SET status = 'REJECTED',
               balance_at_decision = $3,
               rejected_by = $4,
               rejected_at = NOW(),
               decision_note = $5,
               decision_idempotency_key = $6,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2`,
          [
            input.companyId,
            line.id,
            currentBalance.text,
            input.actorId,
            decisionNote ?? input.note?.trim() ?? null,
            lineIdemKey,
          ]
        );
        continue;
      }

      const effectiveReason = input.reasonCode !== undefined ? input.reasonCode : line.reason_code;
      const effectiveNote = input.note !== undefined ? input.note : line.note;
      const reasonAndNote = assertReasonAndNote(effectiveReason, effectiveNote, true);

      const diffQty = line.difference_qty;
      if (!diffQty) {
        throw new CountError(409, "INVALID_STATE", `Count line ${line.id} is missing difference_qty`);
      }

      const posted = await postMovementsWithClient(client, {
        companyId: input.companyId,
        actorId: input.actorId,
        idempotencyKey: `count-adj:${line.id}`,
        entries: [
          {
            itemId: line.item_id,
            siteId: countRow.site_id,
            locationId: line.location_id,
            grade: line.grade,
            qtyBase: diffQty,
            enteredQty: diffQty,
            enteredUnit: "BASE",
            factorUsed: "1",
            movementType: "COUNT_ADJUSTMENT",
            reasonCode: reasonAndNote.reasonCode,
            note: reasonAndNote.note,
            refType: "COUNT",
            refId: countRow.id,
            refNo: countRow.count_no,
          },
        ],
      });

      const adjustmentMovement = posted.movements[0];
      insertedMovements.push(adjustmentMovement);

      await client.query(
        `UPDATE count_lines
         SET status = 'ADJUSTED',
             balance_at_decision = $3,
             reason_code = $4,
             note = $5,
             approved_by = $6,
             approved_at = NOW(),
             decision_note = $7,
             decision_idempotency_key = $8,
             adjustment_movement_id = $9,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [
          input.companyId,
          line.id,
          currentBalance.text,
          reasonAndNote.reasonCode,
          reasonAndNote.note,
          input.actorId,
          decisionNote,
          lineIdemKey,
          adjustmentMovement.id,
        ]
      );
    }

    await recomputeCountStatus(client, input.companyId, input.countId);
    const updatedCount = await fetchCountWithLines(client, input, input.countId);
    await client.query("COMMIT");
    if (insertedMovements.length > 0) {
      await emitStockUpdatedForMovements(input.companyId, insertedMovements, client);
    }
    return {
      idempotentReplay: false,
      count: updatedCount,
      movements: insertedMovements,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function approveCount(input: DecideCountInput) {
  return decideCount(input, "APPROVE");
}

export async function rejectCount(input: DecideCountInput) {
  return decideCount(input, "REJECT");
}
