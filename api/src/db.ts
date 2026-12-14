import { Pool } from "pg";

const rawUrl = process.env.DATABASE_URL ?? "";
const connectionString = rawUrl.replace(/([?&])schema=[^&]*(&|$)/g, "$1").replace(/[?&]$/, "");

if (!connectionString) {
  throw new Error("DATABASE_URL is not configured");
}

export const pool = new Pool({ connectionString });
