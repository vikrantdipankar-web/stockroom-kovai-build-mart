# StockRoom — Kovai Build Mart Inventory Platform

StockRoom is an append-only, multi-site inventory ledger and real-time stock tracking system built for **Kovai Build Mart**. It eliminates yard-vs-books stock mismatches using an immutable PostgreSQL ledger, atomic concurrency guards, purchase order receiving, two-step inter-site transfers, blind stock counts with approval limits, and live Socket.io updates.

- **Live Staging API (Render):** https://stockroom-api-dipankar.onrender.com  
- **Health Check:** https://stockroom-api-dipankar.onrender.com/api/v1/health
## Live Staging Deployment

- **Frontend (Static Site):** https://stockroom-web-dipankar.onrender.com
- **Backend API:** https://stockroom-api-dipankar.onrender.com
- **API Health Check:** https://stockroom-api-dipankar.onrender.com/health

> **Note:** The backend runs on Render's free tier and may take 20–30 seconds to wake up on the first request. Once awake, the workspace status badge switches to **Socket.io Live**.


---

## Tech Stack

- **Backend API:** Node.js, TypeScript, Express, Zod, Socket.io
- **Database:** PostgreSQL 16 (raw SQL migrations in `api/sql/001`–`007`, immutable ledger triggers, `FOR UPDATE` concurrency locks)
- **Background Jobs:** Redis 7 + BullMQ (6,512-row Excel item master import & row-level report)
- **Frontend:** React 19, TypeScript, Vite, Socket.io Client (`web/`)
- **Testing & Deployment:** Node test runner (`tsx --test`, 17 automated tests across 6 suites), Docker Compose, Render

---

## Key Features Implemented

1. **Immutable Stock Movement Ledger (`api/src/ledger.*`)**
   - Append-only `stock_movements` table protected by database triggers against `UPDATE`/`DELETE` (`T8`).
   - Atomic balance projection (`stock_balances`) with non-negative stock enforcement, monotonic `balance_version`, idempotency keys, reversals, and reconciliation endpoint (`GET /api/v1/ledger/reconcile`, `T9`).
   - Company-scoped isolation (`T7`) and strict `GOOD`-only visibility for showroom roles (`T13`).
2. **Idempotent Item Master Data Load (`api/src/data-load.*`)**
   - BullMQ worker parses all 6,512 rows of `KBM_ITEMMASTER_17NOV.xlsx`, generates a full row-level outcome report, and replays idempotently with zero duplicate movements (`T2`, `Acc 7`).
3. **Purchase Order Receiving (`api/src/purchase-order.*`)**
   - Supports partial receipts, row-locked concurrency guards rejecting over-receipts (`409 OVER_RECEIPT`, `T11`), steel pieces + weighbridge net weight tracking, and automatic `> 0.5%` variance flagging.
4. **Two-Step Inter-Site Transfers (`api/src/transfer.*`)**
   - Dispatches stock into system transit (`TRANSFER_OUT` / `TRANSIT_IN`) and receives into the destination (`TRANSIT_OUT` / `TRANSFER_IN`) with strict state guards preventing double-receipt (`Acc 6`, `T11`).
5. **Blind Counts & Approval Workflow (`api/src/count.*`)**
   - Server-side blind masking hides `expected_qty_base` while counting (`R24`).
   - Exact matches auto-complete with zero ledger impact; variances enter `PENDING_APPROVAL` without locking stock.
   - Enforces `<= 0.5%` limit for Showroom Managers / Yard Supervisors, Admin-only approval above `0.5%` or when expected is `0` (`T12`), no self-approval, and atomic `COUNT_ADJUSTMENT` posting.
6. **Real-Time Socket.io Updates & Concurrency (`api/src/realtime.ts`, `web/`)**
   - Post-commit `stock.updated` broadcasts scoped to `company:{companyId}` and item rooms, blocking cross-company joins (`T7`) and filtering `SECONDS`/`SCRAP` out of showroom sockets (`T13`).
   - Live two-tab React stock screen updates without page refresh and resyncs automatically on reconnect (`T5`, `T6`).
   - Verified under 50 parallel mixed receipts and issues on a single item with zero negative stock, sub-second completion, and zero reconciliation drift (`T3`, `T4`, `T9`).

---

## Project Structure

    stockroom-kovai-build-mart/
    ├── api/
    │   ├── sql/          # Sequential PostgreSQL migrations (001 through 007)
    │   ├── src/          # Express routes, services, BullMQ worker, Socket.io server
    │   └── tests/        # 6 integration test suites (17 automated tests)
    ├── web/              # React + Vite live stock monitor frontend
    ├── docs/
    │   ├── design.md                # System design & BRD traceability
    │   ├── decisions.md             # Architecture decision log
    │   ├── submission-checklist.md  # Week 4 release & walkthrough checklist
    │   └── final-report.md          # Release 1.0 final project report
    └── docker-compose.yml           # Local PostgreSQL 16 + Redis 7

---

## Quick Start (Local Development)

### 1. Start PostgreSQL and Redis

    docker compose up -d

### 2. Configure and Run the API

    cd api
    npm install
    # Ensure api/.env contains DATABASE_URL and REDIS_URL
    npx tsc --noEmit
    npm start

The API and Socket.io server start on `http://localhost:4000` and automatically apply pending SQL migrations on startup.

### 3. Run All 17 Automated Tests

    cd api
    npm test

### 4. Run the Live Stock Frontend (Two-Tab Demo)

    cd web
    npm install
    npm run dev

Open the local Vite URL in two browser tabs side by side, confirm the green **Socket.io Live** badge, and post a movement in Tab 1 to watch Tab 2 update immediately without refreshing.

---

## Core API Endpoints (`/api/v1`)

All endpoints require `x-company-id` (UUID), `x-actor-id` (UUID), and `x-role` headers.

| Module | Endpoints |
|---|---|
| Health | `GET /health`, `GET /api/v1/health` |
| Ledger & Stock | `POST /api/v1/movements`, `POST /api/v1/movements/:id/reverse`, `GET /api/v1/movements`, `GET /api/v1/stock`, `GET /api/v1/ledger/reconcile` |
| Data Load | `POST /api/v1/data-load/import`, `GET /api/v1/data-load/jobs/:id` |
| Purchase Orders | `POST /api/v1/purchase-orders`, `GET /api/v1/purchase-orders/:id`, `POST /api/v1/receipts` |
| Transfers | `POST /api/v1/transfers`, `POST /api/v1/transfers/:id/dispatch`, `POST /api/v1/transfers/:id/receive` |
| Blind Counts | `POST /api/v1/counts`, `GET /api/v1/counts/:id`, `POST /api/v1/counts/:id/submit`, `POST /api/v1/counts/:id/approve`, `POST /api/v1/counts/:id/reject` |

---

## Team

- **Dipankar Vikrant** — Ledger, BullMQ Data Load, PO Receiving, Blind Counts & Approvals, Real-time Socket.io & 50-Parallel Concurrency Suite, Live Stock UI, Render Deployment
- **Khushi Agarwal** — Company-Scoped Inventory Schema, Two-Step Transfers Workflow, Change Request & `v1.0.0` Release Coordination
- **Devesh** — Company Isolation & BRD Verification, Live Presentation Rehearsal Coordination
