import crypto from "crypto";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  LedgerConflictError,
  LedgerNotFoundError,
  LedgerValidationError,
} from "./ledger.service";
import {
  createPurchaseOrder,
  getPurchaseOrder,
  getReceipt,
  listPurchaseOrders,
  listReceipts,
  PO_STATUSES,
  postReceipt,
  PurchaseOrderError,
  type PoStatus,
} from "./purchase-order.service";

export const purchaseOrderRouter = Router();

const uuidSchema = z.string().uuid();
const decimalInput = z
  .union([z.string().trim().min(1), z.number().finite()])
  .transform((val) => String(val));
const optionalDecimal = decimalInput.nullable().optional();

function optionalQueryUuid(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !uuidSchema.safeParse(raw).success) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", `Invalid ${fieldName} UUID query parameter`);
  }
  return raw;
}

function readContext(req: Request) {
  const companyIdHeader = req.header("x-company-id");
  const actorIdHeader = req.header("x-actor-id");
  const roleHeader = req.header("x-role")?.trim() || "SHOWROOM_STAFF";

  if (!companyIdHeader || !uuidSchema.safeParse(companyIdHeader).success) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", "Valid x-company-id UUID header is required");
  }
  if (!actorIdHeader || !uuidSchema.safeParse(actorIdHeader).success) {
    throw new PurchaseOrderError(400, "VALIDATION_ERROR", "Valid x-actor-id UUID header is required");
  }

  return {
    companyId: companyIdHeader,
    actorId: actorIdHeader,
    role: roleHeader,
  };
}

const createPoLineSchema = z.object({
  itemId: uuidSchema,
  orderedQtyBase: decimalInput,
  unit: z.string().trim().min(1).max(32).optional(),
  factorToBase: decimalInput.optional(),
  unitCost: optionalDecimal,
});

const createPoSchema = z.object({
  poNo: z.string().trim().min(1).max(100),
  supplierId: uuidSchema,
  supplierName: z.string().trim().max(200).nullable().optional(),
  siteId: uuidSchema,
  note: z.string().max(1000).nullable().optional(),
  lines: z.array(createPoLineSchema).min(1),
});

const receiptLineSchema = z.object({
  poLineId: uuidSchema,
  locationId: uuidSchema,
  qtyBase: decimalInput.optional(),
  enteredQty: decimalInput.optional(),
  enteredUnit: z.string().trim().min(1).max(32).optional(),
  factorUsed: decimalInput.optional(),
  pieces: optionalDecimal,
  weighbridgeSlipNo: z.string().trim().max(100).nullable().optional(),
  grossKg: optionalDecimal,
  tareKg: optionalDecimal,
  invoiceWeightKg: optionalDecimal,
  unitCost: optionalDecimal,
});

const postReceiptSchema = z.object({
  poId: uuidSchema,
  siteId: uuidSchema,
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  invoiceNo: z.string().trim().max(100).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
  lines: z.array(receiptLineSchema).min(1),
});

function handleError(res: Response, err: unknown) {
  if (
    err instanceof PurchaseOrderError ||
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
  console.error("Purchase order route error:", err);
  return res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Unexpected purchase order error",
    },
  });
}

purchaseOrderRouter.post("/purchase-orders", async (req, res) => {
  try {
    const ctx = readContext(req);
    const parsed = createPoSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid purchase order payload",
        },
      });
    }

    const purchaseOrder = await createPurchaseOrder({
      companyId: ctx.companyId,
      actorId: ctx.actorId,
      role: ctx.role,
      ...parsed.data,
    });

    return res.status(201).json({ purchaseOrder });
  } catch (err) {
    return handleError(res, err);
  }
});

purchaseOrderRouter.get("/purchase-orders", async (req, res) => {
  try {
    const ctx = readContext(req);
    const siteId = optionalQueryUuid(req.query.siteId, "siteId");
    const statusRaw = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : undefined;
    let status: PoStatus | undefined;

    if (statusRaw) {
      if (!(PO_STATUSES as readonly string[]).includes(statusRaw)) {
        throw new PurchaseOrderError(
          400,
          "VALIDATION_ERROR",
          `Invalid status query parameter. Allowed: ${PO_STATUSES.join(", ")}`
        );
      }
      status = statusRaw as PoStatus;
    }

    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;

    const purchaseOrders = await listPurchaseOrders({
      companyId: ctx.companyId,
      siteId,
      status,
      limit,
    });

    return res.status(200).json({ purchaseOrders });
  } catch (err) {
    return handleError(res, err);
  }
});

purchaseOrderRouter.get("/purchase-orders/:id", async (req, res) => {
  try {
    const ctx = readContext(req);
    const poId = String(req.params.id);
    if (!uuidSchema.safeParse(poId).success) {
      return res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: "Invalid purchase order id" },
      });
    }

    const purchaseOrder = await getPurchaseOrder(ctx.companyId, poId);
    return res.status(200).json({ purchaseOrder });
  } catch (err) {
    return handleError(res, err);
  }
});

async function handlePostReceipt(req: Request, res: Response, forcedPoId?: string) {
  try {
    const ctx = readContext(req);
    const rawBody =
      req.body && typeof req.body === "object"
        ? { ...req.body, ...(forcedPoId ? { poId: forcedPoId } : {}) }
        : {};

    const parsed = postReceiptSchema.safeParse(rawBody);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid receipt payload",
        },
      });
    }

    const idempotencyKey =
      parsed.data.idempotencyKey ||
      req.header("idempotency-key")?.trim() ||
      crypto.randomUUID();

    const result = await postReceipt({
      companyId: ctx.companyId,
      actorId: ctx.actorId,
      role: ctx.role,
      poId: parsed.data.poId,
      siteId: parsed.data.siteId,
      idempotencyKey,
      invoiceNo: parsed.data.invoiceNo,
      note: parsed.data.note,
      lines: parsed.data.lines,
    });

    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    return handleError(res, err);
  }
}

purchaseOrderRouter.post("/receipts", (req, res) => handlePostReceipt(req, res));

purchaseOrderRouter.post("/purchase-orders/:id/receipts", (req, res) => {
  const poId = String(req.params.id);
  if (!uuidSchema.safeParse(poId).success) {
    return res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: "Invalid purchase order id" },
    });
  }
  return handlePostReceipt(req, res, poId);
});

purchaseOrderRouter.get("/receipts", async (req, res) => {
  try {
    const ctx = readContext(req);
    const poId = optionalQueryUuid(req.query.poId, "poId");
    let weightFlag: boolean | undefined;
    if (req.query.weightFlag !== undefined && req.query.weightFlag !== "") {
      if (req.query.weightFlag === "true") weightFlag = true;
      else if (req.query.weightFlag === "false") weightFlag = false;
      else {
        throw new PurchaseOrderError(
          400,
          "VALIDATION_ERROR",
          "weightFlag query parameter must be 'true' or 'false'"
        );
      }
    }

    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;

    const receipts = await listReceipts({
      companyId: ctx.companyId,
      poId,
      weightFlag,
      limit,
    });

    return res.status(200).json({ receipts });
  } catch (err) {
    return handleError(res, err);
  }
});

purchaseOrderRouter.get("/receipts/:id", async (req, res) => {
  try {
    const ctx = readContext(req);
    const receiptId = String(req.params.id);
    if (!uuidSchema.safeParse(receiptId).success) {
      return res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: "Invalid receipt id" },
      });
    }

    const receipt = await getReceipt(ctx.companyId, receiptId);
    return res.status(200).json({ receipt });
  } catch (err) {
    return handleError(res, err);
  }
});