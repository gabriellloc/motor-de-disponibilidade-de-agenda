import { Queue, Worker } from "bullmq";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { appointments, clinics, professionals } from "../db/schema.ts";
import { formatInstant } from "../domain/time.ts";

const QUEUE = "reminders";
const LEAD_TIME = 24 * 60 * 60_000;
/** O BullMQ espera a conexão indefinidamente; a resposta da API não pode esperar junto. */
const REDIS_TIMEOUT = 1000;

type ReminderJob = { appointmentId: string };

export interface Reminders {
  schedule(appointment: { id: string; startsAt: Date }, now: number): Promise<void>;
  cancel(appointmentId: string): Promise<void>;
}

export const noReminders: Reminders = {
  schedule: async () => {},
  cancel: async () => {},
};

const jobId = (appointmentId: string) => `reminder-${appointmentId}`;

/** A consulta já está gravada quando isto roda: falha no Redis vira log, não erro da API. */
export function createReminders(redisUrl: string): Reminders & { close(): Promise<void> } {
  const queue = new Queue<ReminderJob>(QUEUE, {
    connection: { url: redisUrl, enableOfflineQueue: false, maxRetriesPerRequest: 1 },
  });
  queue.on("error", (error) => console.error("fila de lembretes:", error.message));

  const attempt = async (action: string, run: () => Promise<unknown>) => {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new Error("Redis não respondeu")), REDIS_TIMEOUT);
    try {
      await Promise.race([run(), timeout.promise]);
    } catch (error) {
      console.error(`falha ao ${action} lembrete:`, error instanceof Error ? error.message : error);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    schedule: async ({ id, startsAt }, now) => {
      const delay = startsAt.getTime() - LEAD_TIME - now;
      if (delay <= 0) return; // marcada com menos de 24h: não há o que lembrar
      await attempt("agendar", () =>
        queue.add(
          "send",
          { appointmentId: id },
          {
            jobId: jobId(id),
            delay,
            attempts: 5,
            backoff: { type: "exponential", delay: 10_000 },
            removeOnComplete: true,
            removeOnFail: 1000,
          },
        ),
      );
    },
    cancel: (id) => attempt("cancelar", () => queue.remove(jobId(id))),
    close: () => queue.close(),
  };
}

export type SendMessage = (phone: string, text: string) => Promise<void>;

/** O banco é a fonte da verdade: consulta cancelada não gera lembrete, mesmo que o job sobre. */
export async function sendReminder(db: Db, appointmentId: string, send: SendMessage) {
  const [row] = await db
    .select({ appointment: appointments, professional: professionals, clinic: clinics })
    .from(appointments)
    .innerJoin(professionals, eq(professionals.id, appointments.professionalId))
    .innerJoin(clinics, eq(clinics.id, professionals.clinicId))
    .where(and(eq(appointments.id, appointmentId), eq(appointments.status, "scheduled")));
  if (!row) return;

  const local = formatInstant(row.appointment.startsAt.getTime(), row.clinic.timeZone);
  const [, month, day] = local.slice(0, 10).split("-");
  await send(
    row.appointment.patientPhone,
    `Olá, ${row.appointment.patientName}! Lembrete: consulta com ${row.professional.name} ` +
      `em ${day}/${month} às ${local.slice(11, 16)}, na ${row.clinic.name}.`,
  );
}

export const startReminderWorker = (redisUrl: string, db: Db, send: SendMessage) =>
  new Worker<ReminderJob>(QUEUE, (job) => sendReminder(db, job.data.appointmentId, send), {
    connection: { url: redisUrl, maxRetriesPerRequest: null },
  });
