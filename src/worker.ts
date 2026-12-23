import { config } from "./config.ts";
import { connect } from "./db/client.ts";
import { startReminderWorker } from "./queue/reminders.ts";

if (!config.redisUrl) throw new Error("defina REDIS_URL para rodar o worker");

const { db } = connect(config.databaseUrl);
// Ponto de troca pelo envio real via WhatsApp.
const worker = startReminderWorker(config.redisUrl, db, async (phone, text) => {
  console.log(`[lembrete simulado] ${phone}: ${text}`);
});
worker.on("failed", (job, error) => console.error(`lembrete ${job?.id} falhou:`, error.message));
worker.on("error", (error) => console.error("worker:", error.message));
console.log("worker de lembretes rodando");
