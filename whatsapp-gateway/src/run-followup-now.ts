/**
 * Ejecuta solo seguimientos y verificaciones de cancelación (útil para probar en grupo Test).
 *
 *   npx tsx src/run-followup-now.ts
 *   npx tsx src/run-followup-now.ts --group 120363431644729615@g.us
 */

import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import makeWASocket, {
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { type CampaignPollConfig } from "./attendance-recurrence.js";
import { AttendanceDispatchStore } from "./attendance-store.js";
import {
  createBaileysPollAdapter,
  DEFAULT_CAMPAIGN_CONFIGS,
  runAttendanceCancelChecks,
  runAttendanceFollowups,
} from "./attendance-scheduler.js";

function loadCampaigns(): CampaignPollConfig[] {
  const configFile = resolve(process.cwd(), "campaigns.config.json");
  if (existsSync(configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, "utf-8")) as CampaignPollConfig[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      /* default */
    }
  }
  return DEFAULT_CAMPAIGN_CONFIGS;
}

async function connect(authDir: string): Promise<WASocket> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version: [number, number, number] | undefined;
  try {
    version = (await fetchLatestBaileysVersion()).version;
  } catch {
    version = undefined;
  }
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
  });
  sock.ev.on("creds.update", saveCreds);
  await new Promise<void>((resolvePromise, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timeout esperando conexión WA")), 45_000);
    sock.ev.on("connection.update", ({ connection }) => {
      if (connection === "open") {
        clearTimeout(timeout);
        resolvePromise();
      }
      if (connection === "close") {
        clearTimeout(timeout);
        reject(new Error("Conexión WA cerrada antes de abrir"));
      }
    });
  });
  return sock;
}

async function main() {
  const groupArg = process.argv.includes("--group")
    ? process.argv[process.argv.indexOf("--group") + 1]
    : undefined;
  const authDir = process.env.WHATSAPP_AUTH_DIR?.trim() || "./data/wa-auth";
  const storePath =
    process.env.ATTENDANCE_STORE_PATH?.trim() ||
    resolve(authDir, "..", "attendance-dispatches.json");
  let campaigns = loadCampaigns();
  if (groupArg) {
    campaigns = campaigns.map((c) => ({ ...c, groupJid: groupArg }));
  }

  const store = new AttendanceDispatchStore(storePath);
  let sock: WASocket | null = null;
  try {
    sock = await connect(authDir);
    const adapter = createBaileysPollAdapter(() => sock);
    const log = {
      info: (m: string) => console.log(m),
      error: (m: string) => console.error(m),
    };
    await runAttendanceFollowups({ store, adapter, campaigns, logger: log });
    await runAttendanceCancelChecks({ store, adapter, logger: log });
    console.log("Listo: followups + cancel checks.");
  } finally {
    try {
      sock?.end(undefined);
    } catch {
      /* noop */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});