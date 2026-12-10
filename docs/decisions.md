# StockRoom Decision Log

Required by Annexure A.4. Status values: PROPOSED (team view, not agreed), ACCEPTED (agreed in writing, with link), SUPERSEDED. **Nothing here is accepted yet.** Each entry links to [design.md](design.md).

| ID | Decision | Status | Reference | Alternatives | Decided by / link |
|---|---|---|---|---|---|
| D1 | Add `cuts` and `regrades` tables to the v0.1 list | PROPOSED | design.md section 2 | Hold pending work in `movements` (not possible: movements are final) | |
| D2 | One `items` row per stockable variant; no separate variants table in Release 1.0 | PROPOSED | design.md 2.3, Q1 | `parent_item_id` or `item_variants` table | |
| D3 | Ledger immutability enforced by DB trigger plus revoked privileges, not only in code | PROPOSED | design.md 3.3 | Application-level only | |
| D4 | Company isolation by composite foreign keys and a scoped data layer; PostgreSQL RLS optional | PROPOSED | design.md 4.1 | RLS mandatory; schema per company | |
| D5 | Decimal arithmetic everywhere; base quantity computed once at entry, round half up to 3 decimals, never round-tripped | PROPOSED | design.md 4.2 | Store as rational numbers | |
| D6 | Stock in transit held at a per-company system site of type TRANSIT | PROPOSED | design.md 2.2, 4.3 | Hold in-transit only on `transfer_lines` | |
| D7 | Socket.io rooms and Redis keys prefixed by server-resolved company id; resync on reconnect | PROPOSED | design.md 4.6 | Polling only | |
| D8 | Password hashing with argon2id or bcrypt; `active` checked on every request | PROPOSED | design.md 4.1 | Short-lived tokens with revocation list | |
| D9 | Role capability matrix beyond BRD section 6; counter may not approve own count | PROPOSED | design.md 4.1, 4.3 | | |
| D10 | Status names for PO, transfer, count line, regrade and import | PROPOSED | design.md 4.3, 4.5 | | |
| D11 | Offcut model: `offcuts` row plus ledger movements in an OFFCUT location | PROPOSED | design.md 4.4 | Offcut as ordinary item | |
| D12 | Numeric targets T1, T2, T4, T5, T6, T9 | PROPOSED, for mentor approval | design.md 4.7 | | |
