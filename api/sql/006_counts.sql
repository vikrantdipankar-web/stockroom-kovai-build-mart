CREATE TABLE IF NOT EXISTS counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  count_no TEXT NOT NULL,
  site_id UUID NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('RACK', 'ITEM_GROUP')),
  scope_ref TEXT NOT NULL CHECK (length(trim(scope_ref)) > 0),
  status TEXT NOT NULL DEFAULT 'COUNTING' CHECK (
    status IN ('COUNTING', 'SUBMITTED', 'PENDING_APPROVAL', 'COMPLETED')
  ),
  started_by UUID NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by UUID,
  submitted_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  note TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, count_no),
  UNIQUE (company_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS count_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  count_id UUID NOT NULL,
  item_id UUID NOT NULL,
  location_id UUID NOT NULL,
  grade TEXT NOT NULL DEFAULT 'GOOD' CHECK (grade IN ('GOOD', 'SECONDS', 'SCRAP')),
  counted_qty_base NUMERIC(14, 3) CHECK (
    counted_qty_base IS NULL OR counted_qty_base >= 0
  ),
  expected_qty_base NUMERIC(14, 3),
  difference_qty NUMERIC(14, 3),
  difference_pct NUMERIC(14, 4),
  balance_at_decision NUMERIC(14, 3),
  status TEXT NOT NULL DEFAULT 'COUNTING' CHECK (
    status IN (
      'COUNTING',
      'SUBMITTED',
      'WITHIN_LIMIT',
      'ABOVE_LIMIT',
      'APPROVED',
      'REJECTED',
      'ADJUSTED',
      'NO_DIFFERENCE'
    )
  ),
  reason_code TEXT CHECK (
    reason_code IS NULL OR reason_code IN (
      'breakage', 'wastage in cutting', 'miscount',
      'found', 'sample', 'theft suspected', 'other'
    )
  ),
  note TEXT,
  submitted_by UUID,
  submitted_at TIMESTAMPTZ,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  rejected_by UUID,
  rejected_at TIMESTAMPTZ,
  decision_note TEXT,
  decision_idempotency_key TEXT,
  adjustment_movement_id UUID REFERENCES stock_movements (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (company_id, count_id)
    REFERENCES counts (company_id, id)
    ON DELETE RESTRICT,
  UNIQUE (company_id, id),
  UNIQUE (company_id, count_id, item_id, location_id, grade),
  UNIQUE (company_id, decision_idempotency_key),
  CONSTRAINT chk_count_lines_other_reason_requires_note
    CHECK (reason_code <> 'other' OR (note IS NOT NULL AND length(trim(note)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_counts_company_site_status
  ON counts (company_id, site_id, status);

CREATE INDEX IF NOT EXISTS idx_count_lines_company_count
  ON count_lines (company_id, count_id);

CREATE INDEX IF NOT EXISTS idx_count_lines_company_status
  ON count_lines (company_id, status);