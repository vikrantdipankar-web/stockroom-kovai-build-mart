CREATE TABLE IF NOT EXISTS items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  source_row_num INT NOT NULL,
  item_name TEXT NOT NULL,
  item_group TEXT NOT NULL,
  brand TEXT NOT NULL,
  base_uom TEXT NOT NULL,
  alt_uom TEXT,
  conv_factor NUMERIC(18, 6),
  qty_gp NUMERIC(14, 3) NOT NULL DEFAULT 0,
  qty_sc NUMERIC(14, 3) NOT NULL DEFAULT 0,
  qty_sn NUMERIC(14, 3) NOT NULL DEFAULT 0,
  qty_uk NUMERIC(14, 3) NOT NULL DEFAULT 0,
  qty_kp NUMERIC(14, 3) NOT NULL DEFAULT 0,
  rate NUMERIC(14, 4) NOT NULL DEFAULT 0,
  hsn_code TEXT,
  supplier TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, source_row_num)
);

CREATE TABLE IF NOT EXISTS data_load_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL,
  file_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
  total_rows INT NOT NULL DEFAULT 0,
  loaded_count INT NOT NULL DEFAULT 0,
  corrected_count INT NOT NULL DEFAULT 0,
  skipped_count INT NOT NULL DEFAULT 0,
  report_path TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS data_load_rows (
  run_id UUID NOT NULL REFERENCES data_load_runs(id) ON DELETE CASCADE,
  row_number INT NOT NULL,
  item_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('loaded', 'corrected', 'skipped')),
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (run_id, row_number)
);
