import { config } from "../config.ts";
import { connect } from "./client.ts";

const { migrate, close } = connect(config.databaseUrl);
await migrate();
await close();
console.log("migrations aplicadas");
