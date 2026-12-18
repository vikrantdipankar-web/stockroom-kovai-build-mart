import express from "express";
import { ledgerRouter } from "./ledger.routes";
import { dataLoadRouter } from "./data-load.routes";

export function createApp() {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "stockroom-api" });
  });

  app.use("/api/v1", ledgerRouter);
  app.use("/api/v1", dataLoadRouter);
  return app;
}
