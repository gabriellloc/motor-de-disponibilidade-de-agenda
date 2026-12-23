import { describe, expect, test } from "bun:test";
import { type Agenda, checkSlot, listAvailability } from "../../src/domain/availability.ts";
import { formatInstant, MINUTE, parseInstant, startOfDay } from "../../src/domain/time.ts";

const agenda = (timeZone: string, weekday: number, start: string, end: string): Agenda => ({
  timeZone,
  minNoticeMinutes: 0,
  horizonDays: 60,
  workingHours: [{ weekday, start, end }],
  clinicBlocks: [],
  professionalBlocks: [],
  booked: [],
});

const starts = (a: Agenda, date: string, now: string, durationMinutes = 60) =>
  listAvailability(a, {
    from: date,
    to: date,
    durationMinutes,
    stepMinutes: durationMinutes,
    now: parseInstant(now),
  })[0]!.slots.map((slot) => formatInstant(slot.start, a.timeZone).slice(11));

describe("America/Manaus com servidor em UTC", () => {
  const a = agenda("America/Manaus", 1, "20:00", "23:00");

  test("consulta à noite continua no dia local, mesmo já sendo o dia seguinte em UTC", () => {
    expect(starts(a, "2027-03-01", "2027-02-28T12:00:00Z")).toEqual([
      "20:00:00-04:00",
      "21:00:00-04:00",
      "22:00:00-04:00",
    ]);
    const start = parseInstant("2027-03-02T01:00:00Z"); // segunda, 21:00 em Manaus
    expect(checkSlot(a, { start, end: start + 60 * MINUTE }, start - MINUTE)).toEqual([]);
  });

  test("o 'hoje' do horizonte é o da clínica, não o de UTC", () => {
    const sameDay = { ...a, horizonDays: 0 };
    // 00:30 de terça em UTC ainda é 20:30 de segunda em Manaus.
    expect(starts(sameDay, "2027-03-01", "2027-03-02T00:30:00Z")).toEqual([
      "21:00:00-04:00",
      "22:00:00-04:00",
    ]);
  });
});

describe("horário de verão em America/New_York", () => {
  test("o expediente fica no mesmo horário local antes e depois da mudança", () => {
    const a = agenda("America/New_York", 5, "09:00", "10:00");
    expect(starts(a, "2027-03-12", "2027-03-01T00:00:00Z")).toEqual(["09:00:00-05:00"]);
    expect(starts(a, "2027-03-19", "2027-03-01T00:00:00Z")).toEqual(["09:00:00-04:00"]);
  });

  test("a hora que não existe nunca é oferecida", () => {
    const a = agenda("America/New_York", 7, "00:00", "05:00");
    expect(starts(a, "2027-03-14", "2027-03-10T00:00:00Z")).toEqual([
      "00:00:00-05:00",
      "01:00:00-05:00",
      "03:00:00-04:00",
      "04:00:00-04:00",
    ]);
  });

  test("expediente que termina na hora inexistente para no instante da mudança", () => {
    const a = agenda("America/New_York", 7, "00:00", "02:30");
    expect(starts(a, "2027-03-14", "2027-03-10T00:00:00Z", 30)).toEqual([
      "00:00:00-05:00",
      "00:30:00-05:00",
      "01:00:00-05:00",
      "01:30:00-05:00",
    ]);
  });

  test("a hora repetida gera dois horários distintos", () => {
    const a = agenda("America/New_York", 7, "00:00", "03:00");
    expect(starts(a, "2027-11-07", "2027-11-01T00:00:00Z")).toEqual([
      "00:00:00-04:00",
      "01:00:00-04:00",
      "01:00:00-05:00",
      "02:00:00-05:00",
    ]);
  });

  test("bloqueio na hora repetida cobre as duas ocorrências", () => {
    const a = agenda("America/New_York", 7, "00:00", "03:00");
    a.professionalBlocks = [
      { from: "2027-11-07", to: "2027-11-07", start: "01:00", end: "01:59", reason: "Reunião" },
    ];
    expect(starts(a, "2027-11-07", "2027-11-01T00:00:00Z")).toEqual([
      "00:00:00-04:00",
      "02:00:00-05:00",
    ]);
  });
});

test("dia que começa à 01:00 (Chile adianta o relógio à meia-noite)", () => {
  expect(formatInstant(startOfDay("2027-09-05", "America/Santiago"), "America/Santiago")).toBe(
    "2027-09-05T01:00:00-03:00",
  );
  const a = agenda("America/Santiago", 7, "00:00", "03:00");
  expect(starts(a, "2027-09-05", "2027-09-01T00:00:00Z")).toEqual([
    "01:00:00-03:00",
    "02:00:00-03:00",
  ]);
});
