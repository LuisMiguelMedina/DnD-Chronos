/**
 * Motor puro de cálculo de ocurrencias y formato de preguntas para encuestas de asistencia.
 * Todas las fechas se evalúan en zona horaria America/Mexico_City.
 */

export type RecurrenceType = "NONE" | "WEEKLY" | "BIWEEKLY" | "MONTHLY";
export type WhatsAppMessageType = "event" | "poll";

export interface CalendarEventRecord {
  id: string;
  title: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm o texto libre
  recurrence: RecurrenceType;
  skippedOccurrenceDates?: string[];
  categoryTag?: string;
  authorTag?: string;
  description?: string;
  whatsappGroupJid?: string;
  whatsappMessageType?: WhatsAppMessageType;
}

export interface CampaignPollConfig {
  id: string;
  titlePattern?: string;
  eventIds?: string[];
  categoryTags?: string[];
  groupJid: string;
  sendTime: string; // HH:mm en America/Mexico_City (ej. "12:00") — legacy
  hoursBeforeStart?: number; // ej. 8 -> enviar 8 horas antes del inicio del evento (dinámico)
  hoursBeforeFollowup?: number; // ej. 5 -> recordatorio con @ 5 horas antes del inicio
  hoursBeforeCancel?: number; // ej. 2 -> aviso final (sí/no hay sesión) 2 horas antes del inicio
  minConfirmedPlayers?: number; // mínimo de confirmados ("Asistiré") o se cancela la sesión
  followupAfterHours?: number;
  followupTime?: string; // HH:mm en America/Mexico_City (ej. "19:00") — legacy
  timezone: string; // "America/Mexico_City"
  messageType?: WhatsAppMessageType;
  questionTemplate: string; // "Hoy hay sesión a las {hora}. ¿Vas?"
  options: string[];
  selectableCount: number;
  eventNameTemplate?: string;
  eventDescriptionTemplate?: string;
  durationMinutes?: number;
  extraGuestsAllowed?: boolean;
  enabled: boolean;
  /** Si el DM anuncia «no hay sesión», saltar el recordatorio y cancelar con reply + menciones. */
  dmSessionPreemptFollowup?: boolean;
}

export type OccurrenceStatus = "SESSION_TODAY" | "SKIPPED" | "NO_SESSION";

export interface OccurrenceResult {
  hasSession: boolean;
  status: OccurrenceStatus;
  reason: string;
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

/**
 * Extrae las partes numéricas de una cadena YYYY-MM-DD válida.
 */
export function parseIsoDateParts(
  isoDate: string,
): { year: number; month: number; day: number; utcMs: number } | null {
  const match = ISO_DATE_REGEX.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, utcMs: dt.getTime() };
}

/**
 * Calcula la diferencia exacta en días calendario entre dos fechas YYYY-MM-DD.
 */
export function diffCalendarDays(startIso: string, endIso: string): number {
  const start = parseIsoDateParts(startIso);
  const end = parseIsoDateParts(endIso);
  if (!start || !end) {
    throw new Error(`Fechas inválidas para cálculo de días: "${startIso}" -> "${endIso}"`);
  }
  return Math.round((end.utcMs - start.utcMs) / MS_PER_DAY);
}

/**
 * Obtiene la fecha YYYY-MM-DD y hora HH:mm en la zona horaria indicada (por defecto America/Mexico_City).
 */
export function getLocalDateAndTime(
  now: Date = new Date(),
  timezone = "America/Mexico_City",
): { dateIso: string; timeHm: string } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  const hour = map.hour === "24" ? "00" : map.hour;
  return {
    dateIso: `${map.year}-${map.month}-${map.day}`,
    timeHm: `${hour}:${map.minute}`,
  };
}

/**
 * Función pura que determina si un evento del calendario tiene sesión en la fecha targetDateIso.
 */
export function evaluateEventOnDate(
  event: CalendarEventRecord,
  targetDateIso: string,
): OccurrenceResult {
  const start = parseIsoDateParts(event.date);
  const target = parseIsoDateParts(targetDateIso);

  if (!start || !target) {
    return {
      hasSession: false,
      status: "NO_SESSION",
      reason: "sin sesión (fecha inválida)",
    };
  }

  const diffDays = Math.round((target.utcMs - start.utcMs) / MS_PER_DAY);
  if (diffDays < 0) {
    return {
      hasSession: false,
      status: "NO_SESSION",
      reason: "sin sesión (evento futuro)",
    };
  }

  let matchesRecurrence = false;
  switch (event.recurrence) {
    case "NONE":
      matchesRecurrence = diffDays === 0;
      break;
    case "WEEKLY":
      matchesRecurrence = diffDays % 7 === 0;
      break;
    case "BIWEEKLY":
      matchesRecurrence = diffDays % 14 === 0;
      break;
    case "MONTHLY":
      matchesRecurrence = target.day === start.day;
      break;
    default:
      matchesRecurrence = false;
      break;
  }

  if (!matchesRecurrence) {
    return {
      hasSession: false,
      status: "NO_SESSION",
      reason: "sin sesión",
    };
  }

  const skips = event.skippedOccurrenceDates ?? [];
  if (skips.includes(targetDateIso)) {
    return {
      hasSession: false,
      status: "SKIPPED",
      reason: "sin sesión (saltada)",
    };
  }

  return {
    hasSession: true,
    status: "SESSION_TODAY",
    reason: "enviado",
  };
}

/**
 * Convierte una hora en formato 24h ("20:30" o "19:30 - 22:30") a formato español 12h ("8:30 p.m.").
 */
export function formatEventTimeEs(rawTime: string): string {
  const cleaned = rawTime.trim();
  if (!cleaned) return "hora por confirmar";

  if (/[ap]\.?\s*m\.?/i.test(cleaned)) {
    return cleaned
      .replace(/\s*pm\b/i, " p.m.")
      .replace(/\s*am\b/i, " a.m.");
  }

  const firstTimePart = cleaned.split(/\s*[-–—]\s*/)[0].trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(firstTimePart);
  if (!match) {
    return cleaned;
  }

  const hours24 = Number(match[1]);
  const minutes = match[2];
  if (hours24 < 0 || hours24 > 23) {
    return cleaned;
  }

  const period = hours24 >= 12 ? "p.m." : "a.m.";
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${minutes} ${period}`;
}

/**
 * Construye el texto de la pregunta reemplazando {hora} con la hora del evento formateada.
 */
export function buildPollQuestion(template: string, rawTime: string, title?: string): string {
  const formattedTime = formatEventTimeEs(rawTime);
  return template.replace(/\{hora\}/g, formattedTime).replace(/\{titulo\}/g, (title ?? "").trim()).replace(/\.{2,}/g, ".");
}

/**
 * Verifica si el título de un evento coincide con el patrón configurado para la campaña.
 */
export function matchesCampaignTitle(eventTitle: string, titlePattern: string): boolean {
  const trimmedPattern = titlePattern.trim();
  if (!trimmedPattern) return false;
  try {
    const regex = new RegExp(trimmedPattern, "i");
    return regex.test(eventTitle.trim());
  } catch {
    return eventTitle.toLowerCase().includes(trimmedPattern.toLowerCase());
  }
}

/**
 * Verifica si un evento del calendario está ligado a la configuración de campaña
 * por IDs específicos (`eventIds`), `categoryTags`, o `titlePattern`.
 */
export function matchesCampaignEvent(
  event: CalendarEventRecord,
  campaign: CampaignPollConfig,
): boolean {
  if (campaign.eventIds && campaign.eventIds.length > 0) {
    if (campaign.eventIds.includes(event.id)) {
      return true;
    }
    if (!campaign.titlePattern?.trim() && (!campaign.categoryTags || campaign.categoryTags.length === 0)) {
      return false;
    }
  }
  if (campaign.categoryTags && campaign.categoryTags.length > 0) {
    const evtCat = (event.categoryTag || "").trim().toLowerCase();
    if (evtCat && campaign.categoryTags.some((t) => t.trim().toLowerCase() === evtCat)) {
      return true;
    }
  }
  if (campaign.titlePattern?.trim()) {
    return matchesCampaignTitle(event.title, campaign.titlePattern);
  }
  return false;
}

/**
 * Convierte fecha YYYY-MM-DD + hora ("20:30" o "8:30 p.m.") + zona horaria a timestamps Unix en segundos.
 */
export function computeEventUnixTimestamps(
  dateIso: string,
  rawTime: string,
  timezone = "America/Mexico_City",
  durationMinutes = 180,
): { startTimeSec: number; endTimeSec: number } {
  const parts = parseIsoDateParts(dateIso);
  if (!parts) {
    const nowSec = Math.floor(Date.now() / 1000);
    return { startTimeSec: nowSec + 3600, endTimeSec: nowSec + 3600 + durationMinutes * 60 };
  }

  let hours24 = 20;
  let minutes = 0;
  const cleaned = rawTime.trim().split(/\s*[-–—]\s*/)[0].trim();
  const m12 = /^(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?$/i.exec(cleaned);
  const m24 = /^(\d{1,2}):(\d{2})$/.exec(cleaned);
  if (m12) {
    let h = Number(m12[1]);
    minutes = Number(m12[2]);
    const isPm = m12[3].toLowerCase() === "p";
    if (isPm && h < 12) h += 12;
    if (!isPm && h === 12) h = 0;
    hours24 = h;
  } else if (m24) {
    hours24 = Math.min(23, Math.max(0, Number(m24[1])));
    minutes = Math.min(59, Math.max(0, Number(m24[2])));
  }

  // Calcular offset real de la zona horaria respecto a UTC para esa fecha
  const utcGuess = Date.UTC(parts.year, parts.month - 1, parts.day, hours24, minutes, 0);
  const tzDate = new Date(new Date(utcGuess).toLocaleString("en-US", { timeZone: timezone }));
  const utcDate = new Date(new Date(utcGuess).toLocaleString("en-US", { timeZone: "UTC" }));
  const offsetMs = utcDate.getTime() - tzDate.getTime();
  const startTimeSec = Math.floor((utcGuess + offsetMs) / 1000);
  const endTimeSec = startTimeSec + Math.max(15, durationMinutes) * 60;
  return { startTimeSec, endTimeSec };
}

/**
 * Construye título y descripción para el widget de Evento de WhatsApp.
 */
export function buildWhatsAppEventContent(
  campaign: CampaignPollConfig,
  event: CalendarEventRecord,
): { name: string; description: string } {
  const formattedTime = formatEventTimeEs(event.time);
  const nameTpl = campaign.eventNameTemplate?.trim() || "{titulo}";
  const descTpl =
    campaign.eventDescriptionTemplate?.trim() ||
    "Sesión programada a las {hora}. Confirma tu asistencia en el evento.";

  const replaceTokens = (tpl: string) =>
    tpl
      .replace(/\{titulo\}/g, event.title)
      .replace(/\{hora\}/g, formattedTime)
      .replace(/\{fecha\}/g, event.date);

  const name = replaceTokens(nameTpl);
  const baseDesc = replaceTokens(descTpl);
  const description = event.description?.trim()
    ? `${baseDesc}\n\n${event.description.trim()}`
    : baseDesc;
  return { name, description };
}
