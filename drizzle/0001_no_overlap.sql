-- Garantia final contra marcação dupla: o Postgres recusa duas consultas ativas
-- sobrepostas do mesmo profissional. Encaixes ficam de fora de propósito.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_no_overlap"
  EXCLUDE USING gist (
    "professional_id" WITH =,
    tstzrange("starts_at", "ends_at", '[)') WITH &&
  ) WHERE ("status" = 'scheduled' AND NOT "is_overbooking");
