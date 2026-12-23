import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  approveCount,
  COUNT_SCOPE_TYPES,
  COUNT_STATUSES,
  CountError,
  createCount,
  getCount,
  listCounts,
  rejectCount,
  submitCount,
  type CountScopeType,
  type CountStatus,
} from "./count.service";
import {
  LedgerConflictError,
  LedgerNotFoundError,
  LedgerValidationError,
  REASON_CODES,
  STOCK_GRADES,
  type ReasonCode,
  type StockGrade,
} from "./ledger.service";

export const countRouter = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidField(label: string) {
  return z.string().regex(UUID_RE, `${label} must be a valid UUID`);
}

function parseContext(req: Request) {
  const companyId = req.header("x-company-id")?.trim() ?? "";
  const actorId = req.header("x-actor-id")?.trim() ?? "";
  const role = req.header("x-role")?.trim() || "SHOWROOM_STAFF";

  if (!UUID_RE.test(companyId)) {
    throw new CountError(400, "VALIDATION_ERROR", "Valid x-company-id UUID header is required");
  }
  if (!UUID_RE.test(actorId)) {
    throw new CountError(400, "VALIDATION_ERROR", "Valid x-actor-id UUID header is required");
  }

  return { companyId, actorId, role };
}

function parseCountId(req: Request): string {
  const raw = req.params.id;
  const countId = typeof raw === "string" ? raw.trim() : "";
  if (!UUID_RE.test(countId)) {
    throw new CountError(400, "VALIDATION_ERROR", "Invalid count id");
  }
  return countId;
}

function getQueryString(req: Request, key: string): string | undefined {
  const raw = req.query[key];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function handleError(res: Response, err: unknown) {
  if (
    err instanceof CountError ||
    err instanceof LedgerConflictError ||
    err instanceof LedgerNotFoundError ||
    err instanceof LedgerValidationError
  ) {
    return res.status(err.statusCode).json({
      error: { code: err.code, message: err.message },
    });
  }
  console.error("Count route error:", err);
  return res.status(500).json({
    error: { code: "INTERNAL_ERROR", message: "Unexpected count error" },
  });
}

const createCountSchema = z.object({
  countNo: z.string().trim().min(1).optional(),
  siteId: uuidField("siteId"),
  scopeType: z.enum(COUNT_SCOPE_TYPES),
  scopeRef: z.string().trim().min(1),
  note: z.string().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  lines: z
    .array(
      z.object({
        itemId: uuidField("itemId"),
        locationId: uuidField("locationId"),
        grade: z.enum(STOCK_GRADES).optional(),
        countedQtyBase: z.string().optional(),
        reasonCode: z.enum(REASON_CODES).nullable().optional(),
        note: z.string().nullable().optional(),
      })
    )
    .min(1),
});

const submitCountSchema = z.object({
  lines: z
    .array(
      z.object({
        lineId: uuidField("lineId").optional(),
        itemId: uuidField("itemId").optional(),
        locationId: uuidField("locationId").optional(),
        grade: z.enum(STOCK_GRADES).optional(),
        countedQtyBase: z.string(),
        reasonCode: z.enum(REASON_CODES).nullable().optional(),
        note: z.string().nullable().optional(),
      })
    )
    .min(1),
});

const decideCountSchema = z.object({
  lineId: uuidField("lineId").optional(),
  lineIds: z.array(uuidField("lineIds[]")).min(1).optional(),
  reasonCode: z.enum(REASON_CODES).nullable().optional(),
  note: z.string().nullable().optional(),
  decisionNote: z.string().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

countRouter.post("/counts", async (req, res) => {
  try {
    const ctx = parseContext(req);
    const parsed = createCountSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid count payload",
        },
      });
    }

    const idempotencyKey =
      parsed.data.idempotencyKey ?? (req.header("idempotency-key")?.trim() || undefined);

    const result = await createCount({
      ...ctx,
      countNo: parsed.data.countNo,
      siteId: parsed.data.siteId,
      scopeType: parsed.data.scopeType as CountScopeType,
      scopeRef: parsed.data.scopeRef,
      note: parsed.data.note,
      idempotencyKey,
      lines: parsed.data.lines.map((line) => ({
        itemId: line.itemId,
        locationId: line.locationId,
        grade: line.grade as StockGrade | undefined,
        countedQtyBase: line.countedQtyBase,
        reasonCode: line.reasonCode as ReasonCode | null | undefined,
        note: line.note,
      })),
    });

    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    return handleError(res, err);
  }
});

countRouter.get("/counts", async (req, res) => {
  try {
    const ctx = parseContext(req);
    const siteId = getQueryString(req, "siteId");
    if (siteId && !UUID_RE.test(siteId)) {
      throw new CountError(400, "VALIDATION_ERROR", "Invalid siteId UUID query parameter");
    }

    const statusParam = getQueryString(req, "status");
    let status: CountStatus | undefined;
    if (statusParam) {
      const normalized = statusParam.toUpperCase();
      if (!(COUNT_STATUSES as readonly string[]).includes(normalized)) {
        throw new CountError(
          400,
          "VALIDATION_ERROR",
          `status must be one of: ${COUNT_STATUSES.join(", ")}`
        );
      }
      status = normalized as CountStatus;
    }

    const limitParam = getQueryString(req, "limit");
    let limit = 50;
    if (limitParam) {
      const parsedLimit = Number(limitParam);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new CountError(400, "VALIDATION_ERROR", "limit must be an integer between 1 and 100");
      }
      limit = parsedLimit;
    }

    const counts = await listCounts({ ...ctx, siteId, status, limit });
    return res.status(200).json({ counts });
  } catch (err) {
    return handleError(res, err);
  }
});

countRouter.get("/counts/:id", async (req, res) => {
  try {
    const ctx = parseContext(req);
    const countId = parseCountId(req);
    const count = await getCount(ctx, countId);
    return res.status(200).json({ count });
  } catch (err) {
    return handleError(res, err);
  }
});

countRouter.post("/counts/:id/submit", async (req, res) => {
  try {
    const ctx = parseContext(req);
    const countId = parseCountId(req);
    const parsed = submitCountSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid count submission payload",
        },
      });
    }

    const count = await submitCount({
      ...ctx,
      countId,
      lines: parsed.data.lines.map((line) => ({
        lineId: line.lineId,
        itemId: line.itemId,
        locationId: line.locationId,
        grade: line.grade as StockGrade | undefined,
        countedQtyBase: line.countedQtyBase,
        reasonCode: line.reasonCode as ReasonCode | null | undefined,
        note: line.note,
      })),
    });

    return res.status(200).json({ count });
  } catch (err) {
    return handleError(res, err);
  }
});

async function handleDecision(req: Request, res: Response, action: "APPROVE" | "REJECT") {
  try {
    const ctx = parseContext(req);
    const countId = parseCountId(req);
    const parsed = decideCountSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid count decision payload",
        },
      });
    }

    const idempotencyKey =
      parsed.data.idempotencyKey ?? (req.header("idempotency-key")?.trim() || undefined);

    const payload = {
      ...ctx,
      countId,
      lineId: parsed.data.lineId,
      lineIds: parsed.data.lineIds,
      reasonCode: parsed.data.reasonCode as ReasonCode | null | undefined,
      note: parsed.data.note,
      decisionNote: parsed.data.decisionNote,
      idempotencyKey,
    };

    const result =
      action === "APPROVE" ? await approveCount(payload) : await rejectCount(payload);

    return res.status(200).json(result);
  } catch (err) {
    return handleError(res, err);
  }
}

countRouter.post("/counts/:id/approve", (req, res) => handleDecision(req, res, "APPROVE"));
countRouter.post("/counts/:id/reject", (req, res) => handleDecision(req, res, "REJECT"));
