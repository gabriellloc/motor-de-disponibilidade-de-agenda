import {
  addDays,
  contains,
  dateOf,
  eachDate,
  type Interval,
  MINUTE,
  overlaps,
  startOfDay,
  wallTime,
  weekdayOf,
} from "./time.ts";

/** Datas são YYYY-MM-DD e horas HH:MM, sempre no fuso da clínica. */
export type Block = {
  from: string;
  to: string;
  /** Com start/end, bloqueia só esse trecho em cada dia do período. */
  start?: string | null;
  end?: string | null;
  reason: string;
};

export type WorkingHours = {
  /** ISO: 1 = segunda … 7 = domingo. */
  weekday: number;
  start: string;
  end: string;
};

/** Tudo o que decide se um horário é livre. */
export type Agenda = {
  timeZone: string;
  minNoticeMinutes: number;
  horizonDays: number;
  workingHours: WorkingHours[];
  clinicBlocks: Block[];
  professionalBlocks: Block[];
  /** Apenas consultas ativas; canceladas não entram aqui. */
  booked: Interval[];
};

export const VIOLATION_CODES = [
  "in_the_past",
  "min_notice",
  "beyond_horizon",
  "clinic_blocked",
  "professional_blocked",
  "outside_working_hours",
  "already_booked",
] as const;

export type Violation = { code: (typeof VIOLATION_CODES)[number]; message: string };

export type Slot = Interval;
export type DayAvailability = {
  date: string;
  slots: Slot[];
  unavailable: (Slot & { reasons: Violation[] })[];
  /** Preenchido só quando o dia não tem nenhum horário livre. */
  reasons: Violation[];
};

const OUTSIDE_HOURS: Violation = {
  code: "outside_working_hours",
  message: "fora do horário de atendimento",
};

/** Agenda convertida em instantes, para que as regras só comparem números. */
type Resolved = {
  work: (Interval & { date: string })[];
  blocks: (Interval & { violation: Violation })[];
  booked: Interval[];
  now: number;
  earliest: number;
  horizonEnd: number;
  minNoticeMinutes: number;
  horizonDays: number;
};

function resolveBlocks(
  blocks: Block[],
  code: "clinic_blocked" | "professional_blocked",
  dates: string[],
  timeZone: string,
): Resolved["blocks"] {
  return blocks.flatMap(({ from, to, start, end, reason }) =>
    dates
      .filter((date) => from <= date && date <= to)
      .map((date) => ({
        start: start ? wallTime(date, start, timeZone, "earlier") : startOfDay(date, timeZone),
        // Na hora repetida, o bloqueio cobre as duas ocorrências.
        end: end ? wallTime(date, end, timeZone, "later") : startOfDay(addDays(date, 1), timeZone),
        violation: { code, message: `data indisponível: ${reason}` },
      })),
  );
}

function resolve(agenda: Agenda, from: string, to: string, now: number): Resolved {
  const { timeZone, minNoticeMinutes, horizonDays } = agenda;
  const dates = eachDate(from, to);
  return {
    work: dates.flatMap((date) =>
      agenda.workingHours
        .filter(({ weekday }) => weekday === weekdayOf(date))
        .map(({ start, end }) => ({
          date,
          start: wallTime(date, start, timeZone),
          end: wallTime(date, end, timeZone),
        })),
    ),
    blocks: [
      ...resolveBlocks(agenda.clinicBlocks, "clinic_blocked", dates, timeZone),
      ...resolveBlocks(agenda.professionalBlocks, "professional_blocked", dates, timeZone),
    ],
    booked: agenda.booked,
    now,
    earliest: now + minNoticeMinutes * MINUTE,
    // O horizonte conta dias de calendário: o último dia vale inteiro.
    horizonEnd: startOfDay(addDays(dateOf(now, timeZone), horizonDays + 1), timeZone),
    minNoticeMinutes,
    horizonDays,
  };
}

function violationsOf(slot: Slot, r: Resolved): Violation[] {
  const violations: Violation[] = [];

  if (slot.start < r.now) {
    violations.push({ code: "in_the_past", message: "horário já passou" });
  } else if (slot.start < r.earliest) {
    violations.push({
      code: "min_notice",
      message: `antecedência mínima de ${r.minNoticeMinutes} minutos`,
    });
  } else if (slot.start >= r.horizonEnd) {
    violations.push({
      code: "beyond_horizon",
      message: `só é possível marcar com até ${r.horizonDays} dias de antecedência`,
    });
  }

  for (const block of r.blocks) {
    if (overlaps(block, slot)) violations.push(block.violation);
  }
  if (!r.work.some((work) => contains(work, slot))) violations.push(OUTSIDE_HOURS);
  if (r.booked.some((booked) => overlaps(booked, slot))) {
    violations.push({ code: "already_booked", message: "horário já ocupado" });
  }
  return unique(violations);
}

const unique = (violations: Violation[]) => [
  ...new Map(violations.map((v) => [`${v.code}:${v.message}`, v])).values(),
];

/** Regras que o horário viola. Lista vazia significa que ele é livre. */
export function checkSlot(agenda: Agenda, slot: Slot, now: number): Violation[] {
  const from = dateOf(slot.start, agenda.timeZone);
  const to = dateOf(slot.end - 1, agenda.timeZone);
  return violationsOf(slot, resolve(agenda, from, to, now));
}

/** Horários oferecidos por dia, de `from` a `to` (inclusive). */
export function listAvailability(
  agenda: Agenda,
  query: { from: string; to: string; durationMinutes: number; stepMinutes: number; now: number },
): DayAvailability[] {
  const resolved = resolve(agenda, query.from, query.to, query.now);
  const duration = query.durationMinutes * MINUTE;
  const step = query.stepMinutes * MINUTE;

  return eachDate(query.from, query.to).map((date) => {
    const starts = new Set<number>();
    for (const work of resolved.work.filter((w) => w.date === date)) {
      for (let start = work.start; start + duration <= work.end; start += step) starts.add(start);
    }

    const slots: Slot[] = [];
    const unavailable: DayAvailability["unavailable"] = [];
    for (const start of [...starts].sort((a, b) => a - b)) {
      const slot = { start, end: start + duration };
      const reasons = violationsOf(slot, resolved);
      if (reasons.length === 0) slots.push(slot);
      else unavailable.push({ ...slot, reasons });
    }

    let reasons: Violation[] = [];
    if (slots.length === 0) {
      reasons = unavailable.length
        ? unique(unavailable.flatMap((slot) => slot.reasons))
        : [OUTSIDE_HOURS];
    }
    return { date, slots, unavailable, reasons };
  });
}
