import { config } from "../config.ts";
import { connect, type Db } from "./client.ts";
import { blocks, clinics, professionals, services, workingHours } from "./schema.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** IDs fixos, para os exemplos do README e os testes. */
export const ids = {
  clinic: uuid(1),
  ana: uuid(11),
  bruno: uuid(12),
  consulta: uuid(21),
  retorno: uuid(22),
  procedimento: uuid(23),
};

/** Pode rodar mais de uma vez: linhas que já existem são mantidas. */
export async function seed(db: Db) {
  await db.transaction(async (tx) => {
    await tx
      .insert(clinics)
      .values({
        id: ids.clinic,
        name: "Clínica Aurora",
        timeZone: "America/Sao_Paulo",
        minNoticeMinutes: 120,
        horizonDays: 90,
      })
      .onConflictDoNothing();

    await tx
      .insert(professionals)
      .values([
        { id: ids.ana, clinicId: ids.clinic, name: "Dra. Ana Prado", defaultDurationMinutes: 30 },
        { id: ids.bruno, clinicId: ids.clinic, name: "Dr. Bruno Reis", defaultDurationMinutes: 45 },
      ])
      .onConflictDoNothing();

    await tx
      .insert(services)
      .values([
        { id: ids.consulta, clinicId: ids.clinic, name: "Consulta", durationMinutes: 30 },
        { id: ids.retorno, clinicId: ids.clinic, name: "Retorno", durationMinutes: 15 },
        { id: ids.procedimento, clinicId: ids.clinic, name: "Procedimento", durationMinutes: 60 },
      ])
      .onConflictDoNothing();

    // Ana: segunda a sexta com almoço. Bruno: terça e quinta à tarde, sábado de manhã.
    const ana = [1, 2, 3, 4, 5].flatMap((weekday) => [
      { professionalId: ids.ana, weekday, start: "08:00", end: "12:00" },
      { professionalId: ids.ana, weekday, start: "14:00", end: "18:00" },
    ]);
    const bruno = [
      { professionalId: ids.bruno, weekday: 2, start: "13:00", end: "19:00" },
      { professionalId: ids.bruno, weekday: 4, start: "13:00", end: "19:00" },
      { professionalId: ids.bruno, weekday: 6, start: "08:00", end: "12:00" },
    ];
    await tx
      .insert(workingHours)
      .values([...ana, ...bruno].map((hours, i) => ({ id: uuid(100 + i), ...hours })))
      .onConflictDoNothing();

    await tx
      .insert(blocks)
      .values([
        {
          id: uuid(201),
          clinicId: ids.clinic,
          from: "2027-02-15",
          to: "2027-02-17",
          reason: "Carnaval",
        },
        {
          id: uuid(202),
          clinicId: ids.clinic,
          professionalId: ids.ana,
          from: "2027-03-10",
          to: "2027-03-10",
          start: "14:00",
          end: "16:00",
          reason: "Reunião",
        },
        {
          id: uuid(203),
          clinicId: ids.clinic,
          professionalId: ids.bruno,
          from: "2027-03-01",
          to: "2027-03-05",
          reason: "Congresso",
        },
      ])
      .onConflictDoNothing();
  });
}

if (import.meta.main) {
  const { db, close } = connect(config.databaseUrl);
  await seed(db);
  await close();
  console.log("seed aplicado", ids);
}
