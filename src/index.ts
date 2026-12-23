import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { connect } from "./db/client.ts";
import { createReminders, noReminders } from "./queue/reminders.ts";

const { db } = connect(config.databaseUrl);
const reminders = config.redisUrl ? createReminders(config.redisUrl) : noReminders;
const app = createApp({ db, now: Date.now, reminders });

const server = Bun.serve({ port: config.port, fetch: app.fetch });
console.log(`API em ${server.url} (documentação em ${server.url}docs)`);
