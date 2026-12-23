import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { Violation } from "../domain/availability.ts";

const id = () => uuid().primaryKey().defaultRandom();
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const clinics = pgTable(
  "clinics",
  {
    id: id(),
    name: text().notNull(),
    timeZone: text("time_zone").notNull(),
    minNoticeMinutes: integer("min_notice_minutes").notNull(),
    horizonDays: integer("horizon_days").notNull(),
  },
  (t) => [check("clinics_limits", sql`${t.minNoticeMinutes} >= 0 and ${t.horizonDays} >= 0`)],
);

export const professionals = pgTable(
  "professionals",
  {
    id: id(),
    clinicId: uuid("clinic_id").notNull().references(() => clinics.id),
    name: text().notNull(),
    defaultDurationMinutes: integer("default_duration_minutes").notNull(),
  },
  (t) => [check("professionals_duration", sql`${t.defaultDurationMinutes} > 0`)],
);

export const services = pgTable(
  "services",
  {
    id: id(),
    clinicId: uuid("clinic_id").notNull().references(() => clinics.id),
    name: text().notNull(),
    durationMinutes: integer("duration_minutes").notNull(),
  },
  (t) => [check("services_duration", sql`${t.durationMinutes} > 0`)],
);

export const workingHours = pgTable(
  "working_hours",
  {
    id: id(),
    professionalId: uuid("professional_id").notNull().references(() => professionals.id),
    /** ISO: 1 = segunda … 7 = domingo. */
    weekday: smallint().notNull(),
    start: time("start_time").notNull(),
    end: time("end_time").notNull(),
  },
  (t) => [
    index("working_hours_professional").on(t.professionalId),
    check("working_hours_valid", sql`${t.weekday} between 1 and 7 and ${t.start} < ${t.end}`),
  ],
);

export const blocks = pgTable(
  "blocks",
  {
    id: id(),
    clinicId: uuid("clinic_id").notNull().references(() => clinics.id),
    /** Nulo = vale para a clínica inteira. */
    professionalId: uuid("professional_id").references(() => professionals.id),
    from: date("from_date", { mode: "string" }).notNull(),
    to: date("to_date", { mode: "string" }).notNull(),
    start: time("start_time"),
    end: time("end_time"),
    reason: text().notNull(),
  },
  (t) => [
    index("blocks_clinic").on(t.clinicId),
    check("blocks_dates", sql`${t.from} <= ${t.to}`),
    check(
      "blocks_times",
      sql`(${t.start} is null and ${t.end} is null) or (${t.start} is not null and ${t.end} is not null and ${t.start} < ${t.end})`,
    ),
  ],
);

export const appointmentStatus = pgEnum("appointment_status", ["scheduled", "cancelled"]);

/** A constraint `appointments_no_overlap` (EXCLUDE) fica na migration: o Drizzle não a modela. */
export const appointments = pgTable(
  "appointments",
  {
    id: id(),
    professionalId: uuid("professional_id").notNull().references(() => professionals.id),
    serviceId: uuid("service_id").references(() => services.id),
    patientName: text("patient_name").notNull(),
    patientPhone: text("patient_phone").notNull(),
    startsAt: instant("starts_at").notNull(),
    endsAt: instant("ends_at").notNull(),
    status: appointmentStatus().notNull().default("scheduled"),
    createdAt: instant("created_at").notNull(),
    cancelledAt: instant("cancelled_at"),
    isOverbooking: boolean("is_overbooking").notNull().default(false),
    overbookingReason: text("overbooking_reason"),
    overbookingAuthorizedBy: text("overbooking_authorized_by"),
    /** Regras ignoradas no momento do encaixe. */
    overriddenRules: jsonb("overridden_rules").$type<Violation[]>(),
  },
  (t) => [
    index("appointments_professional_start").on(t.professionalId, t.startsAt),
    check("appointments_period", sql`${t.startsAt} < ${t.endsAt}`),
    check(
      "appointments_overbooking_audit",
      sql`not ${t.isOverbooking} or (${t.overbookingReason} is not null and ${t.overbookingAuthorizedBy} is not null and ${t.overriddenRules} is not null)`,
    ),
  ],
);
