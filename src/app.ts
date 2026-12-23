import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { Db } from "./db/client.ts";
import { VIOLATION_CODES } from "./domain/availability.ts";
import { daysBetween, formatInstant, parseInstant } from "./domain/time.ts";
import type { Reminders } from "./queue/reminders.ts";
import { type Appointment, book, cancel, getAvailability } from "./scheduling.ts";

const MAX_RANGE_DAYS = 62;

export type AppDeps = { db: Db; now: () => number; reminders: Reminders };

/** IDs do seed, para testar no Swagger sem copiar nada. */
const EXAMPLE_PROFESSIONAL = "00000000-0000-4000-8000-000000000011";
const EXAMPLE_SERVICE = "00000000-0000-4000-8000-000000000021";

/** Record: um código novo sem descrição não compila. */
const REASON_DESCRIPTIONS: Record<(typeof VIOLATION_CODES)[number], string> = {
  in_the_past: "o horário já passou",
  min_notice: "não respeita a antecedência mínima da clínica",
  beyond_horizon: "passa do horizonte de marcação da clínica",
  clinic_blocked: "bloqueio da clínica inteira (feriado, recesso)",
  professional_blocked: "bloqueio do profissional (férias, reunião)",
  outside_working_hours: "a consulta inteira não cabe em um intervalo de trabalho",
  already_booked: "sobrepõe outra consulta marcada",
};

const Reason = z
  .object({
    code: z.enum(VIOLATION_CODES).openapi({
      description: VIOLATION_CODES.map((c) => `- \`${c}\`: ${REASON_DESCRIPTIONS[c]}`).join("\n"),
      example: "clinic_blocked",
    }),
    message: z.string().openapi({ example: "data indisponível: Carnaval" }),
  })
  .openapi("Reason");

const SlotSchema = z
  .object({
    start: z.string().openapi({ example: "2027-03-01T08:00:00-03:00" }),
    end: z.string().openapi({ example: "2027-03-01T08:30:00-03:00" }),
  })
  .openapi("Slot");

const AvailabilitySchema = z
  .object({
    professionalId: z.string(),
    timeZone: z.string().openapi({ example: "America/Sao_Paulo" }),
    durationMinutes: z.number().int(),
    days: z.array(
      z.object({
        date: z.string().openapi({ example: "2027-03-01" }),
        slots: z.array(SlotSchema),
        reasons: z.array(Reason).openapi({ description: "Por que o dia não tem horário livre" }),
        unavailable: z
          .array(SlotSchema.extend({ reasons: z.array(Reason) }))
          .optional()
          .openapi({ description: "Só com includeUnavailable=true" }),
      }),
    ),
  })
  .openapi("Availability");

const AppointmentSchema = z
  .object({
    id: z.string(),
    professionalId: z.string(),
    serviceId: z.string().nullable(),
    patientName: z.string(),
    patientPhone: z.string(),
    start: z.string().openapi({ example: "2027-03-01T08:00:00-03:00" }),
    end: z.string().openapi({ example: "2027-03-01T08:30:00-03:00" }),
    status: z.enum(["scheduled", "cancelled"]),
    overbooking: z
      .object({
        reason: z.string(),
        authorizedBy: z.string(),
        overriddenRules: z.array(Reason).openapi({
          description: "Regras que o horário violava. Vazia se ele estava livre",
        }),
      })
      .nullable()
      .openapi({ description: "Nulo em marcações normais" }),
  })
  .openapi("Appointment");

const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({
        description: "`invalid_request` (400) ou `not_found` (404)",
        example: "invalid_request",
      }),
      message: z.string().openapi({ example: "from: from deve ser antes de to" }),
    }),
  })
  .openapi("Error");

const RefusalSchema = z
  .object({
    error: z.object({
      code: z.literal("slot_unavailable"),
      message: z.string().openapi({
        description: "Todos os motivos, separados por ponto e vírgula",
        example: "data indisponível: Carnaval",
      }),
      reasons: z.array(Reason),
    }),
  })
  .openapi("Refusal");

const BookingBody = z
  .object({
    professionalId: z.uuid().openapi({ example: EXAMPLE_PROFESSIONAL }),
    serviceId: z.uuid().optional().openapi({
      description: "Define a duração. Sem serviço, vale a padrão do profissional",
      example: EXAMPLE_SERVICE,
    }),
    patientName: z.string().trim().min(1).max(200).openapi({ example: "Maria Souza" }),
    patientPhone: z
      .string()
      .regex(/^\+[1-9]\d{7,14}$/, "use o formato +5511999990000")
      .openapi({ description: "Formato E.164", example: "+5511999990000" }),
    start: z.iso
      .datetime({
        offset: true,
        abort: true,
        message: "use ISO 8601 com fuso: 2027-03-01T08:00:00-03:00",
      })
      .refine((value) => parseInstant(value) % 60_000 === 0, "deve cair em um minuto exato")
      .openapi({
        description: "ISO 8601 com offset obrigatório, em um minuto exato",
        example: "2027-03-01T08:00:00-03:00",
      }),
  })
  .strict()
  .openapi("BookingRequest");

const OverbookingBody = BookingBody.extend({
  reason: z.string().trim().min(1).max(500).openapi({
    description: "Por que o encaixe foi feito",
    example: "Dor aguda",
  }),
  authorizedBy: z.string().trim().min(1).max(200).openapi({
    description: "Quem autorizou o encaixe",
    example: "Recepção: Carla",
  }),
})
  .strict()
  .openapi("OverbookingRequest");

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  body: { required: true, content: { "application/json": { schema } } },
});

const availabilityRoute = createRoute({
  method: "get",
  path: "/professionals/{id}/availability",
  tags: ["Disponibilidade"],
  summary: "Horários livres por dia, no fuso da clínica",
  description:
    "Um horário é livre quando respeita a antecedência mínima e o horizonte, cabe inteiro em um " +
    "intervalo de trabalho e não esbarra em bloqueio nem em outra consulta.\n\n" +
    "Dias sem nenhum horário livre vêm com `slots` vazio e o motivo em `reasons`.",
  request: {
    params: z.object({
      id: z.uuid().openapi({ description: "ID do profissional", example: EXAMPLE_PROFESSIONAL }),
    }),
    query: z
      .object({
        from: z.iso.date({ abort: true }).openapi({
          description: "Primeiro dia, na data local da clínica",
          example: "2027-03-01",
        }),
        to: z.iso.date({ abort: true }).openapi({
          description: `Último dia, inclusive. O período máximo é de ${MAX_RANGE_DAYS} dias`,
          example: "2027-03-07",
        }),
        serviceId: z.uuid().optional().openapi({
          description: "Define a duração. Sem serviço, vale a padrão do profissional",
          example: EXAMPLE_SERVICE,
        }),
        includeUnavailable: z.enum(["true", "false"]).optional().openapi({
          description: "Com `true`, devolve também os horários ocupados, cada um com seus motivos",
        }),
      })
      .refine((q) => q.from <= q.to, { message: "from deve ser antes de to", path: ["from"] })
      .refine((q) => daysBetween(q.from, q.to) < MAX_RANGE_DAYS, {
        message: `período máximo de ${MAX_RANGE_DAYS} dias`,
        path: ["to"],
      }),
  },
  responses: {
    200: json(AvailabilitySchema, "Disponibilidade"),
    400: json(ErrorSchema, "Parâmetros inválidos"),
    404: json(ErrorSchema, "Profissional ou serviço não encontrado"),
  },
});

const bookRoute = createRoute({
  method: "post",
  path: "/appointments",
  tags: ["Consultas"],
  summary: "Marca uma consulta, ou recusa com o motivo",
  description:
    "Aplica as mesmas regras da disponibilidade. Se o horário não estiver livre, responde 409 com " +
    "todos os motivos de uma vez.\n\n" +
    "De dois pedidos simultâneos para o mesmo horário, só um marca.",
  request: body(BookingBody),
  responses: {
    201: json(AppointmentSchema, "Consulta marcada"),
    400: json(ErrorSchema, "Dados inválidos"),
    404: json(ErrorSchema, "Profissional ou serviço não encontrado"),
    409: json(RefusalSchema, "Horário não está livre"),
  },
});

const overbookRoute = createRoute({
  method: "post",
  path: "/appointments/overbookings",
  tags: ["Consultas"],
  summary: "Encaixe: marca fora das regras, registrando motivo e responsável",
  description:
    "Marca mesmo que o horário viole regras, e grava quais foram ignoradas. O encaixe ocupa o " +
    "horário para as marcações normais.\n\n" +
    "Não há autenticação: em produção, esta rota seria restrita à equipe da clínica.",
  request: body(OverbookingBody),
  responses: {
    201: json(AppointmentSchema, "Encaixe marcado"),
    400: json(ErrorSchema, "Dados inválidos"),
    404: json(ErrorSchema, "Profissional ou serviço não encontrado"),
  },
});

const cancelRoute = createRoute({
  method: "delete",
  path: "/appointments/{id}",
  tags: ["Consultas"],
  summary: "Cancela a consulta e libera o horário",
  description:
    "O registro é mantido com status `cancelled`. Cancelar de novo é inofensivo: devolve a mesma " +
    "consulta cancelada.",
  request: {
    params: z.object({
      id: z.uuid().openapi({ description: "ID devolvido ao marcar a consulta" }),
    }),
  },
  responses: {
    200: json(AppointmentSchema, "Consulta cancelada"),
    400: json(ErrorSchema, "ID inválido"),
    404: json(ErrorSchema, "Consulta não encontrada"),
  },
});

const failure = (code: string, message: string) => ({ error: { code, message } });

const present = (a: Appointment, timeZone: string) => ({
  id: a.id,
  professionalId: a.professionalId,
  serviceId: a.serviceId,
  patientName: a.patientName,
  patientPhone: a.patientPhone,
  start: formatInstant(a.startsAt.getTime(), timeZone),
  end: formatInstant(a.endsAt.getTime(), timeZone),
  status: a.status,
  overbooking: a.isOverbooking
    ? {
        reason: a.overbookingReason!,
        authorizedBy: a.overbookingAuthorizedBy!,
        overriddenRules: a.overriddenRules!,
      }
    : null,
});

export function createApp({ db, now, reminders }: AppDeps) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (result.success) return;
      const message = result.error.issues
        .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(": "))
        .join("; ");
      return c.json(failure("invalid_request", message), 400);
    },
  });

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.json(failure("invalid_request", error.message), error.status);
    }
    console.error(error);
    return c.json(failure("internal_error", "erro interno"), 500);
  });
  app.notFound((c) => c.json(failure("not_found", "rota não encontrada"), 404));

  app.doc("/openapi.json", {
    openapi: "3.0.3",
    info: { title: "Motor de disponibilidade de agenda", version: "1.0.0" },
    tags: [
      { name: "Disponibilidade", description: "Quais horários podem ser marcados, e por que os outros não" },
      { name: "Consultas", description: "Marcação, encaixe e cancelamento" },
    ],
  });
  app.get("/docs", swaggerUI({ url: "/openapi.json" }));

  return app
    .openapi(availabilityRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { from, to, serviceId, includeUnavailable } = c.req.valid("query");
      const result = await getAvailability(db, {
        professionalId: id,
        serviceId,
        from,
        to,
        now: now(),
      });
      if (result.kind === "not_found") return c.json(failure("not_found", result.message), 404);

      const { timeZone, durationMinutes } = result;
      const slot = ({ start, end }: { start: number; end: number }) => ({
        start: formatInstant(start, timeZone),
        end: formatInstant(end, timeZone),
      });
      const days = result.days.map((day) => ({
        date: day.date,
        slots: day.slots.map(slot),
        reasons: day.reasons,
        ...(includeUnavailable === "true" && {
          unavailable: day.unavailable.map((u) => ({ ...slot(u), reasons: u.reasons })),
        }),
      }));
      return c.json({ professionalId: id, timeZone, durationMinutes, days }, 200);
    })
    .openapi(bookRoute, async (c) => {
      const { start, ...input } = c.req.valid("json");
      const result = await book(db, { ...input, start: parseInstant(start) }, now);
      if (result.kind === "not_found") return c.json(failure("not_found", result.message), 404);
      if (result.kind === "refused") {
        const { violations } = result;
        const error = {
          code: "slot_unavailable" as const,
          message: violations.map((v) => v.message).join("; "),
          reasons: violations,
        };
        return c.json({ error }, 409);
      }
      await reminders.schedule(result.appointment, now());
      return c.json(present(result.appointment, result.timeZone), 201);
    })
    .openapi(overbookRoute, async (c) => {
      const { start, reason, authorizedBy, ...input } = c.req.valid("json");
      const result = await book(
        db,
        { ...input, start: parseInstant(start), overbooking: { reason, authorizedBy } },
        now,
      );
      if (result.kind === "not_found") return c.json(failure("not_found", result.message), 404);
      if (result.kind === "refused") throw new Error("encaixe não deveria ser recusado");
      await reminders.schedule(result.appointment, now());
      return c.json(present(result.appointment, result.timeZone), 201);
    })
    .openapi(cancelRoute, async (c) => {
      const result = await cancel(db, c.req.valid("param").id, now());
      if (result.kind === "not_found") return c.json(failure("not_found", result.message), 404);
      await reminders.cancel(result.appointment.id);
      return c.json(present(result.appointment, result.timeZone), 200);
    });
}

/** Para o frontend: `hc<AppType>(url)` do hono/client. */
export type AppType = ReturnType<typeof createApp>;
