import { Queue, Worker, QueueEvents, type ConnectionOptions } from "bullmq";
import { processDataLoadRun } from "./data-load.service";

export const DATA_LOAD_QUEUE_NAME = "kbm-data-load";

export interface DataLoadJobPayload {
  runId: string;
  companyId: string;
  filePath: string;
}

export function getRedisConnectionOptions(): ConnectionOptions {
  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\/+/, "");
  const db = dbPath && /^\d+$/.test(dbPath) ? Number(dbPath) : undefined;

  return {
    host: parsed.hostname || "localhost",
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    ...(db !== undefined ? { db } : {}),
    ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createDataLoadQueue() {
  return new Queue<DataLoadJobPayload>(DATA_LOAD_QUEUE_NAME, {
    connection: getRedisConnectionOptions(),
  });
}

export function createDataLoadQueueEvents() {
  return new QueueEvents(DATA_LOAD_QUEUE_NAME, {
    connection: getRedisConnectionOptions(),
  });
}

export function startDataLoadWorker() {
  return new Worker<DataLoadJobPayload>(
    DATA_LOAD_QUEUE_NAME,
    async (job) => {
      const { runId, companyId, filePath } = job.data;
      return processDataLoadRun(runId, companyId, filePath);
    },
    {
      connection: getRedisConnectionOptions(),
      concurrency: 1,
    }
  );
}