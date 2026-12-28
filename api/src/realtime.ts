import type { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { pool } from "./db";
import type { StockGrade } from "./ledger.service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export interface CommittedMovementLike {
  item_id: string;
  site_id: string;
  location_id: string;
  grade: StockGrade;
}

const activeServers = new Set<SocketIOServer>();

function readHandshakeValue(socket: Socket, authKey: string, headerKey: string): string {
  const authVal = (socket.handshake.auth as Record<string, unknown> | undefined)?.[authKey];
  if (typeof authVal === "string" && authVal.trim().length > 0) {
    return authVal.trim();
  }
  const headerVal = socket.handshake.headers[headerKey];
  if (typeof headerVal === "string" && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  const queryVal = socket.handshake.query[authKey];
  if (typeof queryVal === "string" && queryVal.trim().length > 0) {
    return queryVal.trim();
  }
  return "";
}

export function attachRealtimeServer(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: true,
      methods: ["GET", "POST"],
      credentials: false,
    },
  });

  io.use((socket, next) => {
    const companyId = readHandshakeValue(socket, "companyId", "x-company-id");
    const actorId = readHandshakeValue(socket, "actorId", "x-actor-id");
    const role = (readHandshakeValue(socket, "role", "x-role") || "SHOWROOM_STAFF").toUpperCase();

    if (!UUID_RE.test(companyId) || !UUID_RE.test(actorId)) {
      return next(new Error("UNAUTHORIZED: valid companyId and actorId UUIDs are required"));
    }

    socket.data.companyId = companyId;
    socket.data.actorId = actorId;
    socket.data.role = role;
    socket.data.isShowroom = role.startsWith("SHOWROOM");
    return next();
  });

  io.on("connection", (socket) => {
    const companyId = socket.data.companyId as string;
    const isShowroom = Boolean(socket.data.isShowroom);
    const scope = isShowroom ? "showroom" : "full";
    const companyRoom = `company:${companyId}:${scope}`;

    void socket.join(companyRoom);

    socket.emit("realtime.ready", {
      companyId,
      role: socket.data.role,
      scope,
    });

    socket.on(
      "subscribe:item",
      (
        payload: { itemId?: string; companyId?: string } | undefined,
        ack?: (response: { ok: boolean; error?: string; room?: string }) => void
      ) => {
        if (payload?.companyId && payload.companyId !== companyId) {
          console.warn(
            `Ignored cross-company room join from company ${companyId} to ${payload.companyId}`
          );
          ack?.({ ok: false, error: "FORBIDDEN_COMPANY" });
          return;
        }
        const itemId = payload?.itemId?.trim() ?? "";
        if (!UUID_RE.test(itemId)) {
          ack?.({ ok: false, error: "INVALID_ITEM_ID" });
          return;
        }
        const itemRoom = `company:${companyId}:item:${itemId}:${scope}`;
        void socket.join(itemRoom);
        ack?.({ ok: true, room: itemRoom });
      }
    );

    socket.on("unsubscribe:item", (payload: { itemId?: string } | undefined) => {
      const itemId = payload?.itemId?.trim() ?? "";
      if (!UUID_RE.test(itemId)) return;
      void socket.leave(`company:${companyId}:item:${itemId}:${scope}`);
    });
  });

  activeServers.add(io);
  httpServer.once("close", () => {
    activeServers.delete(io);
  });

  return io;
}

export function detachRealtimeServer(io: SocketIOServer): void {
  activeServers.delete(io);
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

async function queryInTransitQty(companyId: string, itemId: string, db: Queryable = pool): Promise<string> {
  try {
    const res = await db.query(
      `SELECT COALESCE(SUM(b.qty_base), 0)::numeric(14, 3)::text AS in_transit
       FROM stock_balances b
       JOIN sites s ON s.company_id = b.company_id AND s.id = b.site_id
       JOIN locations l
         ON l.company_id = b.company_id AND l.site_id = b.site_id AND l.id = b.location_id
       WHERE b.company_id = $1
         AND b.item_id = $2
         AND s.name = '__SYSTEM_TRANSIT__'
         AND l.name = '__SYSTEM_TRANSIT__'`,
      [companyId, itemId]
    );
    return (res.rows[0]?.in_transit as string | undefined) ?? "0.000";
  } catch {
    return "0.000";
  }
}

export async function emitStockUpdatedForMovements(
  companyId: string,
  movements: CommittedMovementLike[],
  db: Queryable = pool
): Promise<void> {
  if (activeServers.size === 0 || movements.length === 0) {
    return;
  }

  const uniqueKeys = new Map<string, CommittedMovementLike>();
  for (const m of movements) {
    const key = `${m.item_id}:${m.site_id}:${m.location_id}:${m.grade}`;
    if (!uniqueKeys.has(key)) {
      uniqueKeys.set(key, m);
    }
  }

  const inTransitCache = new Map<string, string>();

  try {
    for (const target of uniqueKeys.values()) {
      const balRes = await db.query(
        `SELECT item_id, site_id, location_id, grade,
                qty_base::numeric(14, 3)::text AS qty_base,
                pieces::numeric(14, 3)::text AS pieces,
                weight_kg::numeric(14, 3)::text AS weight_kg,
                COALESCE(balance_version, 0)::text AS balance_version,
                last_movement_id,
                updated_at
         FROM stock_balances
         WHERE company_id = $1
           AND item_id = $2
           AND site_id = $3
           AND location_id = $4
           AND grade = $5`,
        [companyId, target.item_id, target.site_id, target.location_id, target.grade]
      );

      if (balRes.rowCount === 0) continue;
      const row = balRes.rows[0];

      let inTransit = inTransitCache.get(target.item_id);
      if (inTransit === undefined) {
        inTransit = await queryInTransitQty(companyId, target.item_id, db);
        inTransitCache.set(target.item_id, inTransit);
      }

      const payload: StockUpdatedEvent = {
        companyId,
        itemId: row.item_id,
        siteId: row.site_id,
        locationId: row.location_id,
        grade: row.grade as StockGrade,
        qtyBase: row.qty_base,
        pieces: row.pieces,
        weightKg: row.weight_kg,
        inTransit,
        balanceVersion: Number(row.balance_version),
        lastMovementId: row.last_movement_id,
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
        emittedAt: new Date().toISOString(),
      };

      const fullRooms = [
        `company:${companyId}:full`,
        `company:${companyId}:item:${row.item_id}:full`,
      ];
      const showroomRooms = [
        `company:${companyId}:showroom`,
        `company:${companyId}:item:${row.item_id}:showroom`,
      ];

      for (const io of activeServers) {
        io.to(fullRooms).emit("stock.updated", payload);
        if (payload.grade === "GOOD") {
          io.to(showroomRooms).emit("stock.updated", payload);
        }
      }
    }
  } catch (err) {
    console.error("Failed to emit stock.updated event:", err);
  }
}
