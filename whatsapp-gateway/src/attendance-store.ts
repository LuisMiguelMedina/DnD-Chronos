/**
 * Almacén de idempotencia y bitácora de envíos de encuestas de asistencia.
 * Registra cada envío por `eventId + fecha` (YYYY-MM-DD) para evitar duplicados.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type DispatchOutcome = "SENT" | "SKIPPED" | "NO_SESSION" | "ERROR";
export type FollowupOutcome =
  | "REMINDER_SENT"
  | "ALL_CONFIRMED"
  | "ALL_RESPONDED"
  | "DM_NO_SESSION"
  | "ERROR";

export interface DispatchLogEntry {
  key: string; // `${eventId}:${dateIso}`
  campaignId: string;
  eventId: string;
  eventTitle: string;
  dateIso: string;
  groupJid: string;
  outcome: DispatchOutcome;
  reason: string;
  question?: string;
  messageId?: string;
  messageType?: "poll" | "event";
  pollEncKeyBase64?: string;
  pollCreatorJid?: string;
  pollOptions?: string[];
  voters?: Record<string, string[]>;
  sentAtMs?: number;
  followupAfterHours?: number;
  followupAtMs?: number;
  followupTime?: string;
  timezone?: string;
  followupDone?: boolean;
  followupOutcome?: FollowupOutcome;
  followupAtIso?: string;
  followupMentionedJids?: string[];
  minConfirmedPlayers?: number;
  hoursBeforeCancel?: number;
  cancelAtMs?: number;
  cancelCheckDone?: boolean;
  cancelOutcome?: "CANCELLED" | "CONFIRMED";
  cancelAtIso?: string;
  timestamp: string;
}

interface StoreFileSchema {
  minDateIso?: string;
  dispatches: Record<string, DispatchLogEntry>;
}

const CURSOR_COLLECTION = "bot_cursors";
const ATTENDANCE_CURSOR_POINT_ID = "00000000-0000-4000-a000-000000000002";

export function normalizeJidForVote(jid: string): string {
  return jid.trim().replace(/:\d+@/, "@").toLowerCase();
}

export class AttendanceDispatchStore {
  private readonly filePath: string;
  private data: StoreFileSchema;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.data = this.loadFromDisk();
  }

  public static buildKey(eventId: string, dateIso: string): string {
    return `${eventId}:${dateIso}`;
  }

  public getMinDateIso(): string | undefined {
    return this.data.minDateIso;
  }

  public setMinDateIso(dateIso: string): void {
    if (!this.data.minDateIso || dateIso > this.data.minDateIso) {
      this.data.minDateIso = dateIso;
      this.saveToDisk();
    }
  }

  public ensureMinDateIso(defaultDateIso: string): string {
    if (!this.data.minDateIso) {
      this.data.minDateIso = defaultDateIso;
      this.saveToDisk();
    }
    return this.data.minDateIso;
  }

  /**
   * Indica si la ocurrencia `eventId + dateIso` ya fue enviada exitosamente.
   */
  public hasSent(eventId: string, dateIso: string): boolean {
    const key = AttendanceDispatchStore.buildKey(eventId, dateIso);
    return this.data.dispatches[key]?.outcome === "SENT";
  }

  /**
   * Obtiene el registro existente para `eventId + dateIso`, si existe.
   */
  public getEntry(eventId: string, dateIso: string): DispatchLogEntry | undefined {
    const key = AttendanceDispatchStore.buildKey(eventId, dateIso);
    return this.data.dispatches[key];
  }

  /**
   * Busca un registro por `messageId` de la encuesta enviada.
   */
  public findByMessageId(messageId: string): DispatchLogEntry | undefined {
    if (!messageId) return undefined;
    return Object.values(this.data.dispatches).find((d) => d.messageId === messageId);
  }

  /**
   * Registra o actualiza el voto de un participante en una encuesta por `messageId`.
   */
  public recordPollVote(
    messageId: string,
    voterJid: string,
    selectedOptions: string[],
  ): boolean {
    const entry = this.findByMessageId(messageId);
    if (!entry) return false;
    const normVoter = normalizeJidForVote(voterJid);
    if (!normVoter) return false;
    entry.voters = entry.voters ?? {};
    entry.voters[normVoter] = [...selectedOptions];
    this.saveToDisk();
    return true;
  }

  /**
   * Marca el resultado del seguimiento (+6h) para una encuesta enviada.
   */
  public markFollowup(
    eventId: string,
    dateIso: string,
    update: {
      followupDone: boolean;
      followupOutcome: FollowupOutcome;
      followupAtIso: string;
      followupMentionedJids?: string[];
    },
  ): DispatchLogEntry | undefined {
    const key = AttendanceDispatchStore.buildKey(eventId, dateIso);
    const entry = this.data.dispatches[key];
    if (!entry) return undefined;
    entry.followupDone = update.followupDone;
    entry.followupOutcome = update.followupOutcome;
    entry.followupAtIso = update.followupAtIso;
    if (update.followupMentionedJids) {
      entry.followupMentionedJids = update.followupMentionedJids;
    }
    this.saveToDisk();
    return entry;
  }

  /**
   * Marca el resultado de la verificación de cancelación (ej. 1h antes de la sesión).
   */
  public markCancelCheck(
    eventId: string,
    dateIso: string,
    update: {
      cancelCheckDone: boolean;
      cancelOutcome: "CANCELLED" | "CONFIRMED";
      cancelAtIso: string;
    },
  ): DispatchLogEntry | undefined {
    const key = AttendanceDispatchStore.buildKey(eventId, dateIso);
    const entry = this.data.dispatches[key];
    if (!entry) return undefined;
    entry.cancelCheckDone = update.cancelCheckDone;
    entry.cancelOutcome = update.cancelOutcome;
    entry.cancelAtIso = update.cancelAtIso;
    this.saveToDisk();
    return entry;
  }
  public async syncFromQdrant(qdrantUrl: string, defaultMinDateIso: string): Promise<void> {
    const base = qdrantUrl.trim().replace(/\/+$/, "");
    if (!base) {
      this.ensureMinDateIso(defaultMinDateIso);
      return;
    }
    let changed = false;
    try {
      const resp = await fetch(
        `${base}/collections/${CURSOR_COLLECTION}/points/${ATTENDANCE_CURSOR_POINT_ID}`,
        { method: "GET", signal: AbortSignal.timeout(5_000) },
      );
      if (resp.ok) {
        const json = (await resp.json()) as { result?: { payload?: Partial<StoreFileSchema> } };
        const remote = json.result?.payload;
        if (remote?.minDateIso && (!this.data.minDateIso || remote.minDateIso > this.data.minDateIso)) {
          this.data.minDateIso = remote.minDateIso;
          changed = true;
        }
        if (remote?.dispatches && typeof remote.dispatches === "object") {
          for (const [k, remoteEntry] of Object.entries(remote.dispatches)) {
            const localEntry = this.data.dispatches[k];
            if (!localEntry) {
              this.data.dispatches[k] = remoteEntry;
              changed = true;
            } else if (remoteEntry.outcome === "SENT" && localEntry.outcome !== "SENT") {
              this.data.dispatches[k] = remoteEntry;
              changed = true;
            } else if (remoteEntry.followupDone && !localEntry.followupDone) {
              localEntry.followupDone = true;
              localEntry.followupOutcome = remoteEntry.followupOutcome;
              localEntry.followupAtIso = remoteEntry.followupAtIso;
              localEntry.followupMentionedJids = remoteEntry.followupMentionedJids;
              changed = true;
            }
          }
        }
      }
    } catch (err) {
      console.warn("[Asistencia] No se pudo leer cursor de Qdrant:", err);
    }

    if (!this.data.minDateIso) {
      this.data.minDateIso = defaultMinDateIso;
      changed = true;
    }
    if (changed) {
      this.saveToDisk();
    }
    await this.persistToQdrant(base);
  }

  /**
   * Persiste el estado del cursor en Qdrant (`bot_cursors`).
   */
  public async persistToQdrant(qdrantUrl: string): Promise<void> {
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
          points: [{ id: ATTENDANCE_CURSOR_POINT_ID, vector: [1], payload: this.data }],
        }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      console.warn("[Asistencia] No se pudo guardar cursor en Qdrant:", err);
    }
  }

  /**
   * Registra el resultado de una evaluación o envío.
   * Si la ocurrencia ya estaba marcada como `SENT`, nunca la sobrescribe (idempotencia estricta).
   */
  public recordOutcome(
    entry: Omit<DispatchLogEntry, "key" | "timestamp"> & { timestamp?: string },
  ): DispatchLogEntry {
    const key = AttendanceDispatchStore.buildKey(entry.eventId, entry.dateIso);
    const existing = this.data.dispatches[key];
    if (existing?.outcome === "SENT") {
      return existing;
    }

    const record: DispatchLogEntry = {
      ...entry,
      key,
      timestamp: entry.timestamp ?? new Date().toISOString(),
    };
    this.data.dispatches[key] = record;
    this.saveToDisk();
    return record;
  }

  /**
   * Devuelve todos los registros almacenados.
   */
  public listAll(): DispatchLogEntry[] {
    return Object.values(this.data.dispatches);
  }

  private loadFromDisk(): StoreFileSchema {
    try {
      if (!existsSync(this.filePath)) {
        return { dispatches: {} };
      }
      const raw = readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<StoreFileSchema>;
      if (parsed && typeof parsed.dispatches === "object" && parsed.dispatches !== null) {
        return { dispatches: parsed.dispatches };
      }
      return { dispatches: {} };
    } catch {
      return { dispatches: {} };
    }
  }

  private saveToDisk(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), "utf-8");
  }
}
