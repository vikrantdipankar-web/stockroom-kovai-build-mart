CREATE TABLE IF NOT EXISTS purchase_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  po_no TEXT NOT NULL,
  supplier_id UUID NOT NULL,
  supplier_name TEXT,
  site_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'PARTLY_RECEIVED', 'CLOSED', 'CANCELLED')
  ),
  note TEXT,
  ordered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, po_no),
  UNIQUE (company_id, id)
);

CREATE TABLE IF NOT EXISTS po_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  po_id UUID NOT NULL,
  item_id UUID NOT NULL,
  ordered_qty_base NUMERIC(14, 3) NOT NULL CHECK (ordered_qty_base > 0),
  received_qty_base NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (
    received_qty_base >= 0 AND received_qty_base <= ordered_qty_base
  ),
  unit TEXT NOT NULL DEFAULT 'BASE',
  factor_to_base NUMERIC(18, 8) NOT NULL DEFAULT 1 CHECK (factor_to_base > 0),
  unit_cost NUMERIC(14, 4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (company_id, po_id)
    REFERENCES purchase_orders (company_id, id)
    ON DELETE RESTRICT,
  UNIQUE (company_id, id),
  UNIQUE (company_id, po_id, item_id)
);

CREATE TABLE IF NOT EXISTS receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  po_id UUID NOT NULL,
  site_id UUID NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  received_by UUID NOT NULL,
  invoice_no TEXT,
  note TEXT,
  idempotency_key TEXT NOT NULL,
  FOREIGN KEY (company_id, po_id)
    REFERENCES purchase_orders (company_id, id)
    ON DELETE RESTRICT,
  UNIQUE (company_id, id),
  UNIQUE (company_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS receipt_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  receipt_id UUID NOT NULL,
  po_line_id UUID NOT NULL,
  item_id UUID NOT NULL,
  location_id UUID NOT NULL,
  qty_base NUMERIC(14, 3) NOT NULL CHECK (qty_base > 0),
  entered_qty NUMERIC(14, 3) NOT NULL CHECK (entered_qty > 0),
  entered_unit TEXT NOT NULL DEFAULT 'BASE',
  factor_used NUMERIC(18, 8) NOT NULL DEFAULT 1 CHECK (factor_used > 0),
  pieces NUMERIC(14, 3),
  weighbridge_slip_no TEXT,
  gross_kg NUMERIC(14, 3),
  tare_kg NUMERIC(14, 3),
  net_kg NUMERIC(14, 3),
  invoice_weight_kg NUMERIC(14, 3),
  weight_variance_pct NUMERIC(8, 4),
  weight_flag BOOLEAN NOT NULL DEFAULT FALSE,
  unit_cost NUMERIC(14, 4),
  movement_id UUID NOT NULL REFERENCES stock_movements (id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, receipt_id)
    REFERENCES receipts (company_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (company_id, po_line_id)
    REFERENCES po_lines (company_id, id)
    ON DELETE RESTRICT,
  CHECK (
    (gross_kg IS NULL AND tare_kg IS NULL AND net_kg IS NULL)
    OR (
      gross_kg IS NOT NULL
      AND tare_kg IS NOT NULL
      AND net_kg IS NOT NULL
      AND gross_kg > tare_kg
      AND net_kg = gross_kg - tare_kg
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_company_status
  ON purchase_orders (company_id, status);

CREATE INDEX IF NOT EXISTS idx_po_lines_company_po
  ON po_lines (company_id, po_id);

CREATE INDEX IF NOT EXISTS idx_receipts_company_po
  ON receipts (company_id, po_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_receipt_lines_company_po_line
  ON receipt_lines (company_id, po_line_id);