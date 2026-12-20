import { Pool } from "pg";

const rawUrl = process.env.DATABASE_URL ?? "";
const connectionString = rawUrl
  .replace(/([?&])schema=[^&]*(&|$)/g, "$1")
  .replace(/[?&]$/, "");

if (!connectionString) {
  throw new Error("DATABASE_URL is not configured");
}

const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(connectionString);
const hasVerifyMode = /[?&]sslmode=(verify-ca|verify-full)(&|$)/i.test(connectionString);
const hasSslRequire = /[?&]sslmode=(require|prefer)(&|$)/i.test(connectionString);
const isExternalRender = /\.render\.com(:|\/|\?|$)/i.test(connectionString);

const useInsecureSsl =
  process.env.DATABASE_SSL === "true" ||
  (!isLocal &&
    !hasVerifyMode &&
    process.env.DATABASE_SSL !== "false" &&
    (hasSslRequire || isExternalRender));

const cleanConnectionString = useInsecureSsl
  ? connectionString
      .replace(/([?&])sslmode=[^&]*(&|$)/g, "$1")
      .replace(/[?&]$/, "")
  : connectionString;

export const pool = new Pool({
  connectionString: cleanConnectionString,
  ...(useInsecureSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});