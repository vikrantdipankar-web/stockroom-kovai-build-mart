import fs from "node:fs";
import path from "node:path";
import XLSX from "xlsx";
import { pool } from "./db";

export type RowStatus = "loaded" | "corrected" | "skipped";

export interface RawExcelRow {
  ITEM_NAME?: unknown;
  GRP?: unknown;
  BRAND?: unknown;
  UOM?: unknown;
  ALT_UOM?: unknown;
  CONV?: unknown;
  QTY_GP?: unknown;
  QTY_SC?: unknown;
  QTY_SN?: unknown;
  QTY_UK?: unknown;
  QTY_KP?: unknown;
  RATE?: unknown;
  HSN?: unknown;
  SUPP?: unknown;
}

export interface NormalizedRow {
  rowNumber: number;
  status: RowStatus;
  reasons: string[];
  itemName: string;
  itemGroup: string;
  brand: string;
  baseUom: string;
  altUom: string | null;
  convFactor: number | null;
  qtyGp: number;
  qtySc: number;
  qtySn: number;
  qtyUk: number;
  qtyKp: number;
  rate: number;
  hsnCode: string | null;
  supplier: string;
}

const GROUP_MAP: Record<string, string> = {
  HW: "HARDWARE",
  HAR: "HARDWARE",
  HARDWARE: "HARDWARE",
  FIT: "FITTINGS",
  FITTINGS: "FITTINGS",
  SAN: "SANITARY",
  SANITARY: "SANITARY",
  PAI: "PAINT",
  PAINT: "PAINT",
  ELE: "ELECTRICAL",
  ELECTRICAL: "ELECTRICAL",
  TIL: "TILES",
  TILE: "TILES",
  TILES: "TILES",
  CEM: "CEMENT",
  CEMENT: "CEMENT",
  STL: "STEEL",
  STEEL: "STEEL",
  PIP: "PIPES",
  PIPE: "PIPES",
  PIPES: "PIPES",
};

const UOM_MAP: Record<string, string> = {
  NOS: "NOS",
  "NOS.": "NOS",
  PCS: "NOS",
  KG: "KG",
  KGS: "KG",
  BAG: "BAG",
  BAGS: "BAG",
  MTR: "MTR",
  RMT: "MTR",
  MT: "MT",
  BOX: "BOX",
  PKT: "PKT",
  SQFT: "SQFT",
  TIN: "TIN",
  LTR: "LTR",
  COIL: "COIL",
  FT: "FT",
};

function cleanStr(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val).trim();
}

function toNum(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function normalizeRow(raw: RawExcelRow, rowNumber: number): NormalizedRow {
  const reasons: string[] = [];

  const itemName = cleanStr(raw.ITEM_NAME);
  const rawUom = cleanStr(raw.UOM);
  const baseUom = UOM_MAP[rawUom.toUpperCase()] ?? "";

  const qtyGp = toNum(raw.QTY_GP) ?? 0;
  const qtySc = toNum(raw.QTY_SC) ?? 0;
  const qtySn = toNum(raw.QTY_SN) ?? 0;
  const qtyUk = toNum(raw.QTY_UK) ?? 0;
  const qtyKp = toNum(raw.QTY_KP) ?? 0;

  // Skip conditions
  if (!itemName) {
    reasons.push("Missing ITEM_NAME");
  }
  if (!baseUom) {
    reasons.push(`Missing or unrecognized UOM: "${rawUom}"`);
  }
  const negativeSites: string[] = [];
  if (qtyGp < 0) negativeSites.push(`QTY_GP=${qtyGp}`);
  if (qtySc < 0) negativeSites.push(`QTY_SC=${qtySc}`);
  if (qtySn < 0) negativeSites.push(`QTY_SN=${qtySn}`);
  if (qtyUk < 0) negativeSites.push(`QTY_UK=${qtyUk}`);
  if (qtyKp < 0) negativeSites.push(`QTY_KP=${qtyKp}`);
  if (negativeSites.length > 0) {
    reasons.push(`Negative stock not allowed (${negativeSites.join(", ")})`);
  }

  if (reasons.length > 0) {
    return {
      rowNumber,
      status: "skipped",
      reasons,
      itemName: itemName || "(blank)",
      itemGroup: "UNCATEGORIZED",
      brand: cleanStr(raw.BRAND),
      baseUom: baseUom || rawUom,
      altUom: null,
      convFactor: null,
      qtyGp,
      qtySc,
      qtySn,
      qtyUk,
      qtyKp,
      rate: 0,
      hsnCode: null,
      supplier: cleanStr(raw.SUPP),
    };
  }

  // Normalization / correction checks
  if (rawUom !== baseUom) {
    reasons.push(`UOM normalized: "${rawUom}" -> "${baseUom}"`);
  }

  const rawGrp = cleanStr(raw.GRP);
  let itemGroup: string;
  if (!rawGrp) {
    itemGroup = "UNCATEGORIZED";
    reasons.push('Blank GRP defaulted to "UNCATEGORIZED"');
  } else {
    const mapped = GROUP_MAP[rawGrp.toUpperCase()] ?? rawGrp.toUpperCase();
    itemGroup = mapped;
    if (rawGrp !== mapped) {
      reasons.push(`GRP normalized: "${rawGrp}" -> "${mapped}"`);
    }
  }

  const rawAltUom = cleanStr(raw.ALT_UOM);
  const altUom = rawAltUom ? (UOM_MAP[rawAltUom.toUpperCase()] ?? rawAltUom.toUpperCase()) : null;
  const convFactor = toNum(raw.CONV);

  const rawRate = toNum(raw.RATE);
  let rate = rawRate ?? 0;
  if (rawRate === null || rawRate <= 0) {
    rate = 0;
    reasons.push("Missing or zero RATE defaulted to 0");
  }

  const rawHsn = cleanStr(raw.HSN);
  let hsnCode: string | null = null;
  if (rawHsn) {
    hsnCode = rawHsn.replace(/\.0+$/, "");
    if (hsnCode !== rawHsn) {
      reasons.push(`HSN cleaned: "${rawHsn}" -> "${hsnCode}"`);
    }
  }

  const brand = cleanStr(raw.BRAND) || "UNKNOWN";
  const supplier = cleanStr(raw.SUPP) || "UNKNOWN";

  return {
    rowNumber,
    status: reasons.length > 0 ? "corrected" : "loaded",
    reasons,
    itemName,
    itemGroup,
    brand,
    baseUom,
    altUom,
    convFactor,
    qtyGp,
    qtySc,
    qtySn,
    qtyUk,
    qtyKp,
    rate,
    hsnCode,
    supplier,
  };
}

function escapeCsv(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export async function processDataLoadRun(runId: string, companyId: string, filePath: string) {
  await pool.query(
    `UPDATE data_load_runs SET status = 'RUNNING' WHERE id = $1`,
    [runId]
  );

  try {
    const workbook = XLSX.readFile(filePath);
    const firstSheet = workbook.SheetNames[0];
    if (!firstSheet) {
      throw new Error("Excel workbook has no sheets");
    }

    const rawRows = XLSX.utils.sheet_to_json<RawExcelRow>(workbook.Sheets[firstSheet], {
      defval: null,
    });

    const normalized = rawRows.map((row, idx) => normalizeRow(row, idx + 1));

    let loadedCount = 0;
    let correctedCount = 0;
    let skippedCount = 0;

    for (const r of normalized) {
      if (r.status === "loaded") loadedCount++;
      else if (r.status === "corrected") correctedCount++;
      else skippedCount++;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Clear any previous report rows for this runId
      await client.query(`DELETE FROM data_load_rows WHERE run_id = $1`, [runId]);

      const CHUNK_SIZE = 500;

      // 1. Idempotent upsert into items for loaded + corrected rows
      const validRows = normalized.filter((r) => r.status !== "skipped");
      for (let i = 0; i < validRows.length; i += CHUNK_SIZE) {
        const chunk = validRows.slice(i, i + CHUNK_SIZE);
        const values: unknown[] = [];
        const placeholders: string[] = [];

        chunk.forEach((r, idx) => {
          const base = idx * 16;
          placeholders.push(
            `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, $${base + 15}, $${base + 16})`
          );
          values.push(
            companyId,
            r.rowNumber,
            r.itemName,
            r.itemGroup,
            r.brand,
            r.baseUom,
            r.altUom,
            r.convFactor,
            r.qtyGp,
            r.qtySc,
            r.qtySn,
            r.qtyUk,
            r.qtyKp,
            r.rate,
            r.hsnCode,
            r.supplier
          );
        });

        await client.query(
          `INSERT INTO items (
             company_id, source_row_num, item_name, item_group, brand, base_uom,
             alt_uom, conv_factor, qty_gp, qty_sc, qty_sn, qty_uk, qty_kp,
             rate, hsn_code, supplier
           ) VALUES ${placeholders.join(", ")}
           ON CONFLICT (company_id, source_row_num) DO UPDATE SET
             item_name = EXCLUDED.item_name,
             item_group = EXCLUDED.item_group,
             brand = EXCLUDED.brand,
             base_uom = EXCLUDED.base_uom,
             alt_uom = EXCLUDED.alt_uom,
             conv_factor = EXCLUDED.conv_factor,
             qty_gp = EXCLUDED.qty_gp,
             qty_sc = EXCLUDED.qty_sc,
             qty_sn = EXCLUDED.qty_sn,
             qty_uk = EXCLUDED.qty_uk,
             qty_kp = EXCLUDED.qty_kp,
             rate = EXCLUDED.rate,
             hsn_code = EXCLUDED.hsn_code,
             supplier = EXCLUDED.supplier,
             updated_at = NOW()`,
          values
        );
      }

      // 2. Insert every single row (all 6,512) into data_load_rows
      for (let i = 0; i < normalized.length; i += CHUNK_SIZE) {
        const chunk = normalized.slice(i, i + CHUNK_SIZE);
        const values: unknown[] = [];
        const placeholders: string[] = [];

        chunk.forEach((r, idx) => {
          const base = idx * 5;
          placeholders.push(
            `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb)`
          );
          values.push(runId, r.rowNumber, r.itemName, r.status, JSON.stringify(r.reasons));
        });

        await client.query(
          `INSERT INTO data_load_rows (run_id, row_number, item_name, status, reasons)
           VALUES ${placeholders.join(", ")}`,
          values
        );
      }

      // 3. Write row-by-row CSV report file
      const reportsDir = path.resolve(process.cwd(), "reports");
      fs.mkdirSync(reportsDir, { recursive: true });
      const reportPath = path.join(reportsDir, `data-load-${runId}.csv`);

      const csvLines = ["row_number,item_name,status,reasons"];
      for (const r of normalized) {
        csvLines.push(
          [
            String(r.rowNumber),
            escapeCsv(r.itemName),
            r.status,
            escapeCsv(r.reasons.join("; ")),
          ].join(",")
        );
      }
      fs.writeFileSync(reportPath, csvLines.join("\n") + "\n", "utf8");

      await client.query(
        `UPDATE data_load_runs
         SET status = 'COMPLETED',
             total_rows = $2,
             loaded_count = $3,
             corrected_count = $4,
             skipped_count = $5,
             report_path = $6,
             completed_at = NOW()
         WHERE id = $1`,
        [runId, normalized.length, loadedCount, correctedCount, skippedCount, reportPath]
      );

      await client.query("COMMIT");

      return {
        runId,
        totalRows: normalized.length,
        loadedCount,
        correctedCount,
        skippedCount,
        reportPath,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool.query(
      `UPDATE data_load_runs SET status = 'FAILED', error_message = $2, completed_at = NOW() WHERE id = $1`,
      [runId, message]
    );
    throw err;
  }
}
