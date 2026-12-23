import express from "express";
import { ledgerRouter } from "./ledger.routes";
import { dataLoadRouter } from "./data-load.routes";
import { purchaseOrderRouter } from "./purchase-order.routes";
import { transferRouter } from "./transfer.routes";
import { countRouter } from "./count.routes";

export function createApp() {
  const app = express();
  app.use(express.json());

  const healthHandler = (_req: express.Request, res: express.Response) => {
    res.status(200).json({ status: "ok", service: "stockroom-api" });
  };

  app.get("/", healthHandler);
  app.get("/health", healthHandler);
  app.get("/api/v1/health", healthHandler);

  app.use("/api/v1", ledgerRouter);
  app.use("/api/v1", dataLoadRouter);
  app.use("/api/v1", purchaseOrderRouter);
  app.use("/api/v1", transferRouter);
  app.use("/api/v1", countRouter);
  return app;
}