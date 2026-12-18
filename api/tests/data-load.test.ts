import "dotenv/config";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { describe, it, after } from "node:test";
import { pool } from "../src/db";
import {
  createDataLoadQueue,
  createDataLoadQueueEvents,
  startDataLoadWorker,
} from "../src/data-load.worker";

describe("BullMQ Data Load Job", () => {
  const companyId = crypto.randomUUID();
  const filePath = path.resolve(process.cwd(), "data", "KBM_ITEMMASTER_17NOV.xlsx");

  after(async () => {
    await pool.query(`DELETE FROM items WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM data_load_runs WHERE company_id = $1`, [companyId]);
    await pool.end();
  });

  it("loads all 6,512 rows, generates a full row report, and is idempotent on second run", async () => {
    const worker = startDataLoadWorker();
    const queue = createDataLoadQueue();
    const queueEvents = createDataLoadQueueEvents();

    try {
      const runOnce = async () => {
        const runRes = await pool.query(
          `INSERT INTO data_load_runs (company_id, file_name, status)
           VALUES ($1, $2, 'QUEUED')
           RETURNING id`,
          [companyId, path.basename(filePath)]
        );
        const runId = runRes.rows[0].id as string;

        const job = await queue.add("load-item-master", {
          runId,
          companyId,
          filePath,
        });

        await job.waitUntilFinished(queueEvents, 60_000);

        const summary = await pool.query(`SELECT * FROM data_load_runs WHERE id = $1`, [runId]);
        const rowCount = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM data_load_rows WHERE run_id = $1`,
          [runId]
        );
        const itemCount = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM items WHERE company_id = $1`,
          [companyId]
        );

        return {
          run: summary.rows[0],
          reportRowCount: rowCount.rows[0].cnt as number,
          dbItemCount: itemCount.rows[0].cnt as number,
        };
      };

      const first = await runOnce();
      const second = await runOnce();

      assert.equal(first.run.status, "COMPLETED");
      assert.equal(first.run.total_rows, 6512);
      assert.equal(
        first.run.loaded_count + first.run.corrected_count + first.run.skipped_count,
        6512
      );
      assert.equal(first.reportRowCount, 6512);

      assert.ok(fs.existsSync(first.run.report_path), "CSV report file should exist");
      const csvLines = fs.readFileSync(first.run.report_path, "utf8").trim().split("\n");
      assert.equal(csvLines.length, 6513);

      assert.equal(second.run.status, "COMPLETED");
      assert.equal(second.run.total_rows, first.run.total_rows);
      assert.equal(second.run.loaded_count, first.run.loaded_count);
      assert.equal(second.run.corrected_count, first.run.corrected_count);
      assert.equal(second.run.skipped_count, first.run.skipped_count);
      assert.equal(second.reportRowCount, first.reportRowCount);
      assert.equal(second.dbItemCount, first.dbItemCount);
      assert.equal(
        second.dbItemCount,
        first.run.loaded_count + first.run.corrected_count
      );
    } finally {
      await worker.close();
      await queueEvents.close();
      await queue.close();
    }
  });
});
