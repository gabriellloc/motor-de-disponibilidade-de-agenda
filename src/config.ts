export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://agenda:agenda@localhost:5433/agenda",
  /** Opcional: sem Redis a API funciona, mas não agenda lembretes. */
  redisUrl: process.env.REDIS_URL,
};
