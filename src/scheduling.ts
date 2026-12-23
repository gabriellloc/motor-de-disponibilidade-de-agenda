import { and, eq, gt, isNull, lt, or } from "drizzle-orm";
import type { Db, Tx } from "./db/client.ts";
import {
  appointments,
  blocks,
  clinics,
  professionals,
  services,
  workingHours,
} from "./db/schema.ts";
import { type Agenda, checkSlot, listAvailability, type Violation } from "./domain/availability.ts";
import { addDays, type Interval, MINUTE, startOfDay } from "./domain/time.ts";

export type Appointment = typeof appointments.$inferSelect;
type NotFound = { kind: "not_found"; message: string };

export type BookingRequest = {
  professionalId: string;
  serviceId?: string;
  patientName: string;
  patientPhone: string;
  start: number;
  /** Presente = encaixe: marca mesmo violando regras e registra quem autorizou. */
  overbooking?: { reason: string; authorizedBy: string };
};

const NOT_FOUND_PROFESSIONAL: NotFound = {
  kind: "not_found",
  message: "profissional não encontrado",
};
const NOT_FOUND_SERVICE: NotFound = {
  kind: "not_found",
  message: "serviço não encontrado nesta clínica",
};

async function findProfessional(db: Db | Tx, id: string) {
  const [row] = await db
    .select({ professional: professionals, clinic: clinics })
    .from(professionals)
    .innerJoin(clinics, eq(clinics.id, professionals.clinicId))
    .where(eq(professionals.id, id));
  return row;
}

type Found = NonNullable<Awaited<ReturnType<typeof findProfessional>>>;

/** Duração do serviço ou, sem serviço, a padrão do profissional. */
async function findDuration(db: Db | Tx, { professional }: Found, serviceId?: string) {
  if (!serviceId) return professional.defaultDurationMinutes;
  const [service] = await db
    .select()
    .from(services)
    .where(and(eq(services.id, serviceId), eq(services.clinicId, professional.clinicId)));
  return service?.durationMinutes;
}

async function loadAgenda(db: Db | Tx, found: Found, period: Interval): Promise<Agenda> {
  const { professional, clinic } = found;
  const hours = await db
    .select()
    .from(workingHours)
    .where(eq(workingHours.professionalId, professional.id));
  const allBlocks = await db
    .select()
    .from(blocks)
    .where(
      and(
        eq(blocks.clinicId, clinic.id),
        or(isNull(blocks.professionalId), eq(blocks.professionalId, professional.id)),
      ),
    );
  const booked = await db
    .select({ startsAt: appointments.startsAt, endsAt: appointments.endsAt })
    .from(appointments)
    .where(
      and(
        eq(appointments.professionalId, professional.id),
        eq(appointments.status, "scheduled"),
        lt(appointments.startsAt, new Date(period.end)),
        gt(appointments.endsAt, new Date(period.start)),
      ),
    );

  return {
    timeZone: clinic.timeZone,
    minNoticeMinutes: clinic.minNoticeMinutes,
    horizonDays: clinic.horizonDays,
    workingHours: hours,
    clinicBlocks: allBlocks.filter((block) => block.professionalId === null),
    professionalBlocks: allBlocks.filter((block) => block.professionalId !== null),
    booked: booked.map((b) => ({ start: b.startsAt.getTime(), end: b.endsAt.getTime() })),
  };
}

export async function getAvailability(
  db: Db,
  query: { professionalId: string; serviceId?: string; from: string; to: string; now: number },
) {
  const found = await findProfessional(db, query.professionalId);
  if (!found) return NOT_FOUND_PROFESSIONAL;
  const durationMinutes = await findDuration(db, found, query.serviceId);
  if (!durationMinutes) return NOT_FOUND_SERVICE;

  const { timeZone } = found.clinic;
  const agenda = await loadAgenda(db, found, {
    start: startOfDay(query.from, timeZone),
    end: startOfDay(addDays(query.to, 1), timeZone),
  });
  const days = listAvailability(agenda, {
    from: query.from,
    to: query.to,
    durationMinutes,
    stepMinutes: Math.min(durationMinutes, found.professional.defaultDurationMinutes),
    now: query.now,
  });
  return { kind: "ok" as const, timeZone, durationMinutes, days };
}

export async function book(db: Db, request: BookingRequest, clock: () => number) {
  try {
    return await db.transaction(async (tx) => {
      // Uma marcação por vez por profissional: a checagem abaixo vê tudo que já foi gravado.
      await tx
        .select({ id: professionals.id })
        .from(professionals)
        .where(eq(professionals.id, request.professionalId))
        .for("no key update");

      const found = await findProfessional(tx, request.professionalId);
      if (!found) return NOT_FOUND_PROFESSIONAL;
      const durationMinutes = await findDuration(tx, found, request.serviceId);
      if (!durationMinutes) return NOT_FOUND_SERVICE;

      const slot = { start: request.start, end: request.start + durationMinutes * MINUTE };
      const now = clock();
      const violations = checkSlot(await loadAgenda(tx, found, slot), slot, now);
      const { overbooking } = request;
      if (violations.length > 0 && !overbooking) return { kind: "refused" as const, violations };

      const [appointment] = await tx
        .insert(appointments)
        .values({
          professionalId: request.professionalId,
          serviceId: request.serviceId,
          patientName: request.patientName,
          patientPhone: request.patientPhone,
          startsAt: new Date(slot.start),
          endsAt: new Date(slot.end),
          createdAt: new Date(now),
          ...(overbooking && {
            isOverbooking: true,
            overbookingReason: overbooking.reason,
            overbookingAuthorizedBy: overbooking.authorizedBy,
            overriddenRules: violations,
          }),
        })
        .returning();
      return {
        kind: "ok" as const,
        appointment: appointment!,
        timeZone: found.clinic.timeZone,
      };
    });
  } catch (error) {
    // Só acontece se algo gravar sem passar pelo lock acima; a constraint segura.
    if (isOverlapViolation(error)) {
      const violations: Violation[] = [{ code: "already_booked", message: "horário já ocupado" }];
      return { kind: "refused" as const, violations };
    }
    throw error;
  }
}

/** Idempotente: cancelar de novo devolve a mesma consulta cancelada. */
export async function cancel(db: Db, id: string, now: number) {
  await db
    .update(appointments)
    .set({ status: "cancelled", cancelledAt: new Date(now) })
    .where(and(eq(appointments.id, id), eq(appointments.status, "scheduled")));

  const [row] = await db
    .select({ appointment: appointments, timeZone: clinics.timeZone })
    .from(appointments)
    .innerJoin(professionals, eq(professionals.id, appointments.professionalId))
    .innerJoin(clinics, eq(clinics.id, professionals.clinicId))
    .where(eq(appointments.id, id));
  if (!row) return { kind: "not_found" as const, message: "consulta não encontrada" };
  return { kind: "ok" as const, ...row };
}

function isOverlapViolation(error: unknown): boolean {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  const { code, constraint_name } = cause as { code?: string; constraint_name?: string };
  return code === "23P01" && constraint_name === "appointments_no_overlap";
}
