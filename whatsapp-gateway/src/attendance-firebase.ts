/**
 * Cliente en solo lectura para consultar `calendar/events` desde Firebase Realtime Database via REST.
 */

import type { CalendarEventRecord, RecurrenceType } from "./attendance-recurrence.js";

const VALID_RECURRENCES = new Set<RecurrenceType>([
  "NONE",
  "WEEKLY",
  "BIWEEKLY",
  "MONTHLY",
]);

export interface FirebaseFetchOptions {
  rtdbBaseUrl: string;
  authToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Lee todos los eventos de `calendar/events` en Firebase RTDB.
 */
export async function fetchCalendarEventsFromFirebase(
  options: FirebaseFetchOptions,
): Promise<CalendarEventRecord[]> {
  const baseUrl = options.rtdbBaseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("Falta configurar FIREBASE_RTDB_URL para consultar el calendario.");
  }

  const url = new URL(`${baseUrl}/calendar/events.json`);
  if (options.authToken?.trim()) {
    url.searchParams.set("auth", options.authToken.trim());
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let response: Response;
  try {
    response = await fetchFn(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`El calendario de Firebase no responde (${detail}).`);
  }

  if (!response.ok) {
    throw new Error(
      `Error HTTP ${response.status} (${response.statusText}) al leer calendar/events en Firebase.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Respuesta JSON inválida desde Firebase RTDB: ${detail}`);
  }

  if (!payload || typeof payload !== "object") {
    return [];
  }

  const events: CalendarEventRecord[] = [];
  for (const [key, rawValue] of Object.entries(payload as Record<string, unknown>)) {
    if (!rawValue || typeof rawValue !== "object") continue;
    const item = rawValue as Record<string, unknown>;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : key;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const date = typeof item.date === "string" ? item.date.trim() : "";
    const time = typeof item.time === "string" ? item.time.trim() : "";
    const rawRecurrence = typeof item.recurrence === "string" ? item.recurrence.trim() : "NONE";
    const recurrence: RecurrenceType = VALID_RECURRENCES.has(rawRecurrence as RecurrenceType)
      ? (rawRecurrence as RecurrenceType)
      : "NONE";

    if (!title || !date || !time) continue;

    const skippedOccurrenceDates = Array.isArray(item.skippedOccurrenceDates)
      ? item.skippedOccurrenceDates.filter(
          (d): d is string => typeof d === "string" && d.trim().length > 0,
        )
      : undefined;

    const categoryTag = typeof item.categoryTag === "string" ? item.categoryTag.trim() : undefined;
    const authorTag = typeof item.authorTag === "string" ? item.authorTag.trim() : undefined;
    const description = typeof item.description === "string" ? item.description.trim() : undefined;
    const whatsappGroupJid =
      typeof item.whatsappGroupJid === "string" && item.whatsappGroupJid.trim()
        ? item.whatsappGroupJid.trim()
        : undefined;
    const whatsappMessageType =
      item.whatsappMessageType === "poll" || item.whatsappMessageType === "event"
        ? item.whatsappMessageType
        : undefined;

    events.push({
      id,
      title,
      date,
      time,
      recurrence,
      ...(skippedOccurrenceDates ? { skippedOccurrenceDates } : {}),
      ...(categoryTag ? { categoryTag } : {}),
      ...(authorTag ? { authorTag } : {}),
      ...(description ? { description } : {}),
      ...(whatsappGroupJid ? { whatsappGroupJid } : {}),
      ...(whatsappMessageType ? { whatsappMessageType } : {}),
    });
  }

  return events;
}
