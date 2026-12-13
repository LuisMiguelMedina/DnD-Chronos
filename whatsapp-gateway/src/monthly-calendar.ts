/**
 * Captura mensual del calendario de sesiones desde PapustanesEnMazmorras
 * usando el botón "Copiar Calendario" y lo envía al grupo de avisos de la comunidad.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GroupMetadata, WASocket } from "@whiskeysockets/baileys";
import { chromium } from "playwright";
import { getLocalDateAndTime } from "./attendance-recurrence.js";

export const DEFAULT_CALENDAR_URL =
  "https://luismiguelmedina.github.io/PapustanesEnMazmorras/";
export const DEFAULT_COMMUNITY_NAME = "Puro Pinche D&D Travestido";

export interface MonthlyCalendarDispatchState {
  lastSentMonth?: string;
  sentAtIso?: string;
  targetJid?: string;
  filename?: string;
}

export interface MonthlyCalendarSchedulerOptions {
  getSocket: () => WASocket | null;
  storePath: string;
  qdrantUrl?: string;
  communityName?: string;
  overrideGroupJid?: string;
  calendarUrl?: string;
  sendTime?: string;
  timezone?: string;
  gmNotifyJid?: string;
}

const CURSOR_COLLECTION = "bot_cursors";
const MONTHLY_CURSOR_POINT_ID = "00000000-0000-4000-a000-000000000001";

async function readQdrantCursor(qdrantUrl: string): Promise<MonthlyCalendarDispatchState | null> {
  const base = qdrantUrl.trim().replace(/\/+$/, "");
  if (!base) return null;
  try {
    const resp = await fetch(
      `${base}/collections/${CURSOR_COLLECTION}/points/${MONTHLY_CURSOR_POINT_ID}`,
      { method: "GET", signal: AbortSignal.timeout(5_000) },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { result?: { payload?: MonthlyCalendarDispatchState } };
    return data.result?.payload || null;
  } catch {
    return null;
  }
}

async function writeQdrantCursor(
  qdrantUrl: string,
  state: MonthlyCalendarDispatchState,
): Promise<void> {
  const base = qdrantUrl.trim().replace(/\/+$/, "");
  if (!base) return;
  try {
    const check = await fetch(`${base}/collections/${CURSOR_COLLECTION}`, {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    });
    if (!check.ok) {
      await fetch(`${base}/collections/${CURSOR_COLLECTION}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vectors: { size: 1, distance: "Cosine" } }),
        signal: AbortSignal.timeout(5_000),
      });
    }
    await fetch(`${base}/collections/${CURSOR_COLLECTION}/points?wait=true`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        points: [{ id: MONTHLY_CURSOR_POINT_ID, vector: [1], payload: state }],
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    console.warn("[CalendarioMensual] No se pudo guardar cursor en Qdrant:", err);
  }
}

function normalizeLabel(value: string | undefined | null): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function readDispatchState(storePath: string): MonthlyCalendarDispatchState {
  try {
    if (existsSync(storePath)) {
      return JSON.parse(readFileSync(storePath, "utf-8")) as MonthlyCalendarDispatchState;
    }
  } catch (err) {
    console.warn("[CalendarioMensual] No se pudo leer estado:", err);
  }
  return {};
}

function writeDispatchState(storePath: string, state: MonthlyCalendarDispatchState): void {
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, JSON.stringify(state, null, 2), "utf-8");
}

export async function findCommunityAnnouncementJid(
  sock: WASocket,
  communityName = DEFAULT_COMMUNITY_NAME,
): Promise<{ jid: string; subject: string } | null> {
  const groups = await sock.groupFetchAllParticipating();
  const target = normalizeLabel(communityName);
  const allGroups = Object.values(groups) as Array<
    GroupMetadata & { isCommunity?: boolean; isCommunityAnnounce?: boolean; linkedParent?: string }
  >;

  const community = allGroups.find(
    (g) => g.isCommunity && normalizeLabel(g.subject).includes(target),
  );

  if (community) {
    const announce = allGroups.find(
      (g) =>
        g.isCommunityAnnounce &&
        (g.linkedParent === community.id || normalizeLabel(g.subject).includes(target)),
    );
    if (announce) {
      return { jid: announce.id, subject: announce.subject };
    }
  }

  const directAnnounce = allGroups.find(
    (g) => g.isCommunityAnnounce && normalizeLabel(g.subject).includes(target),
  );
  if (directAnnounce) {
    return { jid: directAnnounce.id, subject: directAnnounce.subject };
  }

  const fallbackByName = allGroups.find(
    (g) => !g.isCommunity && normalizeLabel(g.subject).includes(target),
  );
  if (fallbackByName) {
    return { jid: fallbackByName.id, subject: fallbackByName.subject };
  }

  const summary = allGroups
    .filter((g) => g.isCommunity || g.isCommunityAnnounce || g.linkedParent || /aviso|trasvest|puro|d&d/i.test(g.subject || ""))
    .map((g) => `${g.id} "${g.subject}" comm=${Boolean(g.isCommunity)} ann=${Boolean(g.isCommunityAnnounce)} parent=${g.linkedParent || ""}`);
  console.log("[CalendarioMensual] Grupos candidatos:", summary.join(" | ") || "(ninguno)");

  return null;
}

export async function captureCalendarPng(
  calendarUrl = DEFAULT_CALENDAR_URL,
): Promise<{ buffer: Buffer; filename: string }> {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  try {
    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1280, height: 920 },
      locale: "es-MX",
    });
    // Forzar la ruta de descarga PNG integrada en el botón "Copiar Calendario"
    await context.addInitScript(() => {
      try {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            write: async () => {
              throw new Error("Force PNG download fallback");
            },
          },
          configurable: true,
        });
      } catch {}
    });

    const page = await context.newPage();
    await page.goto(calendarUrl, { waitUntil: "networkidle", timeout: 45_000 });
    await page.waitForSelector(".btn-calendar-copy", { state: "visible", timeout: 30_000 });
    // Esperar a que Firebase RTDB termine de renderizar los eventos del mes
    await page.waitForTimeout(3_000);

    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 35_000 }),
      page.click(".btn-calendar-copy"),
    ]);

    const stream = await download.createReadStream();
    if (!stream) {
      throw new Error("Playwright no devolvió stream de descarga del calendario.");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length === 0) {
      throw new Error("La imagen descargada del calendario está vacía.");
    }
    return {
      buffer,
      filename: download.suggestedFilename() || "calendario.png",
    };
  } finally {
    await browser.close();
  }
}

export async function sendMonthlyCalendarNow(params: {
  sock: WASocket;
  communityName?: string;
  overrideGroupJid?: string;
  calendarUrl?: string;
}): Promise<{ targetJid: string; targetSubject: string; filename: string }> {
  const communityName = params.communityName || DEFAULT_COMMUNITY_NAME;
  let targetJid = params.overrideGroupJid?.trim() || "";
  let targetSubject = targetJid || communityName;

  if (!targetJid) {
    const found = await findCommunityAnnouncementJid(params.sock, communityName);
    if (!found) {
      throw new Error(
        `No encontré el grupo de avisos de la comunidad "${communityName}".`,
      );
    }
    targetJid = found.jid;
    targetSubject = found.subject;
  }

  const { buffer, filename } = await captureCalendarPng(
    params.calendarUrl || DEFAULT_CALENDAR_URL,
  );
  const monthLabel = filename
    .replace(/^calendario-/i, "")
    .replace(/\.png$/i, "")
    .replace(/-/g, " ");

  await params.sock.sendMessage(targetJid, {
    image: buffer,
    caption: `📅 *Calendario del mes (${monthLabel})*\n${params.calendarUrl || DEFAULT_CALENDAR_URL}`,
  });

  return { targetJid, targetSubject, filename };
}

export function startMonthlyCalendarScheduler(
  options: MonthlyCalendarSchedulerOptions,
): () => void {
  const timezone = options.timezone || "America/Mexico_City";
  const sendTime = options.sendTime || "10:00";
  const communityName = options.communityName || DEFAULT_COMMUNITY_NAME;
  const calendarUrl = options.calendarUrl || DEFAULT_CALENDAR_URL;
  const qdrantUrl = options.qdrantUrl ?? (process.env.QDRANT_URL?.trim() || "http://qdrant:6333");
  let running = false;

  const tick = async () => {
    if (running) return;
    const sock = options.getSocket();
    if (!sock) return;

    const { dateIso, timeHm } = getLocalDateAndTime(new Date(), timezone);
    const dayOfMonth = Number(dateIso.slice(8, 10));
    // El día 1 espera a la hora configurada; si el mes ya inició y el cursor no está en este mes, envía de inmediato
    if (dayOfMonth === 1 && timeHm < sendTime) return;

    const monthKey = dateIso.slice(0, 7); // YYYY-MM
    const diskState = readDispatchState(options.storePath);
    if (diskState.lastSentMonth === monthKey) return;
    const dbState = await readQdrantCursor(qdrantUrl);
    if (dbState?.lastSentMonth === monthKey) {
      writeDispatchState(options.storePath, dbState);
      return;
    }

    running = true;
    try {
      const res = await sendMonthlyCalendarNow({
        sock,
        communityName,
        overrideGroupJid: options.overrideGroupJid,
        calendarUrl,
      });
      const nextState: MonthlyCalendarDispatchState = {
        lastSentMonth: monthKey,
        sentAtIso: new Date().toISOString(),
        targetJid: res.targetJid,
        filename: res.filename,
      };
      writeDispatchState(options.storePath, nextState);
      await writeQdrantCursor(qdrantUrl, nextState);
      console.log(
        `[CalendarioMensual] Enviado ${res.filename} a "${res.targetSubject}" (${res.targetJid}) [cursor=${monthKey}]`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[CalendarioMensual] Error enviando calendario mensual:", msg);
      if (options.gmNotifyJid) {
        await sock
          .sendMessage(options.gmNotifyJid, {
            text: `⚠️ No pude enviar el calendario mensual a "${communityName}": ${msg}`,
          })
          .catch(() => {});
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, 60_000);
  void tick();

  return () => clearInterval(timer);
}
