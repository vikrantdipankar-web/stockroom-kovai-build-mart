import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  LedgerConflictError,
  LedgerNotFoundError,
  LedgerValidationError,
  STOCK_GRADES,
} from "./ledger.service";
import {
  createTransfer,
  dispatchTransfer,
  getTransfer,
  receiveTransfer,
  TransferError,
} from "./transfer.service";

export const transferRouter = Router();

const uuidSchema = z.string().uuid();
const decimalInput = z
  .union([z.string().trim().min(1), z.number().finite()])
  .transform((value) => String(value));
const optionalDecimal = decimalInput.nullable().optional();

function readContext(req: Request) {
  const companyId = req.header("x-company-id");
  const actorId = req.header("x-actor-id");
  if (!companyId || !uuidSchema.safeParse(companyId).success) {
    throw new TransferError(400, "VALIDATION_ERROR", "Valid x-company-id UUID header is required");
  }
  if (!actorId || !uuidSchema.safeParse(actorId).success) {
    throw new TransferError(400, "VALIDATION_ERROR", "Valid x-actor-id UUID header is required");
  }
  return { companyId, actorId };
}

function readTransferId(req: Request) {
  const transferId = req.params.id;
  if (typeof transferId !== "string" || !uuidSchema.safeParse(transferId).success) {
    throw new TransferError(400, "VALIDATION_ERROR", "Invalid transfer id");
  }
  return transferId;
}

function handleError(res: Response, error: unknown) {
  if (
    error instanceof TransferError ||
    error instanceof LedgerConflictError ||
    error instanceof LedgerNotFoundError ||
    error instanceof LedgerValidationError
  ) {
    return res.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.message,
      },
    });
  }
  console.error("Transfer route error:", error);
  return res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Unexpected transfer error",
    },
  });
}

const createTransferSchema = z.object({
  transferNo: z.string().trim().min(1).max(100),
  fromSiteId: uuidSchema,
  toSiteId: uuidSchema,
  lines: z
    .array(
      z.object({
        itemId: uuidSchema,
        sourceLocationId: uuidSchema,
        destinationLocationId: uuidSchema,
        qtyBase: decimalInput,
        grade: z.enum(STOCK_GRADES).default("GOOD"),
        pieces: optionalDecimal,
        weightKg: optionalDecimal,
      })
    )
    .min(1),
});

transferRouter.post("/transfers", async (req, res) => {
  try {
    const context = readContext(req);
    const parsed = createTransferSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid transfer payload",
        },
      });
    }

    const transfer = await createTransfer({
      companyId: context.companyId,
      actorId: context.actorId,
      ...parsed.data,
    });
    return res.status(201).json({ transfer });
  } catch (error) {
    return handleError(res, error);
  }
});

transferRouter.get("/transfers/:id", async (req, res) => {
  try {
    const context = readContext(req);
    const transfer = await getTransfer(context.companyId, readTransferId(req));
    return res.status(200).json({ transfer });
  } catch (error) {
    return handleError(res, error);
  }
});

transferRouter.post("/transfers/:id/dispatch", async (req, res) => {
  try {
    const context = readContext(req);
    const transfer = await dispatchTransfer(
      context.companyId,
      context.actorId,
      readTransferId(req)
    );
    return res.status(200).json({ transfer });
  } catch (error) {
    return handleError(res, error);
  }
});

transferRouter.post("/transfers/:id/receive", async (req, res) => {
  try {
    const context = readContext(req);
    const transfer = await receiveTransfer(
      context.companyId,
      context.actorId,
      readTransferId(req)
    );
    return res.status(200).json({ transfer });
  } catch (error) {
    return handleError(res, error);
  }
});
