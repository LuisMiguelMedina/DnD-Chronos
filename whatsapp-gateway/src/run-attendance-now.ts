/**
 * Script CLI para ejecutar el job de encuesta de asistencia bajo demanda o mediante Programador de Tareas.
 * Uso:
 *   npx tsx src/run-attendance-now.ts
 *   npx tsx src/run-attendance-now.ts --date 2026-12-05
 *   npx tsx src/run-attendance-now.ts --date 2026-12-05 --group 120363431644729615@g.us --dry-run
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
import {
  getLocalDateAndTime,
  type CampaignPollConfig,
} from "./attendance-recurrence.js";
import { AttendanceDispatchStore } from "./attendance-store.js";
import { fetchCalendarEventsFromFirebase } from "./attendance-firebase.js";
import {
  createBaileysPollAdapter,
  DEFAULT_CAMPAIGN_CONFIGS,
  runAttendanceJob,
  type PollPayload,
  type WhatsAppPollAdapter,
} from "./attendance-scheduler.js";

function parseCliArgs(argv: string[]): {
  date?: string;
  groupJid?: string;
  storePath?: string;
  dryRun: boolean;
} {
  let date: string | undefined;
  let groupJid: string | undefined;
  let storePath: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--date" && argv[i + 1]) {
      date = argv[++i];
    } else if (arg === "--group" && argv[i + 1]) {
      groupJid = argv[++i];
    } else if (arg === "--store" && argv[i + 1]) {
      storePath = argv[++i];
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }
  return { date, groupJid, storePath, dryRun };
}

function loadCampaigns(overrideGroupJid?: string): CampaignPollConfig[] {
  const configFile = resolve(process.cwd(), "campaigns.config.json");
  let campaigns = DEFAULT_CAMPAIGN_CONFIGS;
  if (existsSync(configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, "utf-8")) as CampaignPollConfig[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        campaigns = parsed;
      }
    } catch {
      // Fallback a default
    }
  }
  if (overrideGroupJid) {
    return campaigns.map((c) => ({ ...c, groupJid: overrideGroupJid }));
  }
  return campaigns;
}

async function connectSingleShotSocket(authDir: string): Promise<WASocket> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version: [number, number, number] | undefined;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    version = undefined;
  }

  return new Promise<WASocket>((resolveSocket, rejectSocket) => {
    const timeout = setTimeout(() => {
      rejectSocket(new Error("Timeout (20s) al conectar la sesión de WhatsApp."));
    }, 20_000);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      ...(version ? { version } : {}),
    });

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (update) => {
      if (update.connection === "open") {
        clearTimeout(timeout);
        resolveSocket(sock);
      } else if (update.connection === "close") {
        clearTimeout(timeout);
        rejectSocket(
          new Error(
            `Conexión de WhatsApp cerrada antes de abrir: ${update.lastDisconnect?.error?.message ?? "desconocido"}`,
          ),
        );
      }
    });
  });
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const authDir =
    process.env.WHATSAPP_AUTH_DIR ||
    resolve(process.cwd(), "..", "data", "wa-auth");
  const rtdbBaseUrl =
    process.env.FIREBASE_RTDB_URL?.trim() ||
    "https://multiverseofmadness21-fefd9-default-rtdb.firebaseio.com";
  const firebaseAuthToken = process.env.FIREBASE_AUTH_TOKEN?.trim() || "";
  const storePath =
    cli.storePath ||
    process.env.ATTENDANCE_STORE_PATH?.trim() ||
    resolve(authDir, "..", "attendance-dispatches.json");

  const campaigns = loadCampaigns(cli.groupJid);
  const timezone = campaigns[0]?.timezone || "America/Mexico_City";
  const targetDateIso = cli.date || getLocalDateAndTime(new Date(), timezone).dateIso;

  const store = new AttendanceDispatchStore(storePath);

  if (cli.dryRun) {
    const dryAdapter: WhatsAppPollAdapter = {
      async sendPoll(groupJid: string, poll: PollPayload) {
        console.log(`[DRY-RUN] Encuesta que se enviaría a ${groupJid}:`, JSON.stringify(poll));
        return { messageId: "dry-run-msg-id" };
      },
      async sendEvent(groupJid: string, event) {
        console.log(`[DRY-RUN] Widget de Evento que se enviaría a ${groupJid}:`, JSON.stringify(event));
        return { messageId: "dry-run-event-id" };
      },
      async notifyGmError(gmJid: string, message: string) {
        console.log(`[DRY-RUN] Aviso a GM (${gmJid}): ${message}`);
      },
    };

    const summaries = await runAttendanceJob({
      targetDateIso,
      campaigns,
      store,
      adapter: dryAdapter,
      loadEvents: () =>
        fetchCalendarEventsFromFirebase({
          rtdbBaseUrl,
          authToken: firebaseAuthToken,
        }),
    });
    console.log("Resultado (DRY-RUN):", JSON.stringify(summaries, null, 2));
    return;
  }

  let sock: WASocket | null = null;
  try {
    sock = await connectSingleShotSocket(authDir);
    const rawUserId = sock.user?.id?.replace(/:\d+@/, "@") || "";
    const gmNotifyJid = process.env.GM_NOTIFY_JID?.trim() || rawUserId;
    const adapter = createBaileysPollAdapter(() => sock);

    const summaries = await runAttendanceJob({
      targetDateIso,
      campaigns,
      store,
      adapter,
      gmNotifyJid,
      loadEvents: () =>
        fetchCalendarEventsFromFirebase({
          rtdbBaseUrl,
          authToken: firebaseAuthToken,
        }),
    });

    console.log("Resultado:", JSON.stringify(summaries, null, 2));
  } finally {
    if (sock) {
      await new Promise((r) => setTimeout(r, 1500));
      sock.end(undefined);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Error fatal en run-attendance-now:", err);
    process.exit(1);
  });
