import { normalizeJidForVote } from "./attendance-store.js";
import type { GroupChatLogEntry } from "./group-chat-log.js";

export interface AdminParticipantRef {
  id: string;
  lid?: string;
  phoneNumber?: string;
  jid?: string;
  admin?: string | null;
}

export type DmSessionVerdict = "NO_SESSION" | "YES_SESSION" | "UNKNOWN";

export interface DmSessionAnnouncementHit {
  entry: GroupChatLogEntry;
  verdict: "NO_SESSION";
}

const ACCENT_STRIP = /[\u0300-\u036f]/g;

function normalizeText(text: string): string {
  return text
    .normalize("NFD")
    .replace(ACCENT_STRIP, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Clasifica si un mensaje del DM anuncia sesión sí/no (español, heurística).
 */
export function classifySessionAnnouncementText(text: string): DmSessionVerdict {
  const t = normalizeText(text);
  if (!t) return "UNKNOWN";

  const yes =
    /\b(si|confirmad[oa]s?).{0,24}(habra|hay)\s+sesion\b/.test(t) ||
    /\b(habra|hay)\s+sesion\b/.test(t) ||
    /\bsesion\s+confirmad[oa]\b/.test(t) ||
    /\bnos\s+vemos.{0,20}sesion\b/.test(t);

  if (yes && !/\bno\s+(habra|hay)\s+sesion\b/.test(t)) {
    return "YES_SESSION";
  }

  const no =
    /\bno\s+(habra|hay)\s+sesion\b/.test(t) ||
    /\bno\s+jugamos\b/.test(t) ||
    /\bno\s+hay\s+rol\b/.test(t) ||
    /\b(se\s+cancela|cancelamos|cancelada?)\b.{0,30}\bsesion\b/.test(t) ||
    /\bsesion\s+cancelad[oa]\b/.test(t) ||
    /\bhoy\s+no\s+(hay|habra)\b/.test(t) ||
    /\bsin\s+sesion\b/.test(t) ||
    /\boff\s+hoy\b/.test(t);

  if (no) return "NO_SESSION";
  return "UNKNOWN";
}

export function buildAdminParticipantKeySet(
  participants: AdminParticipantRef[],
  botJids: string[] = [],
): Set<string> {
  const bots = new Set(botJids.map(normalizeJidForVote).filter(Boolean));
  const keys = new Set<string>();
  for (const p of participants) {
    if (!p.admin) continue;
    const ids = [p.id, p.lid, p.phoneNumber, p.jid]
      .filter((v): v is string => Boolean(v))
      .map(normalizeJidForVote);
    if (ids.some((id) => bots.has(id))) continue;
    for (const id of ids) keys.add(id);
  }
  return keys;
}

/**
 * Busca el anuncio más reciente del admin que indique que NO habrá sesión.
 */
export function findDmNoSessionAnnouncement(params: {
  messages: GroupChatLogEntry[];
  adminKeys: Set<string>;
}): DmSessionAnnouncementHit | null {
  const sorted = [...params.messages].sort((a, b) => b.timestampMs - a.timestampMs);
  for (const entry of sorted) {
    const senderKeys = [entry.participantJid].map(normalizeJidForVote);
    if (!senderKeys.some((k) => params.adminKeys.has(k))) continue;
    if (classifySessionAnnouncementText(entry.text) === "NO_SESSION") {
      return { entry, verdict: "NO_SESSION" };
    }
  }
  return null;
}

export function buildSessionCancelledText(eventTitle: string): string {
  return `❌ Se cancela la sesión de ${eventTitle} de hoy por falta de jugadores`;
}