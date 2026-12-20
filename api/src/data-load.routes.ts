import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { createDataLoadQueue } from "./data-load.worker";

export const dataLoadRouter = Router();

const triggerSchema = z.object({
  companyId: z.string().uuid(),
  filePath: z.string().optional(),
});

function getErrorInfo(err: unknown): { code?: string } {
  if (typeof err === "object" && err !== null) {
    const e = err as { code?: unknown; errors?: Array<{ code?: unknown }> };
    if (typeof e.code === "string") return { code: e.code };
    const nestedCode = e.errors?.find((x) => typeof x?.code === "string")?.code;
    if (typeof nestedCode === "string") return { code: nestedCode };
  }
  return {};
}

dataLoadRouter.post("/data-load/jobs", async (req, res) => {
  const parsed = triggerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
  }

  const resolvedPath = parsed.data.filePath
    ? path.resolve(parsed.data.filePath)
    : path.resolve(process.cwd(), "data", "KBM_ITEMMASTER_17NOV.xlsx");

  if (!fs.existsSync(resolvedPath)) {
    return res.status(404).json({ error: `Data file not found: ${resolvedPath}` });
  }

  if (process.env.RENDER === "true" && !process.env.REDIS_URL) {
    return res.status(503).json({ error: "Queue unavailable: REDIS_URL is not configured" });
  }

  let runId: string;
  try {
    const runRes = await pool.query(
      `INSERT INTO data_load_runs (company_id, file_name, status)
       VALUES ($1, $2, 'QUEUED')
       RETURNING id`,
      [parsed.data.companyId, path.basename(resolvedPath)]
    );
    runId = runRes.rows[0].id as string;
  } catch (err) {
    const info = getErrorInfo(err);
    console.error("Failed to create data_load_runs record:", err);
    return res.status(500).json({ error: "Database error", code: info.code });
  }

  let queue: ReturnType<typeof createDataLoadQueue> | null = null;
  try {
    queue = createDataLoadQueue();
    const job = await queue.add("load-item-master", {
      runId,
      companyId: parsed.data.companyId,
      filePath: resolvedPath,
    });
    return res.status(202).json({ runId, jobId: job.id, status: "QUEUED" });
  } catch (err) {
    const info = getErrorInfo(err);
    console.error("Failed to enqueue data-load job:", err);
    await pool
      .query(
        `UPDATE data_load_runs
         SET status = 'FAILED', error_message = $2, completed_at = NOW()
         WHERE id = $1`,
        [runId, `Queue error${info.code ? ` (${info.code})` : ""}`]
      )
      .catch(() => {});
    return res.status(503).json({ error: "Queue error", code: info.code });
  } finally {
    if (queue) {
      await queue.close().catch(() => {});
    }
  }
});

dataLoadRouter.get("/data-load/runs/:runId", async (req, res) => {
  const { runId } = req.params;
  if (!z.string().uuid().safeParse(runId).success) {
    return res.status(400).json({ error: "Invalid runId UUID" });
  }

  try {
    const runRes = await pool.query(`SELECT * FROM data_load_runs WHERE id = $1`, [runId]);
    if (runRes.rowCount === 0) {
      return res.status(404).json({ error: "Data load run not found" });
    }

    const run = runRes.rows[0];

    if (req.query.format === "csv" && run.report_path && fs.existsSync(run.report_path)) {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      return res.sendFile(path.resolve(run.report_path));
    }

    const rowsRes = await pool.query(
      `SELECT row_number, item_name, status, reasons
       FROM data_load_rows
       WHERE run_id = $1
       ORDER BY row_number ASC`,
      [runId]
    );

    return res.status(200).json({
      run,
      rows: rowsRes.rows,
    });
  } catch (err) {
    const info = getErrorInfo(err);
    console.error("Failed to fetch data-load run:", err);
    return res.status(500).json({ error: "Database error", code: info.code });
  }
});