import { Temporal } from "temporal-polyfill";

/** Intervalo semiaberto [start, end) em milissegundos desde a época (UTC). */
export type Interval = { start: number; end: number };

export const MINUTE = 60_000;

export const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
export const contains = (outer: Interval, inner: Interval) =>
  outer.start <= inner.start && inner.end <= outer.end;

const zoned = (epoch: number, timeZone: string) =>
  Temporal.Instant.fromEpochMilliseconds(epoch).toZonedDateTimeISO(timeZone);

/** Data local (YYYY-MM-DD) de um instante. */
export const dateOf = (epoch: number, timeZone: string) =>
  zoned(epoch, timeZone).toPlainDate().toString();

/** Ex.: 2027-03-01T08:00:00-03:00 */
export const formatInstant = (epoch: number, timeZone: string) =>
  zoned(epoch, timeZone).toString({ timeZoneName: "never", smallestUnit: "second" });

export const parseInstant = (iso: string) => Temporal.Instant.from(iso).epochMilliseconds;

export const addDays = (date: string, days: number) =>
  Temporal.PlainDate.from(date).add({ days }).toString();

export const daysBetween = (from: string, to: string) =>
  Temporal.PlainDate.from(from).until(to, { largestUnit: "days" }).days;

/** Dia da semana ISO: 1 = segunda … 7 = domingo. */
export const weekdayOf = (date: string) => Temporal.PlainDate.from(date).dayOfWeek;

export function eachDate(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
  return dates;
}

/** Primeiro instante do dia. Nem sempre é 00:00: há países que adiantam o relógio à meia-noite. */
export const startOfDay = (date: string, timeZone: string) =>
  Temporal.PlainDate.from(date).toZonedDateTime(timeZone).epochMilliseconds;

/**
 * Converte hora de parede em instante, tratando as bordas do horário de verão:
 * - hora que não existe (relógio adiantou): vira o instante da mudança
 * - hora que acontece duas vezes (relógio atrasou): `ambiguous` escolhe qual delas
 */
export function wallTime(
  date: string,
  time: string,
  timeZone: string,
  ambiguous: "earlier" | "later" = "earlier",
): number {
  if (time.startsWith("24:")) return startOfDay(addDays(date, 1), timeZone);

  const wall = Temporal.PlainDate.from(date).toPlainDateTime(time);
  const resolved = wall.toZonedDateTime(timeZone, { disambiguation: ambiguous });
  if (resolved.toPlainDateTime().equals(wall)) return resolved.epochMilliseconds;

  const beforeGap = wall.toZonedDateTime(timeZone, { disambiguation: "earlier" });
  return beforeGap.getTimeZoneTransition("next")!.epochMilliseconds;
}
