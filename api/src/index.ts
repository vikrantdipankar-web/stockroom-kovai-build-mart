import "dotenv/config";
import { createApp } from "./app";
import { pool } from "./db";
import { runMigrations } from "./migrate";
import { startDataLoadWorker } from "./data-load.worker";

const app = createApp();
const PORT = Number(process.env.PORT) || 4000;

let worker: ReturnType<typeof startDataLoadWorker> | null = null;
let server: ReturnType<typeof app.listen> | null = null;

async function main() {
  try {
    await runMigrations();
    console.log("Database migrations up to date");
  } catch (err) {
    console.error("Failed to run database migrations on startup:", err);
  }

  if (process.env.REDIS_URL) {
    try {
      worker = startDataLoadWorker();
      worker.on("error", (err) => {
        console.error("BullMQ data-load worker error:", err);
      });
      console.log("BullMQ data-load worker started");
    } catch (err) {
      console.error("Failed to start BullMQ data-load worker:", err);
    }
  } else {
    console.warn("REDIS_URL not set; BullMQ data-load worker not started");
  }

  server = app.listen(PORT, () => {
    console.log(`API running on http://localhost:${PORT}`);
  });
}

async function shutdown() {
  if (server) {
    server.close();
  }
  if (worker) {
    await worker.close();
  }
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void main();