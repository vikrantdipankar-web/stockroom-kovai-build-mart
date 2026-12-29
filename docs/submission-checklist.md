# StockRoom (Kovai Build Mart) — Week 4 Submission & Staging Walkthrough Checklist

**Target Release:** `v1.0.0` (Tag by 31 Dec; Final Submission due Tue, 5 Jan)  
**Active Team:** Dipankar Vikrant, Khushi, Devesh  
**Live Staging API:** https://stockroom-api-dipankar.onrender.com

---

## 1. Five Final Submission Deliverables

| # | Deliverable | Status | Owner | What Is Ready / What Is Missing |
|---|---|---|---|---|
| 1 | **Source code** | In Progress | Dipankar (all team PRs) | All Week 1–4 features merged on `main` (17/17 tests passing). Missing: polished `README.md`, `TRUNCATE` trigger guard from peer review, and `v1.0.0` release tag (Khushi). |
| 2 | **Live deployment (Staging)** | In Progress | Dipankar | Backend API + PostgreSQL + Redis/BullMQ + Socket.io live on Render (`001`–`007` applied). Missing: polished frontend UI (`web/`) deployed to staging static site. |
| 3 | **Final project report** | To Do | Dipankar | Needs `docs/final-report.md` covering architecture, BRD compliance, 17-test verification evidence, and team contributions. |
| 4 | **Demo video (3–5 min)** | Pending UI | Dipankar | Record after staging frontend is live so the full walkthrough + two-tab Socket.io sync is shown end to end. |
| 5 | **Feedback video (1–2 min)** | To Do | Dipankar | Short reflection on what worked well, key challenges solved, and internship feedback. |

---

## 2. Client Walkthrough Steps on Staging (BRD Acceptance Checklist)

| Step | BRD Ref | Walkthrough Action | Backend / Automated Check | Staging UI / Walkthrough Status | Owner |
|---|---|---|---|---|---|
| 1 | Acc 1, T7 | Verify Company B cannot read Company A stock or subscribe to Company A Socket.io rooms | Passing (`counts`, `ledger`, `purchase-orders`, `realtime-concurrency`) | Ready to demo via API/headers | Dipankar / Devesh |
| 2 | Acc 2, T13 | Switch to `SHOWROOM_STAFF` and verify `SECONDS` and `SCRAP` never appear in stock or live events | Passing (`ledger`, `counts`, `realtime-concurrency`) | Ready in `web/` role switcher | Dipankar |
| 3 | Acc 3, T3, T4, T9 | Run 50-parallel-entry concurrency test and ledger reconciliation check (`stock_balances = SUM(stock_movements)`) | Passing (50 parallel ops in <1s, 0 negative stock, 0 diffs) | Ready (T9 button in `web/` + test output) | Dipankar |
| 4 | Acc 4, T10 | Verify steel piece count and weight stay in agreement alongside base quantity | Supported in ledger (`qty_base`, `pieces`, `weight_kg`) | Confirm demo scenario before walkthrough | Dipankar / Devesh |
| 5 | Acc 5, T11 | Create PO, post partial receipt, confirm over-receipt is rejected (`409 OVER_RECEIPT`), and verify weighbridge >0.5% variance flag | Passing (`purchase-orders.test.ts`) | Needs staging UI tab or walkthrough script | Dipankar |
| 6 | Acc 6, T11 | Create transfer, dispatch to transit, receive at destination, and confirm receiving twice is blocked | Passing (`transfers.test.ts`) | Needs staging UI tab or walkthrough script | Khushi / Dipankar |
| 7 | Acc 7, T2 | Run 6,512-row `KBM_ITEMMASTER_17NOV.xlsx` data load and verify row report + idempotent second run | Passing (`data-load.test.ts`) | Ready to demonstrate via API/report | Dipankar |
| 8 | Acc 9, T12 | Open blind count (expected hidden), submit variance (`PENDING_APPROVAL`), block Showroom Manager on >0.5% (`403`), approve as Admin (`COUNT_ADJUSTMENT`) | Passing (`counts.test.ts` + Render smoke test) | Needs staging UI tab or walkthrough script | Dipankar |
| 9 | T5, T6 | Open staging frontend in two browser tabs, post a movement in Tab 1, confirm Tab 2 updates live without refresh | Passing (`realtime-concurrency.test.ts` + Render 403ms smoke test) | Ready in `web/` once deployed to staging | Dipankar |

---

## 3. Team Coordination & Sign-Off Checks

- [ ] **Peer code review (Weeks 3–4):** Review a PR from Team No 7 and submit on LogicVeda.
- [ ] **Change request reply & `v1.0.0` tag:** Coordinated with **Khushi**.
- [ ] **Live presentation rehearsal:** Coordinated with **Devesh** (each member explains & can modify their own part).
- [ ] **Client walkthrough confirmation:** Run full walkthrough on staging with zero blocked steps and get confirmation from client contact / mentor.