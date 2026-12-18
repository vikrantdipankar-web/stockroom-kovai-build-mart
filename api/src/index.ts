import "dotenv/config";
import { createApp } from "./app";
import { startDataLoadWorker } from "./data-load.worker";

const app = createApp();
const PORT = Number(process.env.PORT) || 4000;

const worker = process.env.REDIS_URL ? startDataLoadWorker() : null;
if (worker) {
  console.log("BullMQ data-load worker started");
} else {
  console.warn("REDIS_URL not set; BullMQ data-load worker not started");
}

const server = app.listen(PORT, () => {
  console.log(`API running on http://localhost:${PORT}`);
});

async function shutdown() {
  server.close();
  if (worker) {
    await worker.close();
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
