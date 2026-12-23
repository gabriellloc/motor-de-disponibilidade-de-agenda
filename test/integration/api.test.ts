import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { testClient } from "hono/testing";
import { createApp } from "../../src/app.ts";
import { appointments } from "../../src/db/schema.ts";
import { ids } from "../../src/db/seed.ts";
import { createReminders, noReminders, sendReminder } from "../../src/queue/reminders.ts";
import { setupTestDb } from "./setup.ts";

const NOW = Date.parse("2027-02-25T12:00:00-03:00");
const { db, reset, close } = await setupTestDb();

// Mesmo cliente RPC tipado que o frontend usaria.
const api = testClient(createApp({ db, now: () => NOW, reminders: noReminders }));

const patient = { patientName: "Maria Souza", patientPhone: "+5511999990000" };
const booking = (start: string, extra: { serviceId?: string } = {}) => ({
  professionalId: ids.ana,
  ...patient,
  start,
  ...extra,
});
const post = (start: string, extra?: { serviceId?: string }) =>
  api.appointments.$post({ json: booking(start, extra) });
const overbook = (start: string) =>
  api.appointments.overbookings.$post({
    json: { ...booking(start), reason: "Dor aguda", authorizedBy: "Carla" },
  });
const availability = async (from: string, to = from, id = ids.ana, serviceId?: string) => {
  const res = await api.professionals[":id"].availability.$get({
    param: { id },
    query: { from, to, serviceId },
  });
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
};
const MONDAY_9 = "2027-03-01T09:00:00-03:00";

beforeEach(reset);
afterAll(close);

describe("GET /professionals/:id/availability", () => {
  test("agrupa por dia, no fuso da clínica", async () => {
    const result = await availability("2027-03-01", "2027-03-07");
    expect(result.timeZone).toBe("America/Sao_Paulo");
    expect(result.days).toHaveLength(7);
    expect(result.days[0]!.slots[0]).toEqual({
      start: "2027-03-01T08:00:00-03:00",
      end: "2027-03-01T08:30:00-03:00",
    });
    expect(result.days[6]!.slots).toEqual([]);
  });

  test("aplica bloqueio parcial e bloqueio só daquele profissional", async () => {
    const meeting = await availability("2027-03-10");
    expect(meeting.days[0]!.slots).toHaveLength(12);
    const bruno = await availability("2027-03-02", "2027-03-02", ids.bruno);
    expect(bruno.days[0]!.reasons).toEqual([
      { code: "professional_blocked", message: "data indisponível: Congresso" },
    ]);
    expect((await availability("2027-03-02")).days[0]!.slots).toHaveLength(16);
  });

  test("a duração vem do serviço", async () => {
    const result = await availability("2027-03-01", "2027-03-01", ids.ana, ids.retorno);
    expect(result.durationMinutes).toBe(15);
    expect(result.days[0]!.slots).toHaveLength(32);
  });

  test("includeUnavailable explica cada horário ocupado", async () => {
    await post(MONDAY_9);
    const res = await api.professionals[":id"].availability.$get({
      param: { id: ids.ana },
      query: { from: "2027-03-01", to: "2027-03-01", includeUnavailable: "true" },
    });
    if (res.status !== 200) throw new Error("esperava 200");
    expect((await res.json()).days[0]!.unavailable).toEqual([
      {
        start: MONDAY_9,
        end: "2027-03-01T09:30:00-03:00",
        reasons: [{ code: "already_booked", message: "horário já ocupado" }],
      },
    ]);
  });

  test("valida os parâmetros", async () => {
    const get = (id: string, from: string, to: string) =>
      api.professionals[":id"].availability.$get({ param: { id }, query: { from, to } });
    expect((await get(ids.ana, "2027-02-30", "2027-03-01")).status).toBe(400);
    expect((await get(ids.ana, "2027-03-02", "2027-03-01")).status).toBe(400);
    expect((await get(ids.ana, "2027-03-01", "2028-03-01")).status).toBe(400);
    expect((await get(ids.clinic, "2027-03-01", "2027-03-01")).status).toBe(404);
  });
});

describe("POST /appointments", () => {
  test("marca e tira o horário da lista", async () => {
    const res = await post(MONDAY_9);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ start: MONDAY_9, status: "scheduled" });
    const { days } = await availability("2027-03-01");
    expect(days[0]!.slots.map((s) => s.start)).not.toContain(MONDAY_9);
  });

  test("aceita o mesmo instante em outro fuso", async () => {
    const res = await post("2027-03-01T12:00:00Z");
    expect(await res.json()).toMatchObject({ start: MONDAY_9 });
  });

  test.each([
    ["2027-03-01T17:45:00-03:00", "fora do horário de atendimento"],
    ["2027-03-10T15:00:00-03:00", "data indisponível: Reunião"],
    ["2027-02-25T13:59:00-03:00", "antecedência mínima de 120 minutos; fora do horário de atendimento"],
    ["2027-06-01T09:00:00-03:00", "só é possível marcar com até 90 dias de antecedência"],
  ])("recusa %s: %s", async (start, message) => {
    const res = await post(start);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "slot_unavailable", message } });
  });

  test("recusa corpo inválido", async () => {
    expect((await post("2027-03-01T09:00:00")).status).toBe(400); // sem fuso
    expect((await post("2027-03-01T09:00:30-03:00")).status).toBe(400);
    expect((await post(MONDAY_9, { serviceId: ids.clinic })).status).toBe(404);
  });
});

describe("DELETE /appointments/:id", () => {
  test("cancelar libera o horário, e repetir é inofensivo", async () => {
    const res = await post(MONDAY_9);
    if (res.status !== 201) throw new Error("esperava 201");
    const { id } = await res.json();
    expect((await post(MONDAY_9)).status).toBe(409);

    for (let i = 0; i < 2; i++) {
      const cancelled = await api.appointments[":id"].$delete({ param: { id } });
      expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    }
    expect((await post(MONDAY_9)).status).toBe(201);
  });

  test("404 quando não existe", async () => {
    const res = await api.appointments[":id"].$delete({ param: { id: ids.clinic } });
    expect(res.status).toBe(404);
  });
});

describe("concorrência", () => {
  test("dois pedidos simultâneos para o mesmo horário: só um marca", async () => {
    const responses = await Promise.all([post(MONDAY_9), post(MONDAY_9)]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.select().from(appointments)).toHaveLength(1);
  });

  test("vinte pedidos sobrepostos, com inícios diferentes: só um marca", async () => {
    const times = ["09:00", "09:10", "09:20", "09:25"];
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => post(`2027-03-01T${times[i % 4]}:00-03:00`)),
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(19);
  });

  test("a constraint segura mesmo quem grava direto no banco, sem o lock", async () => {
    const insert = (start: string, end: string) =>
      db.insert(appointments).values({
        professionalId: ids.ana,
        ...patient,
        startsAt: new Date(start),
        endsAt: new Date(end),
        createdAt: new Date(NOW),
      });
    const results = await Promise.allSettled([
      insert("2027-03-01T12:00:00Z", "2027-03-01T12:30:00Z"),
      insert("2027-03-01T12:15:00Z", "2027-03-01T12:45:00Z"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("encaixe e marcação normal simultâneos: o segundo sempre enxerga o primeiro", async () => {
    for (const hour of ["08", "09", "10", "11", "14", "15", "16", "17"]) {
      const start = `2027-03-01T${hour}:00:00-03:00`;
      const [normal, extra] = await Promise.all([post(start), overbook(start)]);
      if (extra.status !== 201) throw new Error("encaixe recusado");
      const { overbooking } = await extra.json();
      const sawNormal = overbooking!.overriddenRules.some((r) => r.code === "already_booked");
      expect(normal.status).toBe(sawNormal ? 201 : 409);
    }
  });
});

describe("encaixe", () => {
  test("marca fora das regras e registra motivo, responsável e regras ignoradas", async () => {
    await post("2027-03-01T17:30:00-03:00");
    const res = await overbook("2027-03-01T17:45:00-03:00");
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      overbooking: {
        reason: "Dor aguda",
        authorizedBy: "Carla",
        overriddenRules: [{ code: "outside_working_hours" }, { code: "already_booked" }],
      },
    });
  });

  test("ocupa o horário para as marcações normais", async () => {
    await overbook(MONDAY_9);
    expect((await post(MONDAY_9)).status).toBe(409);
  });

  test("a rota comum não aceita campos de encaixe", async () => {
    const json = { ...booking(MONDAY_9), reason: "x", authorizedBy: "y" };
    expect((await api.appointments.$post({ json })).status).toBe(400);
  });
});

describe("lembretes", () => {
  const redisUrl = process.env.TEST_REDIS_URL ?? "redis://localhost:6380/1";
  const reminders = createReminders(redisUrl);
  const queue = new Queue("reminders", { connection: { url: redisUrl } });
  const app = testClient(createApp({ db, now: () => NOW, reminders }));

  beforeAll(async () => {
    await queue.waitUntilReady();
    // O produtor falha na hora sem conexão; espera a dele abrir.
    await Bun.sleep(200);
  });
  afterAll(async () => {
    await Promise.all([reminders.close(), queue.close()]);
  });

  test("marcar agenda o job para 24h antes; cancelar remove", async () => {
    const res = await app.appointments.$post({ json: booking(MONDAY_9) });
    if (res.status !== 201) throw new Error("esperava 201");
    const { id } = await res.json();
    const job = await queue.getJob(`reminder-${id}`);
    expect(job!.opts.delay).toBe(Date.parse(MONDAY_9) - 24 * 3_600_000 - NOW);

    await app.appointments[":id"].$delete({ param: { id } });
    expect(await queue.getJob(`reminder-${id}`)).toBeUndefined();
  });

  test("com o Redis fora do ar, marcar e cancelar continuam respondendo", async () => {
    const offline = createReminders("redis://localhost:1");
    const degraded = testClient(createApp({ db, now: () => NOW, reminders: offline }));
    const res = await degraded.appointments.$post({ json: booking(MONDAY_9) });
    if (res.status !== 201) throw new Error("esperava 201");
    const { id } = await res.json();
    expect((await degraded.appointments[":id"].$delete({ param: { id } })).status).toBe(200);
    void offline.close().catch(() => {});
  });

  test("não envia lembrete de consulta cancelada", async () => {
    const res = await post(MONDAY_9);
    if (res.status !== 201) throw new Error("esperava 201");
    const { id } = await res.json();
    const sent: string[] = [];
    const send = async (_phone: string, text: string) => void sent.push(text);

    await sendReminder(db, id, send);
    expect(sent[0]).toContain("Dra. Ana Prado em 01/03 às 09:00");
    await db.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, id));
    await sendReminder(db, id, send);
    expect(sent).toHaveLength(1);
  });
});

test("documentação OpenAPI lista as rotas", async () => {
  const app = createApp({ db, now: () => NOW, reminders: noReminders });
  const doc = (await (await app.request("/openapi.json")).json()) as { paths: object };
  expect(Object.keys(doc.paths)).toEqual([
    "/professionals/{id}/availability",
    "/appointments",
    "/appointments/overbookings",
    "/appointments/{id}",
  ]);
});
