import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  getBalances,
  LedgerConflictError,
  LedgerNotFoundError,
  LedgerValidationError,
  listMovements,
  MOVEMENT_TYPES,
  postMovements,
  REASON_CODES,
  reconcileLedger,
  reverseMovement,
  STOCK_GRADES,
} from "./ledger.service";

export const ledgerRouter = Router();

const uuidSchema = z.string().uuid();

function optionalQueryUuid(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !uuidSchema.safeParse(raw).success) {
    throw new LedgerValidationError(`Invalid ${fieldName} UUID query parameter`);
  }
  return raw;
}

function readContext(req: Request) {
  const companyIdHeader = req.header("x-company-id");
  const actorIdHeader = req.header("x-actor-id");
  // TODO: derive role from authenticated user/JWT once auth middleware is wired up.
  // Default to lowest-privilege role when header is absent.
  const roleHeader = req.header("x-role")?.trim() || "SHOWROOM_STAFF";

  if (!companyIdHeader || !uuidSchema.safeParse(companyIdHeader).success) {
    throw new LedgerValidationError("Valid x-company-id UUID header is required");
  }
  if (!actorIdHeader || !uuidSchema.safeParse(actorIdHeader).success) {
    throw new LedgerValidationError("Valid x-actor-id UUID header is required");
  }

  return {
    companyId: companyIdHeader,
    actorId: actorIdHeader,
    role: roleHeader,
  };
}

const legSchema = z.object({
  itemId: uuidSchema,
  siteId: uuidSchema,
  locationId: uuidSchema,
  grade: z.enum(STOCK_GRADES),
  qtyBase: z.string().min(1),
  pieces: z.string().nullable().optional(),
  weightKg: z.string().nullable().optional(),
  enteredQty: z.string().optional(),
  enteredUnit: z.string().optional(),
  factorUsed: z.string().optional(),
  movementType: z.enum(MOVEMENT_TYPES),
  reasonCode: z.enum(REASON_CODES).nullable().optional(),
  note: z.string().nullable().optional(),
  refType: z.string().nullable().optional(),
  refId: uuidSchema.nullable().optional(),
  refNo: z.string().nullable().optional(),
  unitCost: z.string().nullable().optional(),
});

const postMovementsSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  txnId: uuidSchema.optional(),
  entries: z.array(legSchema).min(1),
});

const reverseSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  reasonCode: z.enum(REASON_CODES).optional(),
  note: z.string().max(1000).optional(),
});

function handleError(res: Response, err: unknown) {
  if (
    err instanceof LedgerValidationError ||
    err instanceof LedgerNotFoundError ||
    err instanceof LedgerConflictError
  ) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  console.error("Ledger route error:", err);
  return res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Unexpected ledger error",
    },
  });
}

ledgerRouter.post("/movements", async (req, res) => {
  try {
    const ctx = readContext(req);
    const parsed = postMovementsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid movement payload",
        },
      });
    }

    const result = await postMovements({
      companyId: ctx.companyId,
      actorId: ctx.actorId,
      idempotencyKey: parsed.data.idempotencyKey,
      txnId: parsed.data.txnId,
      entries: parsed.data.entries,
    });

    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    return handleError(res, err);
  }
});

ledgerRouter.post("/movements/:id/reverse", async (req, res) => {
  try {
    const ctx = readContext(req);
    if (!uuidSchema.safeParse(req.params.id).success) {
      return res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: "Invalid movement id" },
      });
    }
    const parsed = reverseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid reversal payload",
        },
      });
    }

    const result = await reverseMovement({
      companyId: ctx.companyId,
      actorId: ctx.actorId,
      movementId: req.params.id,
      idempotencyKey: parsed.data.idempotencyKey,
      reasonCode: parsed.data.reasonCode,
      note: parsed.data.note,
    });

    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err);
  }
});

ledgerRouter.get("/movements", async (req, res) => {
  try {
    const ctx = readContext(req);
    const itemId = optionalQueryUuid(req.query.itemId, "itemId");
    const siteId = optionalQueryUuid(req.query.siteId, "siteId");
    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;

    const rows = await listMovements({
      companyId: ctx.companyId,
      itemId,
      siteId,
      limit,
    });

    return res.status(200).json({ movements: rows });
  } catch (err) {
    return handleError(res, err);
  }
});

ledgerRouter.get("/stock", async (req, res) => {
  try {
    const ctx = readContext(req);
    const itemId = optionalQueryUuid(req.query.itemId, "itemId");
    const siteId = optionalQueryUuid(req.query.siteId, "siteId");
    const balances = await getBalances({
      companyId: ctx.companyId,
      role: ctx.role,
      itemId,
      siteId,
    });

    return res.status(200).json({ balances });
  } catch (err) {
    return handleError(res, err);
  }
});

ledgerRouter.get("/ledger/reconcile", async (req, res) => {
  try {
    const ctx = readContext(req);
    const report = await reconcileLedger(ctx.companyId);
    return res.status(200).json(report);
  } catch (err) {
    return handleError(res, err);
  }
});