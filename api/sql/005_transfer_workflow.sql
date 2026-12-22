-- Synced from api/prisma/migrations/20261222153000_transfer_workflow/migration.sql
-- Guarded so startup migrations work on fresh DBs, existing 001-003 DBs, and Prisma-migrated DBs.

DO $$ BEGIN
  CREATE TYPE "transfer_status" AS ENUM ('DRAFT', 'DISPATCHED', 'RECEIVED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "transfers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "transfer_no" TEXT NOT NULL,
    "from_site_id" UUID NOT NULL,
    "to_site_id" UUID NOT NULL,
    "status" "transfer_status" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "dispatched_by" UUID,
    "dispatched_at" TIMESTAMPTZ(6),
    "received_by" UUID,
    "received_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transfers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "transfer_lines" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "transfer_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "source_location_id" UUID NOT NULL,
    "destination_location_id" UUID NOT NULL,
    "grade" TEXT NOT NULL DEFAULT 'GOOD',
    "qty_base" DECIMAL(14,3) NOT NULL,
    "received_qty_base" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "pieces" DECIMAL(14,3),
    "weight_kg" DECIMAL(14,3),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transfer_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "transfers_company_id_status_idx" ON "transfers"("company_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "transfers_company_id_id_key" ON "transfers"("company_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "transfers_company_id_transfer_no_key" ON "transfers"("company_id", "transfer_no");
CREATE INDEX IF NOT EXISTS "transfer_lines_company_id_transfer_id_idx" ON "transfer_lines"("company_id", "transfer_id");
CREATE UNIQUE INDEX IF NOT EXISTS "transfer_lines_company_id_id_key" ON "transfer_lines"("company_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "locations_company_id_id_key" ON "locations"("company_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "item_variants_company_id_id_key" ON "item_variants"("company_id", "id");

DO $$ BEGIN
  ALTER TABLE "transfers" ADD CONSTRAINT "transfers_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfers" ADD CONSTRAINT "transfers_company_id_from_site_id_fkey"
    FOREIGN KEY ("company_id", "from_site_id") REFERENCES "sites"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfers" ADD CONSTRAINT "transfers_company_id_to_site_id_fkey"
    FOREIGN KEY ("company_id", "to_site_id") REFERENCES "sites"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfer_lines" ADD CONSTRAINT "transfer_lines_company_id_transfer_id_fkey"
    FOREIGN KEY ("company_id", "transfer_id") REFERENCES "transfers"("company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfer_lines" ADD CONSTRAINT "transfer_lines_company_id_item_id_fkey"
    FOREIGN KEY ("company_id", "item_id") REFERENCES "item_variants"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfer_lines" ADD CONSTRAINT "transfer_lines_company_id_source_location_id_fkey"
    FOREIGN KEY ("company_id", "source_location_id") REFERENCES "locations"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "transfer_lines" ADD CONSTRAINT "transfer_lines_company_id_destination_location_id_fkey"
    FOREIGN KEY ("company_id", "destination_location_id") REFERENCES "locations"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;