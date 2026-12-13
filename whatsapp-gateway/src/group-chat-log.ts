/**
 * Bitácora en memoria de mensajes de grupo (para asistencia / anuncios del DM).
 * Reinicio del gateway vacía el buffer; basta para mensajes del mismo día de sesión.
 */

export interface GroupChatLogEntry {
  groupJid: string;
  messageId: string;
  participantJid: string;
  text: string;
  timestampMs: number;
}

const MAX_PER_GROUP = 400;
const logs = new Map<string, GroupChatLogEntry[]>();

export function recordGroupMessage(entry: GroupChatLogEntry): void {
  const list = logs.get(entry.groupJid) ?? [];
  list.push(entry);
  if (list.length > MAX_PER_GROUP) {
    list.splice(0, list.length - MAX_PER_GROUP);
  }
  logs.set(entry.groupJid, list);
}

export function getGroupMessagesSince(groupJid: string, sinceMs: number): GroupChatLogEntry[] {
  const list = logs.get(groupJid) ?? [];
  return list.filter((m) => m.timestampMs >= sinceMs);
}

/** Solo tests / herramientas CLI */
export function clearGroupChatLog(groupJid?: string): void {
  if (groupJid) logs.delete(groupJid);
  else logs.clear();
}