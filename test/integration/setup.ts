import { sql } from "drizzle-orm";
import postgres from "postgres";
import { connect } from "../../src/db/client.ts";
import { seed } from "../../src/db/seed.ts";

const url =
  process.env.TEST_DATABASE_URL ?? "postgres://agenda:agenda@localhost:5433/agenda_test";

/** Cria o banco de teste se preciso e aplica as migrations. */
export async function setupTestDb() {
  const target = new URL(url);
  const name = target.pathname.slice(1);
  // Os testes apagam dados: só aceitam um banco claramente de teste.
  if (!/^\w+_test$/.test(name)) throw new Error(`"${name}" não termina em _test`);

  target.pathname = "/postgres";
  const admin = postgres(target.href, { max: 1 });
  const [exists] = await admin`select 1 from pg_database where datname = ${name}`;
  if (!exists) await admin`create database ${admin(name)}`;
  await admin.end();

  const { db, migrate, close } = connect(url);
  await migrate();
  const reset = async () => {
    await db.execute(
      sql`truncate appointments, blocks, working_hours, services, professionals, clinics`,
    );
    await seed(db);
  };
  return { db, reset, close };
}
