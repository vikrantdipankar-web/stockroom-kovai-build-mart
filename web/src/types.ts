export type StockGrade = "GOOD" | "SECONDS" | "SCRAP";
export type RoleOption =
  | "YARD_SUPERVISOR"
  | "SHOWROOM_STAFF"
  | "SHOWROOM_MANAGER"
  | "ADMINISTRATOR";
export type MoveAction = "RECEIPT" | "ISSUE" | "OPENING";
export type ReasonCode =
  | "breakage"
  | "wastage in cutting"
  | "miscount"
  | "found"
  | "sample"
  | "theft suspected"
  | "other";

export interface BalanceRow {
  company_id: string;
  item_id: string;
  site_id: string;
  location_id: string;
  grade: StockGrade;
  qty_base: string;
  pieces: string | null;
  weight_kg: string | null;
  balance_version: number;
  last_movement_id: string | null;
  updated_at: string;
}

export interface StockUpdatedEvent {
  companyId: string;
  itemId: string;
  siteId: string;
  locationId: string;
  grade: StockGrade;
  qtyBase: string;
  pieces: string | null;
  weightKg: string | null;
  inTransit: string;
  balanceVersion: number;
  lastMovementId: string | null;
  updatedAt: string;
  emittedAt: string;
}

export interface ScopeContext {
  apiOrigin: string;
  companyId: string;
  actorId: string;
  role: RoleOption;
  siteId: string;
  destSiteId: string;
  locationId: string;
  destLocationId: string;
  itemId: string;
}

export const DEFAULT_API_ORIGIN =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, "") ||
  "http://localhost:4000";

export const DEFAULT_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
export const DEFAULT_SITE_ID = "22222222-2222-4222-8222-222222222222";
export const DEFAULT_DEST_SITE_ID = "22222222-2222-4222-8222-222222222223";
export const DEFAULT_LOCATION_ID = "33333333-3333-4333-8333-333333333333";
export const DEFAULT_DEST_LOCATION_ID = "33333333-3333-4333-8333-333333333334";
export const DEFAULT_ITEM_ID = "44444444-4444-4444-8444-444444444444";
export const DEFAULT_SUPPLIER_ID = "55555555-5555-4555-8555-555555555555";

export function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function formatQty(val: string | number): string {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(3) : String(val);
}

export function buildHeaders(scope: ScopeContext, overrideRole?: RoleOption, overrideActorId?: string) {
  return {
    "Content-Type": "application/json",
    "x-company-id": scope.companyId.trim(),
    "x-actor-id": overrideActorId ?? scope.actorId,
    "x-role": overrideRole ?? scope.role,
  };
}
