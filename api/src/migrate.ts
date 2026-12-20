import fs from "node:fs";
import path from "node:path";
import { pool } from "./db";

export async function runMigrations(): Promise<void> {
  const sqlDir = path.resolve(__dirname, "..", "sql");
  if (!fs.existsSync(sqlDir)) {
    console.warn(`Migrations directory not found: ${sqlDir}`);
    return;
  }

  const files = fs
    .readdirSync(sqlDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(72819402)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    for (const file of files) {
      const already = await client.query(
        "SELECT 1 FROM schema_migrations WHERE filename = $1",
        [file]
      );
      if ((already.rowCount ?? 0) > 0) {
        continue;
      }

      const sql = fs
        .readFileSync(path.join(sqlDir, file), "utf8")
        .replace(/^\uFEFF/, "");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (filename) VALUES ($1)",
        [file]
      );
      console.log(`Applied migration: ${file}`);
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}