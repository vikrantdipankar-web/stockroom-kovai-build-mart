# StockRoom Release 1.0: Design Document

| | |
|---|---|
| Client | Kovai Build Mart, Coimbatore |
| Source requirements | BRD LV/DEL/BRD/2026-116 v1.0; `KBM_ITEMMASTER_17NOV.xlsx`; `KBM_document_formats.pdf`; Phase 1 brief |
| Status | **DRAFT v0.2. Not approved.** Approval is recorded only in section 5, after written confirmation in the Team Workspace |
| Decision log | [decisions.md](decisions.md) |

**How to read this document.** Every statement carries one of three labels:

- **[BRD Rn / rule n / OPn / Acc n]**: a confirmed requirement, with its BRD reference (R = requirement, rule = section 11, OP = open point in section 15, Acc = section 12 acceptance point).
- **[PROPOSED Dn]**: a technical decision made by the team, not yet agreed. Each has an entry in the decision log.
- **[OPEN Qn]**: information missing from the BRD or the data. Not assumed. Listed in [4.8](#48-risks-and-open-points).

## Contents

1. [Main tables](#1-main-tables)
2. [Supporting tables](#2-supporting-tables)
3. [Movement ledger](#3-movement-ledger)
4. [Detailed design](#4-detailed-design)
   - [4.1 Company scoping and access rules](#41-company-scoping-and-access-rules)
   - [4.2 Units, conversions and rounding](#42-units-conversions-and-rounding)
   - [4.3 State machines](#43-receiving-transfers-counts-state-machines)
   - [4.4 Cutting and offcuts](#44-cutting-and-offcuts)
   - [4.5 Data loading](#45-data-loading-approach)
   - [4.6 Real-time updates](#46-real-time-updates)
   - [4.7 Measurable targets](#47-measurable-targets)
   - [4.8 Risks and open points](#48-risks-and-open-points)
5. [Approval](#5-approval)

---

## 1. Main tables

Every table below carries `company_id` (NOT NULL). Every query is filtered by it on the server. A record from another company returns "not found" **[BRD R3, Annexure A.2, Acc 1]**.

| Table | One line |
|---|---|
| `companies` | One row per tenant; Kovai Build Mart is the first, and everything else hangs off `company_id`. |
| `sites` | Showrooms and yards (Gandhipuram, Saibaba Colony, Singanallur, Ukkadam, Kalapatti), with a type and an active flag. |
| `locations` | Bays, racks, godowns and the offcut pile inside a site; stock and offcuts are held at a location. |
| `staff` | One login per person (hashed password, active flag), with one role and a link table (`staff_sites`) to the sites they may act at. |
| `items` | The item master: name, category, brand, grade or size, HSN as text, base unit, code unique within the company, discontinued flag. |
| `movements` | The append-only stock ledger: every stock change is one immutable row, and stock on hand is derived from it. |

### 1.1 Entity relationship diagram

All foreign keys are company-scoped composite keys, see [4.1](#41-company-scoping-and-access-rules). Only key columns are shown.

```mermaid
erDiagram
    companies ||--o{ sites : has
    companies ||--o{ staff : employs
    companies ||--o{ items : owns
    sites ||--o{ locations : contains
    staff ||--o{ staff_sites : works_at
    sites ||--o{ staff_sites : staffed_by
    items ||--o{ item_units : has_units
    items ||--o{ movements : moved
    sites ||--o{ movements : at
    locations ||--o{ movements : at
    staff ||--o{ movements : made_by
    movements ||--o| movements : reversed_by
    items ||--o{ stock_balances : projected
    locations ||--o{ stock_balances : held_at
    suppliers ||--o{ purchase_orders : supplies
    purchase_orders ||--o{ po_lines : has
    po_lines ||--o{ receipt_lines : received_by
    receipts ||--o{ receipt_lines : has
    transfers ||--o{ transfer_lines : has
    counts ||--o{ count_lines : has
    cuts ||--o{ offcuts : produces
    regrades ||--o{ movements : posts
    import_jobs ||--o{ import_rows : reports

    companies { uuid id PK }
    sites { uuid id PK
            uuid company_id FK }
    locations { uuid id PK
                uuid company_id FK
                uuid site_id FK }
    staff { uuid id PK
            uuid company_id FK
            text role }
    staff_sites { uuid company_id FK
                  uuid staff_id FK
                  uuid site_id FK }
    items { uuid id PK
            uuid company_id FK
            text code
            uuid base_unit_id }
    item_units { uuid id PK
                 uuid company_id FK
                 uuid item_id FK
                 decimal factor_to_base }
    movements { uuid id PK
                uuid company_id FK
                uuid item_id FK
                uuid location_id FK
                decimal qty_base
                uuid reverses_id FK }
    stock_balances { uuid company_id FK
                     uuid item_id FK
                     uuid location_id FK
                     text grade
                     decimal qty_base }
    suppliers { uuid id PK
                uuid company_id FK }
    purchase_orders { uuid id PK
                      uuid company_id FK
                      uuid supplier_id FK
                      uuid site_id FK }
    po_lines { uuid id PK
               uuid company_id FK
               uuid po_id FK
               uuid item_id FK }
    receipts { uuid id PK
               uuid company_id FK
               uuid po_id FK }
    receipt_lines { uuid id PK
                    uuid company_id FK
                    uuid receipt_id FK
                    uuid po_line_id FK }
    transfers { uuid id PK
                uuid company_id FK
                uuid from_site_id FK
                uuid to_site_id FK }
    transfer_lines { uuid id PK
                     uuid company_id FK
                     uuid transfer_id FK
                     uuid item_id FK }
    counts { uuid id PK
             uuid company_id FK
             uuid site_id FK }
    count_lines { uuid id PK
                  uuid company_id FK
                  uuid count_id FK
                  uuid item_id FK }
    cuts { uuid id PK
           uuid company_id FK
           uuid site_id FK }
    offcuts { uuid id PK
              uuid company_id FK
              uuid item_id FK
              uuid location_id FK }
    regrades { uuid id PK
               uuid company_id FK
               uuid item_id FK }
    import_jobs { uuid id PK
                  uuid company_id FK }
    import_rows { uuid id PK
                  uuid company_id FK
                  uuid import_job_id FK }
```

---

## 2. Supporting tables

| Table | One line |
|---|---|
| `staff_sites` | Which sites a staff member may act at. Read access is company-wide **[BRD R1, R2]**. |
| `item_units` | Other units per item with a conversion factor to the base unit, stored with a stated direction. |
| `suppliers` | Cleaned supplier names with aliases from the client file. |
| `purchase_orders`, `po_lines` | Ordered quantity per item and site; the ceiling for receiving. |
| `receipts`, `receipt_lines` | Part deliveries against a PO line, with weighbridge slip, gross, tare, net and invoice weight. |
| `transfers`, `transfer_lines` | Two-step dispatch and receive with a status; stock in transit sits between the two steps. |
| `counts`, `count_lines` | Blind counts, the difference, and an approval that creates the adjustment movement. |
| `offcuts` | Usable remaining lengths by item, length and yard location. |
| `stock_balances` | A derived projection of stock on hand per item, site, location and grade, updated in the same transaction as the movement. |
| `import_jobs`, `import_rows` | Background load of the item file, with a row-by-row result: LOADED, CORRECTED, or LEFT_OUT with a reason. |

**Additions beyond v0.1 [PROPOSED D1].** Two tables are added because a requirement needs a place to hold pending work that a movement cannot (a movement is final the moment it exists):

| Table | One line |
|---|---|
| `cuts` | One cutting event: source bar, cut pieces issued, offcut produced, any automatic scrap (R31 to R33). |
| `regrades` | A request to move stock from good to seconds or scrap, with its approval state (R36, rule 7). |

Not in this release's table list, deferred: store requests to the yard (R21, priority S) and store-to-store transfers (R22, priority C, **[OPEN Q4]**, OP2). `transfers` is designed so that R22 needs no schema change.

### 2.1 Conventions for every table

- `id uuid` primary key; `company_id uuid NOT NULL`; `created_at timestamptz`; `created_by` (staff) where a person acts.
- Every table also has `UNIQUE (company_id, id)` so that child tables can reference it with a composite foreign key (see 4.1).
- Quantities are `numeric(14,3)`; money is `numeric(14,4)`. No floating-point type is used in the database or in application arithmetic (see 4.2).
- Nothing is deleted. Items, users and sites get `active = false` **[BRD rule 10, R8]**. Ledger rows cannot be updated or deleted at all.

### 2.2 Table specifications

Columns listed are the important ones. "FK" always means a composite `(company_id, x_id)` reference.

**`companies`**: purpose: the tenant. PK `id`. Columns: `name`, `code`, `active`. Unique: `code`. No `company_id` (it is the root). Index: none beyond the PK.

**`sites`**: purpose: showroom or yard. Columns: `code`, `name`, `type` (SHOWROOM, YARD, TRANSIT), `active`. FK: `company_id` to `companies`. Unique: `(company_id, code)`. Each company has one system site of type TRANSIT used for stock on the vehicle **[PROPOSED D6]**, **[BRD R19]**.

**`locations`**: purpose: bay, rack, godown, offcut pile. Columns: `site_id`, `code`, `name`, `type` (BAY, RACK, GODOWN, OFFCUT, TRANSIT), `active`. FK: `(company_id, site_id)` to `sites`. Unique: `(company_id, site_id, code)`. Every site has a default location so that stock is never held at "no location" **[PROPOSED]**.

**`staff`**: purpose: login and role. Columns: `name`, `username`, `password_hash`, `role` (ADMINISTRATOR, YARD_SUPERVISOR, PURCHASE, SHOWROOM_MANAGER, SHOWROOM_STAFF, VIEWER), `active`. Unique: `(company_id, username)`. Index: `(company_id, active)`. One role per person **[BRD R1, section 6]**. Deactivation takes effect on the next request **[BRD R4, PROPOSED D8]**.

**`staff_sites`**: purpose: where a person may act. PK: `(company_id, staff_id, site_id)`. FKs to `staff` and `sites`.

**`items`**: purpose: item master **[BRD R5]**. Columns: `code`, `name`, `category`, `brand`, `grade_or_size`, `hsn` (text), `base_unit_id`, `standard_length_m` (nullable), `min_offcut_m` (nullable), `discontinued`, `active`. Unique: `(company_id, code)`. Indexes: `(company_id, active)`; trigram GIN on `lower(name)` filtered by company for search **[BRD R7]**; `(company_id, category)`. Variants: **[OPEN Q1]**, see below.

**`item_units`**: purpose: alternate units **[BRD R6]**. Columns: `item_id`, `unit_code`, `factor_to_base numeric(18,8)` meaning "base units in one of this unit" (direction is fixed by the column name and is never inferred). Unique: `(company_id, item_id, unit_code)`. Conversions are per item, so brand differences for the same steel size are handled by having a separate item per brand **[BRD R6 remark]**.

**`movements`**: see section 3.

**`stock_balances`**: purpose: projection of the ledger. PK: `(company_id, item_id, site_id, location_id, grade)`. Columns: `qty_base numeric(14,3) CHECK (qty_base >= 0)`, `pieces numeric(14,3) CHECK (pieces >= 0)` (nullable, steel and similar), `weight_kg numeric(14,3)` (nullable), `last_movement_id`, `updated_at`. FKs to `items`, `sites`, `locations`. Index: `(company_id, item_id)` for the one-screen view of all five sites **[BRD section 4]**.

**`suppliers`**: purpose: cleaned supplier master. Columns: `name`, `aliases text[]`, `active`. Unique: `(company_id, lower(name))`. The 15 raw spellings in the file collapse by an alias map agreed with the client (4.5).

**`purchase_orders`**: purpose: paper POs today **[BRD R14]**. Columns: `po_no`, `supplier_id`, `site_id`, `status`, `ordered_at`. Unique: `(company_id, po_no)`. Index: `(company_id, status)`.

**`po_lines`**: columns: `po_id`, `item_id`, `ordered_qty_base`, `received_qty_base` (projection, see 4.3), `unit_id`. Check: `received_qty_base <= ordered_qty_base` **[BRD R16]**. Unique: `(company_id, po_id, item_id)` **[OPEN Q8]** whether one item may appear twice on a PO.

**`receipts`**: columns: `po_id`, `site_id`, `received_at`, `received_by`, `invoice_no`, `idempotency_key`. Unique: `(company_id, idempotency_key)`.

**`receipt_lines`**: columns: `receipt_id`, `po_line_id`, `item_id`, `qty_base`, `pieces`, `weighbridge_slip_no`, `gross_kg`, `tare_kg`, `net_kg`, `invoice_weight_kg`, `weight_variance_pct`, `weight_flag boolean`, `movement_id`. Check: `net_kg = gross_kg - tare_kg` where weighed **[BRD R17]**. The movement uses net weight **[BRD R17 remark]**.

**`transfers`**: columns: `transfer_no`, `from_site_id`, `to_site_id`, `truck_no`, `driver`, `status`, `dispatched_by/at`, `received_by/at`, `closed_by/at`, `close_note`, `idempotency_key`. Check: `from_site_id <> to_site_id`. Unique: `(company_id, transfer_no)`. Index: `(company_id, status)` for open shortfalls **[BRD R20]**. The transfer number is what prints on the yard transfer note (section 9).

**`transfer_lines`**: columns: `transfer_id`, `item_id`, `qty_dispatched_base`, `qty_received_base` (null until received), `pieces_out`, `pieces_in`, `weight_out_kg`, `weight_in_kg`, `weighbridge_slip_no`, `shortfall_reason`.

**`counts`**: columns: `site_id`, `scope_type` (RACK, ITEM_GROUP), `scope_ref`, `status`, `started_by/at`, `submitted_at`. Index: `(company_id, site_id, status)` **[BRD R23]**.

**`count_lines`**: columns: `count_id`, `item_id`, `location_id`, `counted_qty_base`, `expected_qty_base` (server-side only while the count is open), `difference_qty`, `difference_pct`, `status`, `approved_by/at`, `reason_code`, `note`, `adjustment_movement_id`.

**`cuts`**: columns: `site_id`, `source_item_id`, `source_offcut_id` (nullable), `cut_length_m`, `cut_count`, `delivery_slip_no`, `status`, `performed_by/at`.

**`offcuts`**: columns: `item_id`, `location_id`, `length_m numeric(10,3)`, `weight_kg`, `status` (AVAILABLE, USED, SCRAP), `cut_id`. Index: `(company_id, item_id, status, length_m)` for "at least this long" **[BRD R32]**.

**`regrades`**: columns: `item_id`, `site_id`, `from_grade`, `to_grade`, `qty_base`, `value_at_cost`, `reason_code`, `note`, `status`, `requested_by`, `approved_by`. Index: `(company_id, status)`.

**`import_jobs`**: columns: `source_name`, `file_sha256`, `status`, `total_rows`, `loaded`, `corrected`, `left_out`, `started_at`, `finished_at`, `error`. **`import_rows`**: columns: `import_job_id`, `source_row_no`, `row_hash`, `outcome` (LOADED, CORRECTED, LEFT_OUT), `reason_codes text[]`, `item_id`, `detail jsonb`. Unique: `(company_id, import_job_id, source_row_no)`.

### 2.3 Variants **[OPEN Q1]**

The Phase 1 brief says "items with variants and codes unique within the company". The BRD describes an item with a size or grade and a brand (R5) and says conversions differ by brand for the same size (R6). It does not mention variants. **Proposed [D2]:** each stockable variant (size, grade, brand) is one `items` row with its own unique `code`; no separate variants table in Release 1.0. If the mentor wants a parent/variant structure, a nullable `parent_item_id` can be added without changing the ledger, because `movements` always point at the stockable row.

---

## 3. Movement ledger

### 3.1 Why the ledger is the source of truth

Stock on hand is, by definition, the sum of signed movements. `stock_balances` is a **projection**: a cache that exists only so that "look up an item" is instant **[BRD section 10]** and so that the non-negative rule can be enforced with a row lock **[BRD R11, R13]**. If the two ever disagree, the ledger is right and the projection is rebuilt from it. A reconciliation query and job make disagreement visible (4.7). Nothing outside the movement-posting function writes to `stock_balances`.

### 3.2 Columns

| Column | Type | Note |
|---|---|---|
| `id` | uuid PK | |
| `company_id` | uuid NOT NULL | |
| `txn_id` | uuid | Groups the rows of one business event (e.g. both sides of a dispatch) |
| `item_id`, `site_id`, `location_id` | uuid | Composite FKs, same company |
| `grade` | enum GOOD, SECONDS, SCRAP | **[BRD R35]** |
| `qty_base` | numeric(14,3) | Signed, in the item's base unit, 3 decimals **[BRD rule 1]** |
| `pieces`, `weight_kg` | numeric(14,3), null | Signed; steel and similar **[BRD R28]** |
| `entered_qty`, `entered_unit`, `factor_used` | numeric, text, numeric | What the user typed, kept for audit (4.2) |
| `movement_type` | enum | OPENING, RECEIPT, ISSUE, DISPATCH_OUT, TRANSIT_IN, TRANSIT_OUT, TRANSFER_IN, COUNT_ADJUSTMENT, REGRADE_OUT, REGRADE_IN, CUT_OUT, OFFCUT_IN, OFFCUT_OUT, SCRAP_AUTO, REVERSAL |
| `reason_code` | enum, null | Fixed list: breakage, wastage in cutting, miscount, found, sample, theft suspected, other **[BRD rule 9]**. Required on COUNT_ADJUSTMENT and regrades; `other` needs `note` |
| `note` | text | |
| `ref_type`, `ref_id`, `ref_no` | text, uuid, text | Source document; for ISSUE, `ref_no` is the delivery slip number typed by the yard **[BRD 5.2]** |
| `unit_cost` | numeric(14,4), null | Cost per base unit for this receipt **[BRD rule 4]** |
| `actor_id` | uuid | Who **[BRD R10]** |
| `occurred_at` | timestamptz default now() | When, set by the server |
| `reverses_id` | uuid, null | Points at the original |
| `idempotency_key` | text | Unique per company |

### 3.3 Rules

1. **Append-only.** `BEFORE UPDATE OR DELETE` trigger on `movements` raises an exception; `UPDATE`, `DELETE` and `TRUNCATE` are revoked from the application database role; the migration role is separate **[BRD R9, R10, PROPOSED D3]**.
2. **No screen or endpoint overwrites a quantity.** The only write path to stock is `postMovements()`, which inserts movement rows and updates `stock_balances` in one transaction **[BRD R9]**.
3. **Corrections are reversing entries.** A reversal has `movement_type = REVERSAL`, the opposite sign, the same item, site, location and grade, and `reverses_id` set. `UNIQUE (company_id, reverses_id)` so a movement is reversed once. A reversal that would take a balance below zero is rejected like any other movement **[BRD R10, R11]**. Who may reverse: **[OPEN Q9]**; proposed Administrator only.
4. **Never below zero.** Inside the transaction each affected balance row is locked and updated with `UPDATE ... SET qty_base = qty_base + :delta WHERE qty_base + :delta >= 0`. Zero rows updated means the whole transaction rolls back with a business error. `CHECK (qty_base >= 0)` is the last line of defence **[BRD R11, R13, Acc 3]**. Rows for a transaction are locked in a fixed order (by balance key) to avoid deadlocks.
5. **Idempotent posting.** `UNIQUE (company_id, idempotency_key)`. A repeated request returns the original result and writes nothing **[BRD R40, Acc 6, Acc 7]**.
6. **Grade.** Availability shown to showrooms is computed from `grade = GOOD` only, in one shared query used by every route (lookup, stock endpoint, real-time event, transfer request) **[BRD R35, Acc 2]**.
7. **Company scoping.** Composite foreign keys make a movement's item, site, location and actor belong to the movement's company (4.1).
8. **Indexes:** `(company_id, item_id, site_id, occurred_at, id)` for the stock card with running balance **[BRD R12]**; `(company_id, txn_id)`; `(company_id, ref_type, ref_id)`; unique `(company_id, idempotency_key)`; unique `(company_id, reverses_id)`.

### 3.4 Failure scenarios

| Scenario | Behaviour |
|---|---|
| Two users issue the last 10 kg at once | One succeeds; the other's conditional update matches zero rows and receives "insufficient stock". No lost update **[BRD R13]** |
| Request retried after a dropped connection (yard mobile data) | Same `idempotency_key`, same result, no second movement |
| Database error mid-transaction | Whole transaction rolls back; no movement, no balance change, no event emitted |
| Projection disagrees with ledger | Reconciliation job reports it; balance is rebuilt from the ledger; the incident is logged. Never "fixed" by editing the balance |

---

## 4. Detailed design

### 4.1 Company scoping and access rules

**Company isolation [BRD R3, Annexure A.2, Acc 1].**

- `company_id` is taken from the authenticated session, never from the request body, path or query. All data access goes through a company-scoped data layer that adds the filter; a raw query helper is not exposed to route code **[PROPOSED D4]**.
- **Composite foreign keys prevent cross-company links.** Every business table has `UNIQUE (company_id, id)`. Every foreign key references `(company_id, parent_id)`, never `parent_id` alone. A row in company A therefore cannot point at a row in company B even if application code is wrong. In Prisma: `@@unique([companyId, id])` and `@relation(fields: [companyId, itemId], references: [companyId, id])`. Prisma does not generate the composite constraints for every case; they are added in the SQL migration and checked by a test that scans `information_schema` for any foreign key that does not include `company_id`.
- A request for another company's record returns **404 "not found"**, the same response as for a record that does not exist. 403 is not used for this case, so existence is not revealed.
- **Defence in depth [PROPOSED D4, mentor to confirm]:** PostgreSQL row-level security on every business table using a per-transaction setting `app.company_id`. This is optional for Release 1.0 because it adds complexity with Prisma and connection pooling; the composite keys and the scoped data layer are the minimum.
- Automated test: log in as a user of a second company and call every endpoint and Socket.io subscription with identifiers from the first company; expect "not found" or no event on every one **[Acc 1]**.

**Authentication [BRD section 10].** One login per person. Passwords hashed with a slow, salted algorithm (argon2id or bcrypt) **[PROPOSED D8]**; never logged or returned. Session mechanism (token type and lifetime) is the team's choice **[PROPOSED D8]**. Deactivating a user must stop access the same day **[BRD R4]**: each request checks `staff.active`, so no token outlives deactivation.

**Authorization is enforced on the server [BRD section 10].**

- **Read:** any authenticated user reads stock at all sites of their company **[BRD R2]**.
- **Write:** a write is allowed only if the user's role permits the action **and** the site named in the request is in `staff_sites` **[BRD R1, R2]**. For a transfer, the dispatch site must be the user's; receipt must be at the destination site.
- Role capabilities, from BRD section 6. The matrix is **[PROPOSED D9]** where it goes beyond that table:

| Capability | Admin | Yard Sup. | Purchase | Showroom Mgr | Showroom Staff | Viewer |
|---|---|---|---|---|---|---|
| Users, sites, settings | Yes | | | | | |
| Items, units, conversions, POs | | | Yes | | | |
| Receive against PO | Yes | Yes | | | | |
| Cut, dispatch transfer | | Yes | | | | |
| Receive transfer | | Yes | | Yes | | |
| Issue against delivery slip | | Yes | | | Yes | |
| Enter a count | | Yes | | Yes | Yes | |
| Approve count, within rule 6 limit | Yes | Yes | | Yes | | |
| Approve count above limit, regrade above limit | Yes | | | | | |
| Reverse a movement | Yes | | | | | |
| Read stock and reports | Yes | Yes | Yes | Yes | Yes | Yes |

Whether Purchase may also receive, and whether Showroom Staff may issue at a godown that is not theirs, are **[OPEN Q10]**.

### 4.2 Units, conversions and rounding

**Confirmed [BRD rule 1, R27]:** stock is held in the item's base unit to three decimal places; converted quantities are shown rounded and never stored rounded; any entry may be made in any unit the item allows; rounding must not create or lose stock.

**Design [PROPOSED D5]:**

- All arithmetic uses a decimal type (`numeric` in PostgreSQL, `Prisma.Decimal` / decimal.js in Node). JSON carries quantities as strings, not numbers. A lint rule or test forbids `parseFloat` and `Number()` on quantity fields.
- **Entry to base.** `qty_base = round_half_up(entered_qty × factor_to_base, 3)`, computed once, on the server, at the time of the entry. The stored `qty_base` is the truth. `entered_qty`, `entered_unit` and `factor_used` are stored on the movement so the audit can see exactly what was typed.
- **Never round-trip.** Stock is never derived by converting a displayed value back. A reversal copies the original stored `qty_base`, not a recomputation. Totals are sums of stored base values, so the ledger always adds up exactly.
- **Display.** Conversion from base to a chosen unit divides and rounds for display only (**[BRD R7]**); the screen shows the rounded value, the API also returns the exact base value.
- **Factor direction.** `factor_to_base` is "base units per 1 of this unit", always. The import never guesses direction (4.5).
- **Fractional piece counts.** A bag cannot be half a bag, but the file contains such values (for example 52.5 PCS). Base quantity allows three decimals by BRD rule 1; whether discrete units must be whole numbers is **[OPEN Q11]**.

**Steel: pieces and weight [BRD R28, R30, Acc 4].**

- Steel movements carry `qty_base`, `pieces` and `weight_kg`. Pieces and weight are both stored and both summed; neither is computed from the other after posting, so the audit difference that arose from converting one into the other cannot recur.
- A bundle received by weight has its piece count recorded with the receipt line **[BRD R28]**. Net weight is what is taken into stock **[BRD R17]**.
- Issue by piece: weight = pieces × standard weight per piece. Issue by kilo: pieces reduce by the standard piece weight, rounded, with any fraction reported, not discarded. These depend on the standard weight per metre by brand and diameter and on whether actual or standard weight is used **[OP1, OPEN Q2]**. **Base unit for TMT (kg or pieces) is not stated in the BRD [OPEN Q2]**; the sample file uses KGS for most steel rows, so kg is the likely choice, with pieces tracked in parallel.
- Reconciliation for steel checks both columns, see 4.7.

**Tiles [OP3, OPEN Q3]:** box or square foot as base unit is undecided, and boxes of one item may differ in coverage. Until answered, tiles are loaded in the file's own UOM.

**Regrade and value limits [BRD rule 7]:** "20 boxes, 100 kg or Rs. 10,000" are given for boxes, kilograms and cost only. Limits for pieces, metres or litres are **[OPEN Q12]**.

### 4.3 Receiving, transfers, counts state machines

#### Transfer API workflow in this increment

The allowed path is `DRAFT -> DISPATCHED -> RECEIVED`. Dispatch moves the quantity from the source location into the company's transit stock; receiving moves that same quantity from transit to the destination. The API rejects receiving a draft transfer and rejects any repeat or out-of-order transition. While dispatched, transfer responses include the outstanding in-transit quantity. Short receipts and closing remain outside this increment.

All transitions are server-side, run in one database transaction each, and write an audit trail through the movements and the `*_by`/`*_at` columns. Illegal transitions return a business error and change nothing.

#### Purchase order and receiving **[BRD R14 to R17, R29, Acc 5]**

PO statuses are **[PROPOSED D10]**; the BRD gives the behaviour but not the names.

```mermaid
stateDiagram-v2
    [*] --> OPEN : PO recorded
    OPEN --> PARTLY_RECEIVED : receipt posted
    PARTLY_RECEIVED --> PARTLY_RECEIVED : further receipt posted
    PARTLY_RECEIVED --> CLOSED : every line fully received
    OPEN --> CLOSED : every line fully received
    OPEN --> CANCELLED : cancelled before any receipt
    CLOSED --> [*]
    CANCELLED --> [*]
```

Posting a receipt, in one transaction:

1. Authenticate; check the receiving site is the user's; check `idempotency_key`.
2. Lock the `po_lines` row. Reject if `received_qty_base + new qty > ordered_qty_base` (over-receipt not allowed) **[BRD R16]**.
3. For weighed items: require slip number, gross and tare, and compute `net = gross - tare`; the movement quantity is the net weight **[BRD R17]**. Compute `variance_pct = |net - invoice_weight| / invoice_weight`; if above 0.5 percent set `weight_flag` and make it visible to Purchase **[BRD R29, rule 8]**. The flag does not block posting; the BRD says "flagged" **[OPEN Q13 to confirm]**.
4. Insert the RECEIPT movement (GOOD grade), update the balance, increment `received_qty_base`.
5. Commit; then emit the real-time event (4.6).

Failure cases: over-receipt, missing slip number, gross less than tare, inactive item, PO site differs from receiving site: all rejected with no change.

**[OPEN Q14]** For weighed items, the PO quantity and the net weight can differ by weighbridge tolerance in either direction. If the net weight is a little above the ordered weight, R16 refuses it. Whether a tolerance applies to the over-receipt check is not stated; the proposal is to apply none until the client says.

#### Transfers **[BRD R18 to R20, R30, rule 5, Acc 6]**

Statuses are **[PROPOSED D10]**.

```mermaid
stateDiagram-v2
    [*] --> DISPATCHED : sender dispatches
    DISPATCHED --> RECEIVED : destination receives, full quantity
    DISPATCHED --> RECEIVED_SHORT : destination receives, shortfall with reason
    RECEIVED_SHORT --> CLOSED : shortfall closed, note recorded
    RECEIVED --> CLOSED : closed automatically
    CLOSED --> [*]
```

- **Dispatch (one transaction):** for each line, `DISPATCH_OUT` at the sender's location and `TRANSIT_IN` at the company's TRANSIT site, same `txn_id`. Stock on the vehicle is therefore at neither site, and the stock endpoint returns it as `inTransit` **[BRD R19]**.
- **Receive (one transaction):** guard `UPDATE transfers SET status = ... WHERE id = :id AND status = 'DISPATCHED'`; zero rows means the transfer was already received, so receiving twice is impossible **[Acc 6]**. For each line, `TRANSIT_OUT` for the quantity that arrived and `TRANSFER_IN` at the destination. Receiving more than was dispatched is rejected **[OPEN Q15]**.
- **Shortfall:** the destination records what actually arrived; the difference needs a reason from the fixed list and stays as `RECEIVED_SHORT` (and in transit) until closed **[BRD R20]**.
- **Steel weight [BRD R30, rule 5]:** weight out and weight in are recorded. If the difference exceeds 0.5 percent, a note from the yard supervisor is required before the transfer can be closed. Showrooms have no weighbridge, so how weight is confirmed there is **[OP4]**; the proposal is to record the weight as optional for showroom receipt until answered.
- **What happens to shortfall stock when closed** (written off, returned, found later) is not stated **[OPEN Q16]**. Proposed: a reasoned `COUNT_ADJUSTMENT`-style movement approved at the limit in rule 6.
- **Cancelling a dispatched transfer** is not in the BRD **[OPEN Q17]**.

#### Counts and approvals **[BRD R23 to R26, rule 6, rule 9, Acc 9]**

```mermaid
stateDiagram-v2
    [*] --> COUNTING : count opened for a rack or item group
    COUNTING --> SUBMITTED : counter submits found quantities
    SUBMITTED --> WITHIN_LIMIT : difference up to 0.5 percent
    SUBMITTED --> ABOVE_LIMIT : difference above 0.5 percent
    SUBMITTED --> NO_DIFFERENCE : counted equals expected
    WITHIN_LIMIT --> APPROVED : showroom manager or yard supervisor approves
    ABOVE_LIMIT --> APPROVED : administrator approves
    WITHIN_LIMIT --> REJECTED : approver rejects
    ABOVE_LIMIT --> REJECTED : approver rejects
    APPROVED --> ADJUSTED : adjustment movement posted
    NO_DIFFERENCE --> [*]
    REJECTED --> [*]
    ADJUSTED --> [*]
```

(State is held per `count_lines`; the count header is complete when every line is in a final state.)

- **Blind count [BRD R24]:** the API for the counter role never returns `expected_qty_base` while the count is COUNTING or SUBMITTED. The field is omitted by the server, not hidden by the screen.
- **Partial counts [BRD R23]:** a count covers one rack or item group.
- **Selling continues [BRD R26, priority S]:** counting takes no lock on stock. The expected quantity is read server-side when the line is submitted. Movements between the count and the approval make the difference stale **[OPEN Q18]**; proposed: at approval time the system shows the current balance beside the count and the approver decides.
- **Approval limit [BRD rule 6]:** `|counted - expected| / expected <= 0.5%` can be approved by a showroom manager or a yard supervisor of that site; larger goes to an Administrator. A showroom manager's attempt on a larger difference is refused by the server **[Acc 9]**. When expected is zero the percentage is undefined; proposed: always Administrator **[OPEN Q19]**.
- The adjustment is a `COUNT_ADJUSTMENT` movement, posted only on approval, with a reason from the fixed list and a note when "other" **[BRD R25, rule 9]**. The counter does not approve their own count **[PROPOSED D9]**.

#### Cutting **[BRD R31 to R33]** and regrading **[BRD R35, R36]**

Cutting is described in 4.4. Regrading:

```mermaid
stateDiagram-v2
    [*] --> POSTED : within limit
    [*] --> PENDING_APPROVAL : above limit
    PENDING_APPROVAL --> POSTED : administrator approves
    PENDING_APPROVAL --> REJECTED : administrator rejects
    POSTED --> [*]
    REJECTED --> [*]
```

- A regrade of good to seconds or scrap needs a reason (fixed list) **[BRD R36]**. More than 20 boxes, 100 kg or Rs. 10,000 at cost in one entry needs an Administrator **[BRD rule 7]**. Value at cost uses the cost of the receipt the stock came from **[BRD rule 4]**; which receipt is used (first-in, average) is **[OPEN Q20]**.
- Posting: `REGRADE_OUT` from GOOD and `REGRADE_IN` to SECONDS or SCRAP, same `txn_id`. Seconds are valued at 50 percent of cost and scrap at nil until Accounts decide otherwise **[BRD rule 4]**; the percentages are configuration, not code.
- Regrading seconds back to good, or scrap to seconds, is not covered **[OPEN Q21]**; proposed: not allowed in Release 1.0.
- Seconds and scrap statement **[BRD R37, section 9]**: computed from `stock_balances` where grade is not GOOD, valued at cost; the cost-value column on the printed format shows 4,340 for 14 boxes of Ivory seconds, and whether that figure is cost or the 50 percent value is not clear **[OPEN Q22]**.

#### Opening-stock import

See 4.5.

### 4.4 Cutting and offcuts

**Confirmed:** cutting a bar or pipe produces the cut pieces issued and an offcut of the remaining length **[R31]**; offcuts are stock with item, length and yard location, searchable by "at least this long" **[R32]**; an offcut below the minimum becomes scrap automatically, 1 m for TMT bars and 0.5 m for pipes **[R33, rule 3]**; standard length 12 m for TMT and 6 m for pipes unless the item says otherwise **[rule 2]**; suggesting the offcut to use is "could have" **[R34, priority C]** and is not designed here.

**Design [PROPOSED D11]:**

- `items.standard_length_m` and `items.min_offcut_m` default from rules 2 and 3 and can be overridden per item.
- An offcut is one `offcuts` row (item, `length_m`, `weight_kg`, location of type OFFCUT in the yard, status). Its stock is also in the ledger so totals and the audit work: the offcut's weight is held in the OFFCUT location as GOOD grade.
- Cut transaction (one transaction, one `txn_id`):
  1. Source is either a full bar (a `CUT_OUT` of one standard length from the bar stock) or an existing offcut (`OFFCUT_OUT`).
  2. Cut pieces are issued (`ISSUE`) against the delivery slip number.
  3. Remainder = source length - cut length x count. If the remainder is at least the minimum, an `offcuts` row is created with `OFFCUT_IN`. If shorter, `SCRAP_AUTO` is posted to the SCRAP grade, with reason "wastage in cutting". If the remainder is zero, nothing is created.
  4. Weight and piece count are conserved: source weight = issued weight + offcut weight + scrap weight, to three decimals, with no rounding loss (4.2). The balance check in 4.7 verifies this.
- Weight of a length uses the standard weight per metre **[OP1]**.
- Whether an offcut is counted in the item's available stock shown to showrooms is **[OPEN Q23]**; proposed: shown separately as "offcuts", yard only.
- Offcut search: `GET` by item and `min_length`, ordered by shortest length that is long enough **[R32]**.

### 4.5 Data loading approach

**Source:** `KBM_ITEMMASTER_17NOV.xlsx`, one sheet `ITEMMASTER`, 6,512 data rows **[BRD section 8, Acc 7]**.

**Actual column headers, as found in the workbook:** `ITEM_NAME, GRP, BRAND, UOM, ALT_UOM, CONV, QTY_GP, QTY_SC, QTY_SN, QTY_UK, QTY_KP, RATE, HSN, SUPP`. There is no item-code column. The mapping of the five quantity columns to sites is inferred from the BRD site names and is **pending confirmation [OPEN Q24]**: QTY_GP Gandhipuram, QTY_SC Saibaba Colony, QTY_SN Singanallur, QTY_UK Ukkadam, QTY_KP Kalapatti. The BRD says the yard columns were overwritten from the yard spreadsheets and that steel yard figures are mixed kg and bundles **[BRD section 8, OP5]**.

#### 4.5.1 What a first profile of the file shows

These are measured on the file as received, to design against; they are not proposals.

| Observation | Measured | BRD said |
|---|---|---|
| Data rows | 6,512 | 6,512 |
| Distinct item names after upper-casing and collapsing spaces | 1,872 | "about 6,500 items" |
| Distinct raw item-name strings | 2,802 | |
| Distinct raw BRAND spellings / SUPP spellings | 31 / 15 | "abbreviations and misspellings" |
| GRP values (raw) | 34 including truncations such as HW, FIT, SAN, PAI, TIL, STE, ELE, CEM, PIP | "CEMENT, Cement, CEM" |
| GRP blank | 1,167 | "about 400 blank" |
| UOM values | NOS, Nos., PCS, BOX, KGS, KG, PKT, SQFT, MTR, TIN, LTR, COIL, RMT, MT, BAGS, BAG | BRD list has FT, which does not occur; PKT, TIN, COIL are not in the BRD list |
| ALT_UOM filled / CONV filled | 1,437 / 1,560 | "blank on most rows" |
| Rows with at least one negative site quantity | 378 | "negative figures" |
| RATE zero or blank | 306 | "about 300" |
| HSN blank | 946 | "about 900"; non-blank values are all four-digit integers |

Consequences for the design:

1. **Row identity.** The same item appears on many rows with different quantities, brands and HSN values (for example the same 2-inch CPVC elbow appears on at least five rows). Treating each row as a separate item would create about 4,600 duplicate items; merging them changes the item count the BRD mentions. **Which rows are the same item, and whether their quantities are added, is [OPEN Q25]**, to be agreed with Purchase before loading. Either way, **every one of the 6,512 rows gets exactly one outcome** **[BRD section 8, Acc 7]**.
2. **Mismatches with the BRD's description** (blank GRP 1,167 against 400; UOM values not listed) are raised to the client in the next question list, not corrected by assumption.

#### 4.5.2 Workflow

```mermaid
stateDiagram-v2
    [*] --> UPLOADED : file received
    UPLOADED --> REJECTED : file validation fails
    UPLOADED --> QUEUED : file validation passes
    QUEUED --> RUNNING : worker starts
    RUNNING --> RUNNING : chunk committed
    RUNNING --> FAILED : unrecoverable error
    FAILED --> QUEUED : retry
    RUNNING --> COMPLETED : all rows have an outcome
    REJECTED --> [*]
    COMPLETED --> [*]
```

1. **Upload and file validation (synchronous, fast).** Administrator or Purchase role only. Check: extension and content type are xlsx; size limit; the sheet exists; the header row equals the 14 headers above exactly (any missing or extra header rejects the file); row count is read and stored. Compute `file_sha256`. An identical file uploaded again is allowed and is a re-run (idempotency below), not an error.
2. **Background processing [Brief 2.7].** The upload creates an `import_jobs` row and enqueues a BullMQ job; the HTTP response returns the job id. Progress is polled or pushed to the uploader. The worker reads the file as a stream and processes rows in chunks (for example 250 rows per transaction), so a failure loses at most one chunk and progress is visible.
3. **Row-level validation and normalisation**, each rule recorded on the row when it changes something:
   - **Text:** trim, collapse spaces, upper-case for matching; the original text is kept in the row detail.
   - **GRP to category:** mapping table (HW, HAR, Har, Hardware to Hardware, and so on). Blank GRP: category set to "Unclassified" with outcome CORRECTED, or inferred from the item name; which is **[OPEN Q26]**.
   - **BRAND and SUPP:** alias maps agreed with the client; unmapped values are loaded as typed and listed in the report.
   - **HSN:** stored as text. Leading zeros cannot be recovered from a number; non-blank values are four digits, so validation is "digits only, length 4, 6 or 8" and anything else is reported. Blank HSN is allowed with a reason code (the BRD does not make HSN mandatory on load).
   - **RATE:** zero or blank loaded as unknown cost (null), not as zero, with reason code; it feeds `movements.unit_cost` for the opening movement only when known **[BRD rule 4]**.
   - **Quantities:** parsed as decimal from the cell text, never as a binary float; more than three decimals is rounded half-up to three and reported as CORRECTED **[BRD rule 1]**.
   - **Negative quantity:** cannot be stock **[BRD R11]**. Proposed: the site quantity is loaded as 0 and the row is CORRECTED with reason `NEGATIVE_QTY_NOT_LOADED`, the original value kept in `detail`. Alternative: LEFT_OUT. **[OPEN Q27]**, client agreement required because Accounts will check the report against the stock-take **[BRD R39]**.
4. **Unit normalisation.** A mapping table, agreed with the client, maps raw units to codes: KG, KGS to KG; NOS, Nos., PCS to one piece unit; BAG, BAGS to BAG; MTR, RMT to metre; others (BOX, SQFT, LTR, PKT, TIN, COIL) as themselves. **Open:** whether NOS and PCS are the same unit **[OPEN Q28]**; whether `MT` is metric tonne or metre, since "MT" and "MTR" both occur and the BRD abbreviation list gives RMT for running metre **[OPEN Q29]** (all steel rows with MT look like tonnes, but this is not proven).
   - **Conversions (`ALT_UOM`, `CONV`).** The direction is not stated in the file **[BRD section 8]**. The sample rows show both: TMT 12MM FE500D has NOS and 10.66, which matches kg per piece (2,132 kg for 200 pieces on the transfer-note example), while CEMENT PPC 50KG has KG and 0.02, which is 1/50, bags per kg. No single rule is safe. **Proposed: a conversion is loaded only when its direction is confirmed**, either by the client's answer per ALT_UOM pair or by a deterministic rule the client signs off; otherwise the item is loaded without the alternate unit and the row is CORRECTED with `CONVERSION_DIRECTION_UNCONFIRMED`. **[OPEN Q30]**, and OP1 for steel weights.
   - **Steel yard quantities [OP5].** Which yard quantities (QTY_UK, QTY_KP) are kg and which are bundles is unknown and cannot be inferred. **A quantity without a trustworthy unit is not loaded as stock [BRD section 8].** Proposed: for steel items, the yard quantities are LEFT_OUT with reason `UNIT_UNCONFIRMED_OP5` until MP and FB answer; the item rows themselves still load. The load is blocked from the production run until OP5 is closed ("before loading").
5. **Item and opening stock write (per chunk, one transaction):**
   - Upsert the `items` row by `(company_id, code)`. The code is generated, since the file has none: a deterministic function of the normalised identity chosen under Q25 **[OPEN Q25]**. The same input always yields the same code.
   - For each site with a loaded quantity above zero, post an `OPENING` movement (GOOD grade, default location of the site) through `postMovements()`, so opening stock obeys the same ledger rules as everything else.
6. **Row outcomes [Brief 2.7, BRD R39].**
   - `LOADED`: loaded exactly as in the file.
   - `CORRECTED`: loaded with one or more stated corrections; `reason_codes` and `detail` list each correction with the before and after values.
   - `LEFT_OUT`: not loaded (or its stock not loaded), with a reason.
   - `LOADED + CORRECTED + LEFT_OUT = total_rows = 6,512` is checked at job completion; a mismatch fails the job **[Acc 7]**.

#### 4.5.3 Idempotency **[BRD R40, Acc 7]**

- **Row key:** `source_key = sha256(company_id + source_name + source_row_no)`, and `row_hash = sha256(normalised row content)`.
- **Item write:** upsert on `(company_id, code)`; running the same file again finds the same codes and changes nothing.
- **Stock write:** the opening movement's `idempotency_key = 'import:' + source_key + ':' + site_code`. The unique index on `(company_id, idempotency_key)` makes a second load insert zero movements. Unique index on `(company_id, import_job_id, source_row_no)` protects the report itself.
- **Report on a second run:** the job records the same outcome for every row, with `detail.already_present = true` where no new write occurred, so the report totals 6,512 and the stock is unchanged **[Acc 7]**.
- **Changed file:** if `row_hash` for the same `source_row_no` differs from the stored one, the row is LEFT_OUT with reason `SOURCE_ROW_CHANGED` and reported. The BRD says the export is final, so this is a safeguard, not a feature **[BRD section 14]**.

#### 4.5.4 Summary and row-level report

- **Summary** (on `import_jobs`): totals by outcome, counts by reason code, rows per site loaded, number of negative quantities not loaded, number of conversions not loaded, duration.
- **Row report:** one line per source row: row number, item name, outcome, reason codes, before and after values, item code, movements created. Downloadable as CSV and viewable in the app. It is a Release 1.0 deliverable **[Annexure A.4]**.

#### 4.5.5 Failure and retry

| Failure | Behaviour |
|---|---|
| File invalid (headers, type, unreadable) | Job REJECTED before any row is read; message says why |
| Worker crashes mid-run | BullMQ retries the job; committed chunks are skipped because of idempotency; the job resumes |
| One row fails validation | The row is LEFT_OUT with a reason; the job continues |
| Database or Redis unavailable | Job marked FAILED with the error; manual or automatic retry (bounded attempts, backoff); no partial chunk persists |
| Same file started twice at once | One active job per company and source file; the second is refused until the first ends |

### 4.6 Real-time updates

**Confirmed:** when stock changes at a yard, a showroom viewing that item sees the new figure without refreshing; a few seconds' delay is acceptable; the yard connection drops in rain **[BRD section 10, Brief 2.8]**. Technology: Socket.io with Redis **[Annexure A.1]**.

**Design [PROPOSED D7]:**

- **Authentication on connect.** The socket handshake carries the same credential as the API. The server resolves the company and the user from it. The client never says which company it is.
- **Rooms are company-scoped.** `company:{companyId}` for broadcast, and `company:{companyId}:item:{itemId}` for item pages. A client can join only rooms of its own company; a join to any other room is ignored and logged. Because every room name starts with the server-resolved company, an event cannot cross companies **[Acc 1]**.
- **Redis.** Socket.io's Redis adapter lets more than one server instance share rooms. Any application key in Redis (cache, rate limit, locks, BullMQ queue names) is prefixed `c:{companyId}:` or, for global keys, `sys:`.
- **Event.** After the transaction commits, the server emits `stock.updated` with `{ itemId, siteId, grade-available quantity, inTransit, balanceVersion }`. The figure is read from the committed balance, filtered to GOOD grade for showroom users, with the same function that serves the REST endpoint **[Acc 2]**.
- **Missed events.** Emission is best-effort. Each balance has a monotonically increasing `balanceVersion`. On reconnect, the client re-fetches the stock for the items it is showing; this covers the connection drops.
- **Never sends** movements, costs, or another site's non-GOOD stock to showroom roles.

### 4.7 Measurable targets

The BRD gives the numeric values only where marked **[BRD]**. All other values are **proposed for mentor approval [PROPOSED D12]**; they are engineering targets for this project, not contractual service levels.

| # | Area | Target | Source | How it will be tested |
|---|---|---|---|---|
| T1 | Item lookup | `GET /api/v1/products?search=` on the full 6,512-row item master: 95th percentile server time under 200 ms at 20 concurrent users on the Render test instance | Proposed; BRD says "feel instant" (section 10) | Load test (k6 or autocannon) with 50 realistic search terms; assert the p95 in CI as a smoke threshold |
| T2 | Import | Full file loaded, 6,512 rows, in under 5 minutes on the test server, run twice with identical results | Proposed; BRD says "minutes, not hours" (section 10) | Timed integration run with the real file; assert duration, outcome totals equal 6,512, and a second run changes no movements **[Acc 7]** |
| T3 | Concurrency | 50 simultaneous entries on one item: final stock equals opening plus the entries accepted, none lost, none negative | **[BRD Acc 3]** | Automated test firing 50 parallel requests (mix of receipts and issues that would exceed stock); compare with the ledger sum |
| T4 | Concurrency latency | All 50 requests complete within 5 seconds | Proposed | Same test, timing recorded |
| T5 | Real-time | Event received by a second client within 3 seconds of commit, 95th percentile, same network | Proposed; BRD says "a few seconds" (section 10) | Test with two socket clients; client A posts, client B timestamps the event |
| T6 | Real-time reconnect | After a forced disconnect and reconnect, the client shows the current balance within 3 seconds | Proposed | Test: drop socket, post a movement, reconnect, assert value |
| T7 | Company isolation | Zero records readable across companies: every endpoint and socket join tested with another company's identifiers returns "not found" | **[BRD Acc 1]** | Automated suite across all routes; schema test that every foreign key includes `company_id` |
| T8 | Ledger immutability | Any UPDATE or DELETE on `movements` fails | **[BRD R9, R10]** | Test using the application role |
| T9 | Reconciliation | For every (company, item, site, location, grade), `stock_balances` equals the sum of `movements`, including pieces and weight; zero differences after every test run and after the import | Proposed | SQL reconciliation query in CI; also a scheduled job in production that raises an alert on any difference |
| T10 | Steel agreement | After receiving 2 tonnes of 12 mm bar, issuing by piece and by kilo, and cutting three bars, weight and piece count agree and offcuts exist | **[BRD Acc 4]** | Scripted scenario with assertions on both columns |
| T11 | Receipt limits | A receipt beyond the ordered quantity is refused; a transfer cannot be received twice | **[BRD Acc 5, Acc 6]** | API tests |
| T12 | Count limit | A showroom manager cannot approve a difference above 0.5 percent | **[BRD Acc 9]** | API test with each role |
| T13 | Seconds never shown | No route (stock, search, event, transfer request) reports seconds or scrap as available to a showroom | **[BRD Acc 2]** | Test each route with seconds stock present |

### 4.8 Risks and open points

#### Open points inherited from the BRD (section 15)

| BRD OP | Point | With | Due | Affects |
|---|---|---|---|---|
| OP1 | Standard weight per metre by brand and diameter; actual or standard weight | LN | 2 Dec | 4.2, 4.4, steel loading |
| OP2 | Direct showroom-to-showroom transfers | KS | 2 Dec | R22, transfers |
| OP3 | Tiles by box or by square foot | LN | 4 Dec | 4.2, units |
| OP4 | Weight confirmation at sites without a weighbridge | MP | 4 Dec | R30, transfers |
| OP5 | Steel yard quantities: kg or bundles | MP, FB | Before loading | 4.5 |
| OP6 | Tamil labels on yard screens | KS | Not fixed | UI |

#### New open questions raised by this design (to the client contact)

| ID | Question | Why it matters |
|---|---|---|
| Q1 | Are variants required as a separate structure, or is one row per size, grade and brand enough? | 2.3; the brief says "variants" |
| Q2 | What is the base unit for TMT bars: kg or pieces? | 4.2, steel stock, import |
| Q3 | See OP3 | Tile units |
| Q4 | See OP2 | Transfer structure |
| Q8 | May the same item appear on two lines of one PO? | Over-receipt check |
| Q9 | Who may reverse a movement? | 3.3 |
| Q10 | Can Purchase receive? Can showroom staff issue outside their own godown? | Role matrix |
| Q11 | Must discrete units (bag, piece, box) be whole numbers? The file contains values such as 52.5 | 4.2, import |
| Q12 | Regrade limits for pieces, metres and litres | Rule 7 gap |
| Q13 | Is a weighbridge variance above 0.5 percent a flag only, or does it block? | R29 says "flagged" |
| Q14 | Does the weighbridge tolerance apply to the over-receipt check for weighed items? | R16 against R17 |
| Q15 | May the destination receive more than was dispatched? | Transfers |
| Q16 | What happens to shortfall stock when the shortfall is closed? | R20 |
| Q17 | Can a dispatched transfer be cancelled? | Transfers |
| Q18 | Which expected quantity applies when sales continue during a count? | R26 |
| Q19 | Count difference when expected quantity is zero: who approves? | Rule 6 |
| Q20 | Cost basis (per receipt, first-in or average) for value at cost | R37, rule 7 |
| Q21 | Can seconds or scrap go back to good? | R35, R36 |
| Q22 | On the seconds statement, is "cost value" the cost or the 50 percent value? | Section 9 format |
| Q23 | Are offcuts included in the stock shown as available to showrooms? | R32 |
| Q24 | Confirm site mapping of QTY_GP, SC, SN, UK, KP | 4.5 |
| Q25 | How are repeated rows of the same item identified and handled (6,512 rows, about 1,872 distinct names)? | 4.5, item codes, Acc 7 |
| Q26 | Blank GRP (1,167 rows against about 400 in the BRD): infer a category or load as unclassified? | 4.5 |
| Q27 | Negative site quantities: load as zero (CORRECTED) or leave out? | R11, R39 |
| Q28 | Are NOS and PCS the same unit? | 4.5 |
| Q29 | Is MT a tonne or a metre? | 4.5 |
| Q30 | Direction of CONV per row | 4.5, R6, R27 |

(Numbers Q5 to Q7 are intentionally unused so that IDs stay stable as the list is edited.)

#### Risks

| # | Risk | Impact | Mitigation | Owner or decision needed |
|---|---|---|---|---|
| 1 | Item identity in the file is unclear; the file may hold duplicate items | Wrong item count, split or doubled stock | Agree matching rule before loading (Q25); every row reported | Client (LN); mentor to approve rule |
| 2 | Steel yard quantities in mixed units (OP5) | Repeats the 11-tonne audit problem if loaded wrongly | Do not load unconfirmed steel quantities; report them | MP, FB |
| 3 | Conversion direction unknown | Stock created or lost on conversion | Load a conversion only with a confirmed direction | LN (OP1, Q30) |
| 4 | Negative opening quantities | Cannot be loaded under R11; Accounts may disagree with the stock-take | Report each; agree treatment (Q27) | FB |
| 5 | Concurrent issues on shared yard stock | Lost entries or negative stock | Conditional atomic updates, row locks, idempotency, test T3 | Team |
| 6 | Projection drifts from ledger | Wrong stock shown | Single write path, reconciliation T9, rebuild from ledger | Team |
| 7 | Cross-company leak | Breaches Acc 1 | Composite FKs, scoped data layer, optional RLS, test T7 | Mentor to decide on RLS (D4) |
| 8 | Prisma cannot express triggers, composite constraints or revokes fully | Rules exist only in code | Put them in reviewed SQL migrations; test T7, T8 | Team |
| 9 | Yard connection drops; 6-year-old yard machine | Duplicate or lost submissions; slow screens | Idempotency keys; resync on reconnect; light yard screens | Team |
| 10 | Timeline: later open points (OP1 to OP4) arrive after the design is approved | Rework | Isolate in config and in `item_units`; raise in Friday status note | Team |
| 11 | BRD and the file disagree in places (blank GRP, UOM list, item count) | Plans built on wrong counts | Raise in question list; do not assume | Client contact |
| 12 | Single TRANSIT site design (D6) may not suit later needs | Rework of in-transit reports | Decision log; transit is reported by transfer, not by site alone | Mentor |

---

## 5. Approval

This document is **DRAFT**. It must not be treated as approved until written confirmation is posted in the Team Workspace and recorded below.

| Role | Name | Date | Confirmed in Team Workspace (link or message reference) |
|---|---|---|---|
| Client contact | Karthik Subramaniam | | |
| Mentor | | | |

Checklist for the task ("Done when"):

- [x] Document covers the company-scoped schema (sections 1, 2, 4.1)
- [x] Document covers the append-only movement ledger (section 3)
- [ ] Shared with mentor or client and marked approved by day 7
- [ ] Approval confirmed in writing in the Team Workspace
