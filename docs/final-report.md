# StockRoom (Kovai Build Mart) — Final Project Report (Release v1.0.0)

**Project:** StockRoom Multi-Site Inventory & Real-Time Stock Platform  
**Client:** Kovai Build Mart (General Manager: Karthik Subramaniam)  
**Mentor:** Shaurya Pandey  
**Team:** Dipankar Vikrant, Khushi Agarwal, Devesh  
**Source Code:** https://github.com/vikrantdipankar-web/stockroom-kovai-build-mart  
**Live Staging API:** https://stockroom-api-dipankar.onrender.com  
**Date:** December 2026

---

## 1. Executive Summary

Kovai Build Mart faced recurring audit discrepancies between accounting books and physical yard inventory across its showrooms and yards, caused by overwritable stock figures, unverified partial receipts, informal transfers, and delayed visibility between yard movements and showroom counters.

**StockRoom v1.0.0** solves this by making an **append-only PostgreSQL stock movement ledger** the single source of truth. Every receipt, issue, transfer leg, reversal, and approved count adjustment writes an immutable movement row and atomically updates the `stock_balances` projection inside the same database transaction. After commit, Socket.io broadcasts versioned `stock.updated` events to company- and role-scoped rooms so showroom screens reflect yard stock changes in real time without page refresh.

---

## 2. System Architecture

| Layer | Technology | Responsibility |
|---|---|---|
| **HTTP API & Validation** | Node.js, TypeScript, Express, Zod | Strict UUID/payload validation, role authorization, company scoping, REST endpoints under `/api/v1`. |
| **Real-Time Transport** | Socket.io (`api/src/realtime.ts`) | Authenticated WebSocket handshakes, company/item/role room isolation, post-commit `stock.updated` emits, reconnect resync support. |
| **Database & Integrity** | PostgreSQL 16 (`api/sql/001`–`007`) | Append-only ledger (`stock_movements`), `UPDATE`/`DELETE` immutability triggers, `CHECK (qty_base >= 0)`, `FOR UPDATE` row locks, idempotency unique indexes, monotonic `balance_version`. |
| **Async Data Import** | Redis 7 + BullMQ | Background ingestion of `KBM_ITEMMASTER_17NOV.xlsx` (6,512 rows) with deterministic row-level outcome reporting and idempotent replay. |
| **Live Frontend** | React 19, TypeScript, Vite (`web/`) | Real-time Stock Monitor subscribing to `stock.updated` events, cross-tab live updates, role-based `GOOD`-only preview, and one-click ledger reconciliation check. |
| **Hosting & Migrations** | Render + Docker Compose | Auto-runs pending SQL migrations on startup (`src/migrate.ts`), boots BullMQ worker when `REDIS_URL` is present, serves HTTP + Socket.io on a single port. |

### Database Migrations Applied (`api/sql/`)

1. `001`–`002`: Immutable ledger (`stock_movements`), balance projection (`stock_balances`), and data-load job/row reporting tables.
2. `003_purchase_orders.sql`: Purchase orders, PO lines, receipts, and weighbridge receipt lines.
3. `004_inventory_foundation.sql`: Company-scoped sites, locations, and inventory foundation schema.
4. `005_transfer_workflow.sql`: Two-step inter-site transfer headers and lines.
5. `006_counts.sql`: Blind count sessions, count lines, approval metadata, and variance audit fields.
6. `007_realtime_version.sql`: Monotonic `balance_version` column on `stock_balances` for real-time ordering and reconnect resync.

---

## 3. BRD Compliance & Verification Evidence

All **17 automated integration tests across 6 suites** pass locally (`npm test`, `pass 17 / fail 0`, ~4.1s total runtime), and `npx tsc --noEmit` and `web` production builds (`tsc -b && vite build`) pass with zero errors.

| Target / BRD Ref | Requirement | Verification Result |
|---|---|---|
| **T2 / Acc 7** | Load all 6,512 rows from `KBM_ITEMMASTER_17NOV.xlsx` with row report and idempotent second run | **Passed** (`tests/data-load.test.ts`, ~2.9s, zero duplicate movements on replay). |
| **T3, T4 / Acc 3** | 50 simultaneous mixed receipts & issues on one item, zero negative stock, zero lost updates, `< 5s` | **Passed** (`tests/realtime-concurrency.test.ts`, completed in **726 ms**, excess issues cleanly rejected with `409 INSUFFICIENT_STOCK`). |
| **T5** | Real-time Socket.io event delivered to second client within 3 seconds of commit | **Passed** (local test **326 ms**; live Render WebSocket smoke test **403 ms**). |
| **T6** | Dropped socket reconnects and resyncs missed balance updates within 3 seconds | **Passed** (`tests/realtime-concurrency.test.ts`, resynced in **49 ms** with updated `balance_version`). |
| **T7 / Acc 1** | Strict cross-company isolation across REST endpoints and Socket.io room subscriptions | **Passed** across ledger, PO, counts, and realtime tests (cross-company socket join rejected with `FORBIDDEN_COMPANY`). |
| **T8 / R9, R10** | Ledger immutability — `UPDATE` and `DELETE` on `stock_movements` blocked | **Passed** (`tests/ledger.test.ts`). |
| **T9** | Exact reconciliation: `stock_balances` equals `SUM(stock_movements)` (qty, pieces, weight) | **Passed** after 50-parallel concurrency stress test via direct SQL sum and `GET /api/v1/ledger/reconcile` (0 differences). |
| **T11 / Acc 5, 6** | Over-receipt blocked under concurrency; two-step transfer cannot be received twice | **Passed** (`tests/purchase-orders.test.ts` with 10 concurrent receipts; `tests/transfers.test.ts`). |
| **T12 / Acc 9** | Blind count masks expected qty; Showroom Manager blocked above 0.5%; Admin approval posts `COUNT_ADJUSTMENT` | **Passed** (`tests/counts.test.ts` + live Render 5-step smoke test). |
| **T13 / Acc 2** | Showroom roles never see `SECONDS` or `SCRAP` stock in REST responses or Socket.io events | **Passed** across `ledger.test.ts`, `counts.test.ts`, and `realtime-concurrency.test.ts`. |

---

## 4. Key Engineering Challenges Solved

1. **PostgreSQL Connection-Pool Deadlock Under 50 Parallel Writes:**  
   During the 50-parallel-entry test with Socket.io active, `pg.Pool` (default 10 connections) deadlocked because post-commit `emitStockUpdatedForMovements` requested a second pool connection before the outer transaction released its client in `finally`. Passing the already-checked-out post-commit `PoolClient` into `emitStockUpdatedForMovements` capped every request at one connection and brought 50-parallel execution down to **726 ms**.
2. **Migration Synchronization for CI and Cloud Startup:**  
   Early team PRs added Prisma-era SQL files outside `api/sql/`. Syncing them into idempotent (`IF NOT EXISTS`) sequential migrations (`004`–`007`) and stripping UTF-8 BOM headers allowed Render to apply the full schema automatically on boot.
3. **Strict Server-Side Blind Masking & Role Guarding:**  
   Blind counts strip `expected_qty_base` and variance fields on the server during `COUNTING` and for counter roles, preventing accidental leaks through network inspection while enforcing no self-approval and `> 0.5%` Administrator-only approval.

---

## 5. Team Contributions

After a fourth teammate became inactive after Week 1, the three remaining members redistributed all Week 2–4 milestones to cover the full BRD scope:

- **Dipankar Vikrant:** Immutable stock ledger API & reconciliation, BullMQ 6,512-row Excel data loader, Purchase Order receiving & weighbridge variance checks, Blind Counts & Approvals API, SQL migration auto-runner & Render deployment, Socket.io real-time server & 50-parallel concurrency test suite, Live Stock Monitor frontend (`web/`), and final submission documentation.
- **Khushi Agarwal:** Company-scoped inventory foundation schema (`PR #12`), Two-Step Inter-Site Transfer workflow (`PR #13`), Change Request response & `v1.0.0` release coordination.
- **Devesh:** Company isolation & BRD verification, and Week 4 Live Presentation Rehearsal coordination.

---

## 6. Known Limitations & Release 2 Roadmap

- **Authentication:** Release 1.0 uses request/handshake identity headers (`x-company-id`, `x-actor-id`, `x-role`, defaulting missing roles to lowest-privilege `SHOWROOM_STAFF`) to keep staging testing fast; Release 2 will replace header context with signed JWT sessions backed by `staff.active` checks (`D8`, `R4`).
- **Ledger `TRUNCATE` Guard:** Peer review noted that row-level `BEFORE UPDATE OR DELETE` triggers do not intercept `TRUNCATE`; adding a `BEFORE TRUNCATE` statement trigger is queued as a minor hardening step.
- **Multi-Instance Socket.io Scaling:** Current deployment runs a single Render instance (`WEB_CONCURRENCY=1`); adding `@socket.io/redis-adapter` will enable horizontal scaling across multiple API instances.
- **Client Open Points (`OP1`–`OP5`):** Conversion directions, negative opening quantity policy, and weighbridge over-receipt tolerance remain isolated in configuration pending final client sign-off.
