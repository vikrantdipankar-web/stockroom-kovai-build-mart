import "dotenv/config";
import express from "express";
import { ledgerRouter } from "./ledger.routes";

const app = express();
const PORT = Number(process.env.PORT) || 4000;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "stockroom-api" });
});

app.use("/api/v1", ledgerRouter);

app.listen(PORT, () => {
  console.log(`API running on http://localhost:${PORT}`);
});
