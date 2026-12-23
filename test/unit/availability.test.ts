import { describe, expect, test } from "bun:test";
import { type Agenda, checkSlot, listAvailability } from "../../src/domain/availability.ts";
import { formatInstant, MINUTE, parseInstant } from "../../src/domain/time.ts";

// 2027-03-01 é segunda-feira. O relógio é sempre injetado.
const NOW = parseInstant("2027-02-28T12:00:00-03:00");

const agenda = (overrides: Partial<Agenda> = {}): Agenda => ({
  timeZone: "America/Sao_Paulo",
  minNoticeMinutes: 120,
  horizonDays: 60,
  workingHours: [
    { weekday: 1, start: "08:00", end: "12:00" },
    { weekday: 1, start: "14:00", end: "18:00" },
  ],
  clinicBlocks: [],
  professionalBlocks: [],
  booked: [],
  ...overrides,
});

const slotAt = (iso: string, minutes = 30) => {
  const start = parseInstant(iso);
  return { start, end: start + minutes * MINUTE };
};
const codes = (a: Agenda, iso: string, minutes = 30, now = NOW) =>
  checkSlot(a, slotAt(iso, minutes), now).map((v) => v.code);

/** Horários livres de um dia, como HH:MM local. */
const free = (a: Agenda, date: string, durationMinutes = 30, now = NOW, stepMinutes = 30) =>
  listAvailability(a, { from: date, to: date, durationMinutes, stepMinutes, now })[0]!.slots.map(
    (slot) => formatInstant(slot.start, a.timeZone).slice(11, 16),
  );

describe("expediente", () => {
  test("lista os horários dos dois turnos e pula o almoço", () => {
    const slots = free(agenda(), "2027-03-01");
    expect(slots).toHaveLength(16);
    expect(slots.slice(6, 10)).toEqual(["11:00", "11:30", "14:00", "14:30"]);
    expect(slots.at(-1)).toBe("17:30");
  });

  test("consulta que começa dentro mas termina depois do expediente é recusada", () => {
    expect(codes(agenda(), "2027-03-01T17:30:00-03:00")).toEqual([]);
    expect(codes(agenda(), "2027-03-01T17:45:00-03:00")).toEqual(["outside_working_hours"]);
    expect(codes(agenda(), "2027-03-01T17:30:00-03:00", 60)).toEqual(["outside_working_hours"]);
  });

  test("consulta não atravessa o almoço", () => {
    expect(codes(agenda(), "2027-03-01T11:30:00-03:00", 180)).toEqual(["outside_working_hours"]);
  });

  test("dia sem atendimento explica o motivo", () => {
    const query = { from: "2027-03-07", to: "2027-03-07", durationMinutes: 30, stepMinutes: 30 };
    const [sunday] = listAvailability(agenda(), { ...query, now: NOW });
    expect(sunday!.slots).toEqual([]);
    expect(sunday!.reasons[0]!.message).toBe("fora do horário de atendimento");
  });

  test("turno pode terminar à meia-noite", () => {
    const a = agenda({ workingHours: [{ weekday: 1, start: "23:00", end: "24:00" }] });
    expect(free(a, "2027-03-01")).toEqual(["23:00", "23:30"]);
  });
});

describe("bloqueios", () => {
  const carnaval = { from: "2027-03-01", to: "2027-03-02", reason: "Carnaval" };

  test("dia inteiro, com o motivo na mensagem", () => {
    const a = agenda({ clinicBlocks: [carnaval] });
    expect(free(a, "2027-03-01")).toEqual([]);
    expect(checkSlot(a, slotAt("2027-03-01T09:00:00-03:00"), NOW)).toEqual([
      { code: "clinic_blocked", message: "data indisponível: Carnaval" },
    ]);
    expect(free(a, "2027-03-08")).toHaveLength(16);
  });

  test("meio período bloqueia só o trecho, e encostar na borda é permitido", () => {
    const reuniao = { ...carnaval, start: "14:00", end: "16:00", reason: "Reunião" };
    const a = agenda({ professionalBlocks: [reuniao] });
    expect(free(a, "2027-03-01")).toEqual([
      ...["08:00", "08:30", "09:00", "09:30", "10:00", "10:30", "11:00", "11:30"],
      ...["16:00", "16:30", "17:00", "17:30"],
    ]);
    expect(codes(a, "2027-03-01T15:45:00-03:00")).toEqual(["professional_blocked"]);
    expect(codes(a, "2027-03-01T16:00:00-03:00")).toEqual([]);
  });

  test("consulta que envolve um bloqueio curto é recusada", () => {
    const cafe = { ...carnaval, start: "09:10", end: "09:20", reason: "Café" };
    const a = agenda({ professionalBlocks: [cafe] });
    expect(codes(a, "2027-03-01T09:00:00-03:00")).toEqual(["professional_blocked"]);
  });
});

describe("consultas marcadas", () => {
  const a = agenda({ booked: [slotAt("2027-03-01T09:00:00-03:00")] });

  test("sobreposição parcial é recusada; consultas encostadas não", () => {
    expect(codes(a, "2027-03-01T08:45:00-03:00")).toEqual(["already_booked"]);
    expect(codes(a, "2027-03-01T09:15:00-03:00")).toEqual(["already_booked"]);
    expect(codes(a, "2027-03-01T08:30:00-03:00")).toEqual([]);
    expect(codes(a, "2027-03-01T09:30:00-03:00")).toEqual([]);
  });

  test("procedimento de 60 min some quando só cabem 30", () => {
    expect(free(a, "2027-03-01", 60).slice(0, 3)).toEqual(["08:00", "09:30", "10:00"]);
  });

  test("retorno de 15 min usa grade de 15", () => {
    expect(free(agenda(), "2027-03-01", 15, NOW, 15).slice(0, 3)).toEqual([
      "08:00",
      "08:15",
      "08:30",
    ]);
  });
});

describe("antecedência e horizonte", () => {
  const now = parseInstant("2027-03-01T08:00:00-03:00");

  test("exatamente no limite da antecedência pode; um minuto antes não", () => {
    expect(codes(agenda(), "2027-03-01T10:00:00-03:00", 30, now)).toEqual([]);
    expect(codes(agenda(), "2027-03-01T09:59:00-03:00", 30, now)).toEqual(["min_notice"]);
    expect(free(agenda(), "2027-03-01", 30, now)[0]).toBe("10:00");
  });

  test("horário passado tem motivo próprio", () => {
    const a = agenda({ minNoticeMinutes: 0 });
    expect(codes(a, "2027-03-01T08:00:00-03:00", 30, now + MINUTE)).toEqual(["in_the_past"]);
  });

  test("o último dia do horizonte vale inteiro; o seguinte não", () => {
    const a = agenda({ horizonDays: 7 });
    expect(codes(a, "2027-03-08T17:30:00-03:00", 30, now)).toEqual([]);
    const b = agenda({ horizonDays: 6 });
    expect(codes(b, "2027-03-08T08:00:00-03:00", 30, now)).toEqual(["beyond_horizon"]);
  });
});

test("devolve todos os motivos de uma vez", () => {
  const a = agenda({ clinicBlocks: [{ from: "2027-03-07", to: "2027-03-07", reason: "Recesso" }] });
  expect(codes(a, "2027-03-07T09:00:00-03:00")).toEqual([
    "clinic_blocked",
    "outside_working_hours",
  ]);
});
