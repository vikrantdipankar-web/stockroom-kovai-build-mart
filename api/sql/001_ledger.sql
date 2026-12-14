CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  txn_id UUID NOT NULL,
  item_id UUID NOT NULL,
  site_id UUID NOT NULL,
  location_id UUID NOT NULL,
  grade TEXT NOT NULL CHECK (grade IN ('GOOD', 'SECONDS', 'SCRAP')),
  qty_base NUMERIC(14, 3) NOT NULL,
  pieces NUMERIC(14, 3),
  weight_kg NUMERIC(14, 3),
  entered_qty NUMERIC(14, 3) NOT NULL,
  entered_unit TEXT NOT NULL,
  factor_used NUMERIC(18, 8) NOT NULL DEFAULT 1,
  movement_type TEXT NOT NULL CHECK (
    movement_type IN (
      'OPENING', 'RECEIPT', 'ISSUE',
      'DISPATCH_OUT', 'TRANSIT_IN', 'TRANSIT_OUT', 'TRANSFER_IN',
      'COUNT_ADJUSTMENT', 'REGRADE_OUT', 'REGRADE_IN',
      'CUT_OUT', 'OFFCUT_IN', 'OFFCUT_OUT', 'SCRAP_AUTO',
      'REVERSAL'
    )
  ),
  reason_code TEXT CHECK (
    reason_code IS NULL OR reason_code IN (
      'breakage', 'wastage in cutting', 'miscount',
      'found', 'sample', 'theft suspected', 'other'
    )
  ),
  note TEXT,
  ref_type TEXT,
  ref_id UUID,
  ref_no TEXT,
  unit_cost NUMERIC(14, 4),
  actor_id UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reverses_id UUID,
  idempotency_key TEXT NOT NULL,
  CONSTRAINT chk_other_reason_requires_note
    CHECK (reason_code <> 'other' OR (note IS NOT NULL AND length(trim(note)) > 0))
);

CREATE TABLE IF NOT EXISTS stock_balances (
  company_id UUID NOT NULL,
  item_id UUID NOT NULL,
  site_id UUID NOT NULL,
  location_id UUID NOT NULL,
  grade TEXT NOT NULL CHECK (grade IN ('GOOD', 'SECONDS', 'SCRAP')),
  qty_base NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_base >= 0),
  pieces NUMERIC(14, 3),
  weight_kg NUMERIC(14, 3),
  last_movement_id UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, item_id, site_id, location_id, grade)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_company_idempotency
  ON stock_movements (company_id, idempotency_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_company_reverses
  ON stock_movements (company_id, reverses_id)
  WHERE reverses_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_movements_ledger_lookup
  ON stock_movements (company_id, item_id, site_id, occurred_at, id);

CREATE INDEX IF NOT EXISTS idx_stock_movements_txn
  ON stock_movements (company_id, txn_id);

CREATE INDEX IF NOT EXISTS idx_stock_balances_company_item
  ON stock_balances (company_id, item_id);

CREATE OR REPLACE FUNCTION prevent_stock_movement_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'stock_movements is append-only; % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_stock_movements_immutable ON stock_movements;
CREATE TRIGGER trg_stock_movements_immutable
BEFORE UPDATE OR DELETE ON stock_movements
FOR EACH ROW
EXECUTE FUNCTION prevent_stock_movement_mutation();
