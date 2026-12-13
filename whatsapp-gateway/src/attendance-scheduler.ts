/**
 * Orquestador y scheduler diario de encuestas de asistencia en WhatsApp.
 */

import { randomBytes } from "node:crypto";
import {
  aesEncryptGCM,
  generateWAMessageFromContent,
  hmacSign,
  jidNormalizedUser,
  proto as waProto,
  type WASocket,
} from "@whiskeysockets/baileys";
import {
  buildPollQuestion,
  buildWhatsAppEventContent,
  computeEventUnixTimestamps,
  evaluateEventOnDate,
  getLocalDateAndTime,
  matchesCampaignEvent,
  type CalendarEventRecord,
  type CampaignPollConfig,
} from "./attendance-recurrence.js";
import {
  AttendanceDispatchStore,
  normalizeJidForVote,
  type DispatchLogEntry,
} from "./attendance-store.js";
import { fetchCalendarEventsFromFirebase } from "./attendance-firebase.js";
import {
  buildAdminParticipantKeySet,
  buildSessionCancelledText,
  findDmNoSessionAnnouncement,
} from "./dm-session-announcement.js";
import { getGroupMessagesSince } from "./group-chat-log.js";

export interface PollPayload {
  name: string;
  values: string[];
  selectableCount: number;
}

export interface EventWidgetPayload {
  name: string;
  description?: string;
  startTimeSec: number;
  endTimeSec?: number;
  extraGuestsAllowed?: boolean;
}

export interface GroupParticipantInfo {
  id: string;
  lid?: string;
  phoneNumber?: string;
  jid?: string;
  admin?: string | null;
}

export interface WhatsAppPollAdapter {
  sendPoll(
    groupJid: string,
    poll: PollPayload,
  ): Promise<{ messageId?: string; pollEncKeyBase64?: string; pollCreatorJid?: string }>;
  sendEvent?(
    groupJid: string,
    event: EventWidgetPayload,
  ): Promise<{ messageId?: string; pollEncKeyBase64?: string; pollCreatorJid?: string }>;
  sendMentionMessage?(groupJid: string, text: string, mentions: string[]): Promise<void>;
  sendQuotedMentionMessage?(
    groupJid: string,
    quote: { messageId: string; participantJid: string; text: string },
    text: string,
    mentions: string[],
  ): Promise<void>;
  getGroupParticipants?(groupJid: string): Promise<GroupParticipantInfo[]>;
  getGroupMessagesSince?(groupJid: string, sinceMs: number): import("./group-chat-log.js").GroupChatLogEntry[];
  getBotJids?(): string[];
  notifyGmError(gmJid: string, message: string): Promise<void>;
}

/**
 * Configuraciones de campañas por defecto (en fase de pruebas apunta al grupo «Test»;
 * grupo productivo «BTTF: Dimension 2» = 120363241595769682@g.us).
 */
export const DEFAULT_CAMPAIGN_CONFIGS: CampaignPollConfig[] = [
  {
    id: "bttf2",
    titlePattern: "BTTF2",
    groupJid: "120363431644729615@g.us",
    sendTime: "12:00",
    followupTime: "19:00",
    timezone: "America/Mexico_City",
    messageType: "poll",
    questionTemplate: "Hoy hay sesión de {titulo} a las {hora}. ¿Vas?",
    options: ["Si", "Que no we"],
    selectableCount: 1,
    enabled: true,
  },
];

/**
 * Crea un adaptador de WhatsApp sobre un socket Baileys activo.
 */
export function createBaileysPollAdapter(
  getSocket: () => WASocket | null,
): WhatsAppPollAdapter {
  return {
    async sendPoll(
      groupJid: string,
      poll: PollPayload,
    ): Promise<{ messageId?: string; pollEncKeyBase64?: string; pollCreatorJid?: string }> {
      const sock = getSocket();
      if (!sock) {
        throw new Error("La sesión de WhatsApp está caída o desconectada.");
      }
      const result = await sock.sendMessage(groupJid, {
        poll: {
          name: poll.name,
          values: poll.values,
          selectableCount: poll.selectableCount,
        },
      });
      const secret = result?.message?.messageContextInfo?.messageSecret;
      const pollEncKeyBase64 = secret ? Buffer.from(secret).toString("base64") : undefined;
      const pollCreatorJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined;
      return {
        messageId: result?.key?.id ?? undefined,
        pollEncKeyBase64,
        pollCreatorJid,
      };
    },

    async sendEvent(
      groupJid: string,
      event: EventWidgetPayload,
    ): Promise<{ messageId?: string; pollEncKeyBase64?: string; pollCreatorJid?: string }> {
      const sock = getSocket();
      if (!sock) {
        throw new Error("La sesión de WhatsApp está caída o desconectada.");
      }
      const messageSecret = randomBytes(32);
      const msg = generateWAMessageFromContent(
        groupJid,
        {
          eventMessage: {
            isCanceled: false,
            name: event.name,
            description: event.description || "",
            startTime: event.startTimeSec,
            ...(event.endTimeSec ? { endTime: event.endTimeSec } : {}),
            extraGuestsAllowed: event.extraGuestsAllowed ?? false,
          },
          messageContextInfo: {
            messageSecret,
          },
        },
        { userJid: sock.user?.id || "" },
      );
      await sock.relayMessage(groupJid, msg.message!, { messageId: msg.key.id! });

      // Enviar RSVP NOT_GOING del propio bot usando su LID (en grupos WhatsApp identifica al creador por LID)
      const userObj = sock.user as { id?: string; lid?: string } | undefined;
      const creatorJid = userObj?.id ? jidNormalizedUser(userObj.id) : undefined;
      const creatorLid = userObj?.lid ? jidNormalizedUser(userObj.lid) : undefined;
      const rsvpActorJid = creatorLid || creatorJid;
      if (rsvpActorJid && msg.key.id) {
        try {
          const sign = Buffer.concat([
            Buffer.from(msg.key.id),
            Buffer.from(rsvpActorJid),
            Buffer.from(rsvpActorJid),
            Buffer.from("Event Response"),
            new Uint8Array([1]),
          ]);
          const key0 = hmacSign(messageSecret, new Uint8Array(32), "sha256");
          const encKey = hmacSign(sign, key0, "sha256");
          const aad = Buffer.from(`${msg.key.id}\u0000${rsvpActorJid}`);
          const encIv = randomBytes(12);
          const payloadBytes = waProto.Message.EventResponseMessage.encode({
            response: waProto.Message.EventResponseMessage.EventResponseType.NOT_GOING,
            timestampMs: Date.now(),
          }).finish();
          const encPayload = aesEncryptGCM(payloadBytes, encKey, encIv, aad);
          const rsvpMsg = generateWAMessageFromContent(
            groupJid,
            {
              encEventResponseMessage: {
                eventCreationMessageKey: {
                  remoteJid: groupJid,
                  fromMe: true,
                  id: msg.key.id,
                  participant: rsvpActorJid,
                },
                encPayload,
                encIv,
              },
            },
            { userJid: rsvpActorJid },
          );
          await sock.relayMessage(groupJid, rsvpMsg.message!, { messageId: rsvpMsg.key.id! });
        } catch (err) {
          console.warn("[Asistencia] No se pudo enviar auto-NOT_GOING del bot en evento:", err);
        }
      }

      return {
        messageId: msg.key.id ?? undefined,
        pollEncKeyBase64: messageSecret.toString("base64"),
        pollCreatorJid: creatorJid,
      };
    },

    async sendMentionMessage(groupJid: string, text: string, mentions: string[]): Promise<void> {
      const sock = getSocket();
      if (!sock) {
        throw new Error("La sesión de WhatsApp está caída o desconectada.");
      }
      await sock.sendMessage(groupJid, { text, mentions });
    },

    async sendQuotedMentionMessage(
      groupJid: string,
      quote: { messageId: string; participantJid: string; text: string },
      text: string,
      mentions: string[],
    ): Promise<void> {
      const sock = getSocket();
      if (!sock) {
        throw new Error("La sesión de WhatsApp está caída o desconectada.");
      }
      await sock.sendMessage(groupJid, {
        text,
        mentions,
        contextInfo: {
          stanzaId: quote.messageId,
          participant: quote.participantJid,
          quotedMessage: { conversation: quote.text.slice(0, 500) },
        },
      });
    },

    getGroupMessagesSince(groupJid: string, sinceMs: number) {
      return getGroupMessagesSince(groupJid, sinceMs);
    },

    async getGroupParticipants(groupJid: string): Promise<GroupParticipantInfo[]> {
      const sock = getSocket();
      if (!sock) {
        throw new Error("La sesión de WhatsApp está caída o desconectada.");
      }
      const meta = await sock.groupMetadata(groupJid);
      return (meta.participants || []).map((p) => {
        const raw = p as unknown as Record<string, unknown>;
        return {
          id: p.id,
          lid: typeof raw.lid === "string" ? raw.lid : undefined,
          phoneNumber: typeof raw.phoneNumber === "string" ? raw.phoneNumber : undefined,
          jid: typeof raw.jid === "string" ? raw.jid : undefined,
          admin: p.admin ?? null,
        };
      });
    },

    getBotJids(): string[] {
      const sock = getSocket();
      if (!sock?.user) return [];
      const user = sock.user as { id?: string; lid?: string };
      return [user.id, user.lid].filter((v): v is string => Boolean(v));
    },

    async notifyGmError(gmJid: string, message: string): Promise<void> {
      if (!gmJid.trim()) return;
      const sock = getSocket();
      if (!sock) return;
      try {
        await sock.sendMessage(gmJid.trim(), { text: message });
      } catch (err) {
        console.error("[Asistencia] No se pudo enviar aviso de error al GM:", err);
      }
    },
  };
}

export interface RunAttendanceJobParams {
  targetDateIso: string;
  campaigns: CampaignPollConfig[];
  store: AttendanceDispatchStore;
  adapter: WhatsAppPollAdapter;
  loadEvents: () => Promise<CalendarEventRecord[]>;
  gmNotifyJid?: string;
  logger?: {
    info: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export interface CampaignRunSummary {
  campaignId: string;
  eventId?: string;
  eventTitle?: string;
  dateIso: string;
  action: "SENT" | "ALREADY_SENT" | "SKIPPED" | "NO_SESSION" | "ERROR";
  reason: string;
  question?: string;
  messageId?: string;
}

/**
 * Ejecuta una pasada del job de asistencia para la fecha indicada (YYYY-MM-DD).
 */
export async function runAttendanceJob(
  params: RunAttendanceJobParams,
): Promise<CampaignRunSummary[]> {
  const log = params.logger ?? {
    info: (m: string) => console.log(m),
    error: (m: string) => console.error(m),
  };

  let events: CalendarEventRecord[];
  try {
    events = await params.loadEvents();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const alertText = `⚠️ [Encuesta de Asistencia] Falló la lectura del calendario (${params.targetDateIso}): ${reason}`;
    log.error(alertText);
    if (params.gmNotifyJid) {
      await params.adapter.notifyGmError(params.gmNotifyJid, alertText);
    }
    return params.campaigns
      .filter((c) => c.enabled)
      .map((c) => ({
        campaignId: c.id,
        dateIso: params.targetDateIso,
        action: "ERROR",
        reason,
      }));
  }

  const summaries: CampaignRunSummary[] = [];
  const effectiveCampaigns: CampaignPollConfig[] = [...params.campaigns];
  const coveredEventIds = new Set<string>();
  for (const c of effectiveCampaigns) {
    if (!c.enabled) continue;
    for (const evt of events) {
      if (matchesCampaignEvent(evt, c)) coveredEventIds.add(evt.id);
    }
  }
  // Eventos en Firebase que definen su propio whatsappGroupJid directamente
  for (const evt of events) {
    if (evt.whatsappGroupJid && !coveredEventIds.has(evt.id)) {
      effectiveCampaigns.push({
        id: `firebase:${evt.id}`,
        eventIds: [evt.id],
        groupJid: evt.whatsappGroupJid,
        sendTime: "11:00",
        timezone: "America/Mexico_City",
        messageType: evt.whatsappMessageType ?? "event",
        questionTemplate: "Hoy hay sesión a las {hora}. ¿Vas?",
        options: ["Si", "Que no we"],
        selectableCount: 1,
        enabled: true,
      });
    }
  }

  for (const campaign of effectiveCampaigns) {
    if (!campaign.enabled) continue;

    const matchingEvents = events.filter((evt) =>
      matchesCampaignEvent(evt, campaign),
    );

    if (matchingEvents.length === 0) {
      log.info(
        `[Asistencia][${campaign.id}] Sin eventos coincidentes para ${params.targetDateIso}.`,
      );
      summaries.push({
        campaignId: campaign.id,
        dateIso: params.targetDateIso,
        action: "NO_SESSION",
        reason: "sin sesión (sin evento coincidente)",
      });
      continue;
    }

    // Evaluar todos los eventos que coinciden con el patrón/IDs de la campaña
    const evaluations = matchingEvents.map((event) => ({
      event,
      evalResult: evaluateEventOnDate(event, params.targetDateIso),
    }));

    const activeMatches = evaluations.filter((e) => e.evalResult.status === "SESSION_TODAY");
    const skippedMatch = evaluations.find((e) => e.evalResult.status === "SKIPPED");

    if (activeMatches.length > 0) {
      for (const { event } of activeMatches) {
        if (params.store.hasSent(event.id, params.targetDateIso)) {
          const existing = params.store.getEntry(event.id, params.targetDateIso);
          log.info(
            `[Asistencia][${campaign.id}] Idempotencia: aviso ya enviado para ${event.id} en ${params.targetDateIso}.`,
          );
          summaries.push({
            campaignId: campaign.id,
            eventId: event.id,
            eventTitle: event.title,
            dateIso: params.targetDateIso,
            action: "ALREADY_SENT",
            reason: "enviado previamente (idempotente)",
            question: existing?.question,
            messageId: existing?.messageId,
          });
          continue;
        }

        const msgType = event.whatsappMessageType ?? campaign.messageType ?? "event";
        const question = buildPollQuestion(campaign.questionTemplate, event.time, event.title);
        const eventContent = buildWhatsAppEventContent(campaign, event);
        const labelForLog = msgType === "event" ? eventContent.name : question;

        try {
          let messageId: string | undefined;
          let pollEncKeyBase64: string | undefined;
          let pollCreatorJid: string | undefined;
          let followupAtMs: number | undefined;
          let cancelAtMs: number | undefined;
          const tz = campaign.timezone || "America/Mexico_City";

          if (msgType === "event" && params.adapter.sendEvent) {
            const { startTimeSec, endTimeSec } = computeEventUnixTimestamps(
              params.targetDateIso,
              event.time,
              tz,
              campaign.durationMinutes ?? 180,
            );
            const res = await params.adapter.sendEvent(campaign.groupJid, {
              name: eventContent.name,
              description: eventContent.description,
              startTimeSec,
              endTimeSec,
              extraGuestsAllowed: campaign.extraGuestsAllowed ?? false,
            });
            messageId = res.messageId;
            pollEncKeyBase64 = res.pollEncKeyBase64;
            pollCreatorJid = res.pollCreatorJid;
            if (campaign.hoursBeforeFollowup != null) {
              followupAtMs = startTimeSec * 1000 - campaign.hoursBeforeFollowup * 3_600_000;
            }
            if (campaign.minConfirmedPlayers != null) {
              const hoursBeforeCancel = campaign.hoursBeforeCancel ?? 2;
              cancelAtMs = startTimeSec * 1000 - hoursBeforeCancel * 3_600_000;
            }
          } else {
            const res = await params.adapter.sendPoll(campaign.groupJid, {
              name: question,
              values: [...campaign.options],
              selectableCount: campaign.selectableCount,
            });
            messageId = res.messageId;
            pollEncKeyBase64 = res.pollEncKeyBase64;
            pollCreatorJid = res.pollCreatorJid;
            if (campaign.minConfirmedPlayers != null) {
              const { startTimeSec } = computeEventUnixTimestamps(
                params.targetDateIso,
                event.time,
                tz,
                campaign.durationMinutes ?? 180,
              );
              const hoursBeforeCancel = campaign.hoursBeforeCancel ?? 2;
              cancelAtMs = startTimeSec * 1000 - hoursBeforeCancel * 3_600_000;
            }
          }

          const hoursBeforeCancelStored =
            campaign.minConfirmedPlayers != null
              ? (campaign.hoursBeforeCancel ?? 2)
              : undefined;

          const entry: DispatchLogEntry = params.store.recordOutcome({
            campaignId: campaign.id,
            eventId: event.id,
            eventTitle: event.title,
            dateIso: params.targetDateIso,
            groupJid: campaign.groupJid,
            outcome: "SENT",
            reason: "enviado",
            question: labelForLog,
            messageId,
            messageType: msgType,
            pollEncKeyBase64,
            pollCreatorJid,
            pollOptions:
              msgType === "event" ? ["GOING", "NOT_GOING", "MAYBE"] : [...campaign.options],
            voters: {},
            sentAtMs: Date.now(),
            ...(followupAtMs != null ? { followupAtMs } : {}),
            ...(cancelAtMs != null && campaign.minConfirmedPlayers != null
              ? {
                  minConfirmedPlayers: campaign.minConfirmedPlayers,
                  hoursBeforeCancel: hoursBeforeCancelStored,
                  cancelAtMs,
                  cancelCheckDone: false,
                }
              : {}),
            followupTime: campaign.followupTime ?? "19:00",
            timezone: tz,
            followupDone: false,
          });

          log.info(
            `[Asistencia][${campaign.id}] ${msgType === "event" ? "Evento" : "Encuesta"} enviado a ${campaign.groupJid} (${event.title} - ${params.targetDateIso}): "${labelForLog}" [msgId=${entry.messageId ?? "n/a"}]`,
          );

          summaries.push({
            campaignId: campaign.id,
            eventId: event.id,
            eventTitle: event.title,
            dateIso: params.targetDateIso,
            action: "SENT",
            reason: "enviado",
            question: labelForLog,
            messageId: entry.messageId,
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          params.store.recordOutcome({
            campaignId: campaign.id,
            eventId: event.id,
            eventTitle: event.title,
            dateIso: params.targetDateIso,
            groupJid: campaign.groupJid,
            outcome: "ERROR",
            reason: `error: ${reason}`,
            question: labelForLog,
          });

          const alertText = `⚠️ [Asistencia] Falló el envío para "${event.title}" (${params.targetDateIso}) al grupo ${campaign.groupJid}: ${reason}`;
          log.error(alertText);
          if (params.gmNotifyJid) {
            await params.adapter.notifyGmError(params.gmNotifyJid, alertText);
          }

          summaries.push({
            campaignId: campaign.id,
            eventId: event.id,
            eventTitle: event.title,
            dateIso: params.targetDateIso,
            action: "ERROR",
            reason,
            question: labelForLog,
          });
        }
      }
      continue;
    }

    if (skippedMatch) {
      const { event, evalResult } = skippedMatch;
      params.store.recordOutcome({
        campaignId: campaign.id,
        eventId: event.id,
        eventTitle: event.title,
        dateIso: params.targetDateIso,
        groupJid: campaign.groupJid,
        outcome: "SKIPPED",
        reason: evalResult.reason,
      });

      log.info(
        `[Asistencia][${campaign.id}] ${event.title} (${params.targetDateIso}): ${evalResult.reason}.`,
      );

      summaries.push({
        campaignId: campaign.id,
        eventId: event.id,
        eventTitle: event.title,
        dateIso: params.targetDateIso,
        action: "SKIPPED",
        reason: evalResult.reason,
      });
      continue;
    }

    const fallbackEvent = evaluations[0].event;
    log.info(
      `[Asistencia][${campaign.id}] ${fallbackEvent.title} (${params.targetDateIso}): sin sesión.`,
    );
    summaries.push({
      campaignId: campaign.id,
      eventId: fallbackEvent.id,
      eventTitle: fallbackEvent.title,
      dateIso: params.targetDateIso,
      action: "NO_SESSION",
      reason: "sin sesión",
    });
  }

  return summaries;
}

export interface PollFollowupPlan {
  action: "ALL_CONFIRMED" | "ALL_RESPONDED" | "SEND_REMINDER";
  nonResponders: string[];
  yesCount: number;
  totalHumans: number;
}

/**
 * Evalúa si debe enviarse recordatorio con @menciones (+6h):
 * solo si NO todos pueden ir (yesCount < totalHumans) y hay al menos 1 miembro sin responder.
 */
export function computePollFollowupPlan(params: {
  participants: GroupParticipantInfo[];
  botJids?: string[];
  voters?: Record<string, string[]>;
  positiveOption?: string;
}): PollFollowupPlan {
  const botSet = new Set((params.botJids ?? []).map(normalizeJidForVote).filter(Boolean));
  const voters = params.voters ?? {};
  const positiveTarget = (params.positiveOption || "Si").trim().toLowerCase();

  const humanParticipants = params.participants.filter((p) => {
    if (p.admin) return false;
    const candidates = [p.id, p.lid, p.phoneNumber, p.jid]
      .filter((v): v is string => Boolean(v))
      .map(normalizeJidForVote);
    return !candidates.some((c) => botSet.has(c));
  });

  if (humanParticipants.length === 0) {
    return { action: "ALL_CONFIRMED", nonResponders: [], yesCount: 0, totalHumans: 0 };
  }

  let yesCount = 0;
  const nonResponders: string[] = [];

  for (const p of humanParticipants) {
    const candidates = [p.id, p.lid, p.phoneNumber, p.jid]
      .filter((v): v is string => Boolean(v))
      .map(normalizeJidForVote);

    let matchedVotes: string[] | undefined;
    for (const c of candidates) {
      if (voters[c] && voters[c].length > 0) {
        matchedVotes = voters[c];
        break;
      }
    }

    if (!matchedVotes || matchedVotes.length === 0) {
      nonResponders.push(p.id);
    } else if (matchedVotes.some((opt) => opt.trim().toLowerCase() === positiveTarget)) {
      yesCount += 1;
    }
  }

  if (yesCount >= humanParticipants.length) {
    return {
      action: "ALL_CONFIRMED",
      nonResponders: [],
      yesCount,
      totalHumans: humanParticipants.length,
    };
  }

  if (nonResponders.length === 0) {
    return {
      action: "ALL_RESPONDED",
      nonResponders: [],
      yesCount,
      totalHumans: humanParticipants.length,
    };
  }

  return {
    action: "SEND_REMINDER",
    nonResponders,
    yesCount,
    totalHumans: humanParticipants.length,
  };
}

/**
 * Revisa encuestas enviadas cuyo plazo de seguimiento (+6h) ya venció.
 */
export function buildFollowupReminderText(
  eventTitle: string,
  messageType: "event" | "poll" | undefined,
  mentionTags: string,
): string {
  const tags = mentionTags.trim();
  if (messageType === "event") {
    return `⏰ Recordatorio de *${eventTitle}*: faltan por confirmar su asistencia en el evento ${tags}`.trimEnd();
  }
  return `⏰ Recordatorio de *${eventTitle}*: faltan por responder la encuesta ${tags}`.trimEnd();
}

export function buildSessionConfirmedText(hoursBeforeStart: number): string {
  const h = Math.max(1, Math.round(hoursBeforeStart));
  const label = h === 1 ? "1 hora" : `${h} horas`;
  return `✅ Si tenemos gente, dentro de ${label} vamos a iniciar, estemos listos.`;
}

export function listHumanParticipantMentionJids(
  participants: GroupParticipantInfo[],
  botJids: string[] = [],
): string[] {
  const botSet = new Set(botJids.map(normalizeJidForVote).filter(Boolean));
  const out: string[] = [];
  for (const p of participants) {
    if (p.admin) continue;
    const candidates = [p.id, p.lid, p.phoneNumber, p.jid]
      .filter((v): v is string => Boolean(v))
      .map(normalizeJidForVote);
    if (candidates.some((c) => botSet.has(c))) continue;
    out.push(p.id);
  }
  return out;
}

export async function runAttendanceFollowups(params: {
  store: AttendanceDispatchStore;
  adapter: WhatsAppPollAdapter;
  campaigns?: CampaignPollConfig[];
  nowMs?: number;
  qdrantUrl?: string;
  logger?: { info: (msg: string) => void; error: (msg: string) => void };
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const log = params.logger ?? {
    info: (m: string) => console.log(m),
    error: (m: string) => console.error(m),
  };
  if (!params.adapter.getGroupParticipants || !params.adapter.sendMentionMessage) return;

  const botJids = params.adapter.getBotJids ? params.adapter.getBotJids() : [];
  const campaignById = new Map((params.campaigns ?? []).map((c) => [c.id, c]));
  let changed = false;

  for (const entry of params.store.listAll()) {
    if (entry.outcome !== "SENT" || entry.followupDone || !entry.pollOptions) {
      continue;
    }
    const tz = entry.timezone || "America/Mexico_City";
    const { dateIso: nowDateIso, timeHm: nowTimeHm } = getLocalDateAndTime(new Date(nowMs), tz);
    const targetTime = entry.followupTime || "19:00";
    if (entry.followupAtMs != null) {
      if (nowMs < entry.followupAtMs) continue;
    } else if (nowDateIso < entry.dateIso || (nowDateIso === entry.dateIso && nowTimeHm < targetTime)) {
      continue;
    }

    try {
      const participants = await params.adapter.getGroupParticipants(entry.groupJid);
      const campaign = campaignById.get(entry.campaignId);
      const sinceMs = entry.sentAtMs ?? 0;

      if (campaign?.dmSessionPreemptFollowup && params.adapter.getGroupMessagesSince) {
        const adminKeys = buildAdminParticipantKeySet(participants, botJids);
        const messages = params.adapter.getGroupMessagesSince(entry.groupJid, sinceMs);
        const dmHit = findDmNoSessionAnnouncement({ messages, adminKeys });
        if (dmHit && params.adapter.sendQuotedMentionMessage) {
          const mentionJids = listHumanParticipantMentionJids(participants, botJids);
          const cancelText = `${buildSessionCancelledText(entry.eventTitle)}\n@todos`;
          await params.adapter.sendQuotedMentionMessage(
            entry.groupJid,
            {
              messageId: dmHit.entry.messageId,
              participantJid: dmHit.entry.participantJid,
              text: dmHit.entry.text,
            },
            cancelText,
            mentionJids,
          );
          params.store.markFollowup(entry.eventId, entry.dateIso, {
            followupDone: true,
            followupOutcome: "DM_NO_SESSION",
            followupAtIso: new Date(nowMs).toISOString(),
            followupMentionedJids: mentionJids,
          });
          if (entry.minConfirmedPlayers != null && !entry.cancelCheckDone) {
            params.store.markCancelCheck(entry.eventId, entry.dateIso, {
              cancelCheckDone: true,
              cancelOutcome: "CANCELLED",
              cancelAtIso: new Date(nowMs).toISOString(),
            });
          }
          log.info(
            `[Asistencia][${entry.campaignId}] DM anunció sin sesión; omitido recordatorio y cancelación adelantada (${entry.eventTitle} ${entry.dateIso}).`,
          );
          changed = true;
          continue;
        }
      }

      const plan = computePollFollowupPlan({
        participants,
        botJids,
        voters: entry.voters,
        positiveOption: entry.pollOptions[0] || "Si",
      });

      if (plan.action === "SEND_REMINDER" && plan.nonResponders.length > 0) {
        const tags = plan.nonResponders
          .map((j) => `@${j.split("@")[0].split(":")[0]}`)
          .join(" ");
        const text = buildFollowupReminderText(entry.eventTitle, entry.messageType, tags);
        await params.adapter.sendMentionMessage(entry.groupJid, text, plan.nonResponders);
        params.store.markFollowup(entry.eventId, entry.dateIso, {
          followupDone: true,
          followupOutcome: "REMINDER_SENT",
          followupAtIso: new Date(nowMs).toISOString(),
          followupMentionedJids: plan.nonResponders,
        });
        log.info(
          `[Asistencia][${entry.campaignId}] Recordatorio ${targetTime} enviado en ${entry.groupJid} a ${plan.nonResponders.length} sin responder.`,
        );
      } else {
        params.store.markFollowup(entry.eventId, entry.dateIso, {
          followupDone: true,
          followupOutcome: plan.action === "ALL_CONFIRMED" ? "ALL_CONFIRMED" : "ALL_RESPONDED",
          followupAtIso: new Date(nowMs).toISOString(),
        });
        log.info(
          `[Asistencia][${entry.campaignId}] Sin recordatorio ${targetTime} (${plan.action}) para ${entry.eventTitle} (${entry.dateIso}).`,
        );
      }
      changed = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[Asistencia] Error en seguimiento +6h para ${entry.eventTitle}: ${msg}`);
    }
  }

  if (changed && params.qdrantUrl) {
    await params.store.persistToQdrant(params.qdrantUrl);
  }
}

/**
 * Verifica N horas antes de la sesión (hoursBeforeCancel) si hay suficientes confirmados.
 * Si hay menos del mínimo configurado para la campaña, anuncia la cancelación en el grupo.
 */
export async function runAttendanceCancelChecks(params: {
  store: AttendanceDispatchStore;
  adapter: WhatsAppPollAdapter;
  nowMs?: number;
  qdrantUrl?: string;
  logger?: { info: (msg: string) => void; error: (msg: string) => void };
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const log = params.logger ?? {
    info: (m: string) => console.log(m),
    error: (m: string) => console.error(m),
  };
  if (!params.adapter.getGroupParticipants || !params.adapter.sendMentionMessage) return;

  const botJids = params.adapter.getBotJids ? params.adapter.getBotJids() : [];
  let changed = false;

  for (const entry of params.store.listAll()) {
    if (
      entry.outcome !== "SENT" ||
      entry.cancelCheckDone ||
      entry.minConfirmedPlayers == null ||
      entry.cancelAtMs == null
    ) {
      continue;
    }
    if (nowMs < entry.cancelAtMs) continue;

    try {
      const participants = await params.adapter.getGroupParticipants(entry.groupJid);
      const plan = computePollFollowupPlan({
        participants,
        botJids,
        voters: entry.voters,
        positiveOption: entry.pollOptions?.[0] || "Si",
      });

      if (plan.yesCount < entry.minConfirmedPlayers) {
        const text = buildSessionCancelledText(entry.eventTitle);
        await params.adapter.sendMentionMessage(entry.groupJid, text, []);
        params.store.markCancelCheck(entry.eventId, entry.dateIso, {
          cancelCheckDone: true,
          cancelOutcome: "CANCELLED",
          cancelAtIso: new Date(nowMs).toISOString(),
        });
        log.info(
          `[Asistencia][${entry.campaignId}] Sesión cancelada (${plan.yesCount}/${entry.minConfirmedPlayers}) para ${entry.eventTitle} (${entry.dateIso}).`,
        );
      } else {
        const text = buildSessionConfirmedText(entry.hoursBeforeCancel ?? 2);
        await params.adapter.sendMentionMessage(entry.groupJid, text, []);
        params.store.markCancelCheck(entry.eventId, entry.dateIso, {
          cancelCheckDone: true,
          cancelOutcome: "CONFIRMED",
          cancelAtIso: new Date(nowMs).toISOString(),
        });
        log.info(
          `[Asistencia][${entry.campaignId}] Sesión confirmada (${plan.yesCount}/${entry.minConfirmedPlayers}) para ${entry.eventTitle} (${entry.dateIso}).`,
        );
      }
      changed = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[Asistencia] Error en verificación de cancelación para ${entry.eventTitle}: ${msg}`);
    }
  }

  if (changed && params.qdrantUrl) {
    await params.store.persistToQdrant(params.qdrantUrl);
  }
}

export interface DailySchedulerOptions {
  rtdbBaseUrl: string;
  firebaseAuthToken?: string;
  storePath: string;
  qdrantUrl?: string;
  campaigns?: CampaignPollConfig[];
  gmNotifyJid?: string;
  getSocket: () => WASocket | null;
  checkIntervalMs?: number;
}

/**
 * Inicia el scheduler diario con cursor en Qdrant (bot_cursors) que envía la encuesta a las 12:00
 * solo para nuevos días (>= minDateIso) y hace seguimiento +6h a quienes no respondieron.
 */
export function startDailyAttendanceScheduler(options: DailySchedulerOptions): {
  stop: () => void;
  triggerNow: (overrideDateIso?: string) => Promise<CampaignRunSummary[]>;
  store: AttendanceDispatchStore;
} {
  const campaigns = options.campaigns ?? DEFAULT_CAMPAIGN_CONFIGS;
  const store = new AttendanceDispatchStore(options.storePath);
  const adapter = createBaileysPollAdapter(options.getSocket);
  const qdrantUrl = options.qdrantUrl ?? (process.env.QDRANT_URL?.trim() || "http://qdrant:6333");
  const tzDefault = campaigns[0]?.timezone || "America/Mexico_City";
  const initialTodayIso = getLocalDateAndTime(new Date(), tzDefault).dateIso;
  const syncPromise = store.syncFromQdrant(qdrantUrl, initialTodayIso);
  let running = false;

  const triggerNow = async (overrideDateIso?: string): Promise<CampaignRunSummary[]> => {
    await syncPromise;
    const { dateIso } = getLocalDateAndTime(new Date(), tzDefault);
    const targetDate = overrideDateIso ?? dateIso;
    const res = await runAttendanceJob({
      targetDateIso: targetDate,
      campaigns,
      store,
      adapter,
      gmNotifyJid: options.gmNotifyJid,
      loadEvents: () =>
        fetchCalendarEventsFromFirebase({
          rtdbBaseUrl: options.rtdbBaseUrl,
          authToken: options.firebaseAuthToken,
        }),
    });
    await store.persistToQdrant(qdrantUrl);
    return res;
  };

  const tick = async () => {
    if (running) return;
    if (!options.getSocket()) return;
    running = true;
    try {
      await syncPromise;
      const now = new Date();

      for (const campaign of campaigns) {
        if (!campaign.enabled) continue;
        const tz = campaign.timezone || "America/Mexico_City";
        const { dateIso, timeHm } = getLocalDateAndTime(now, tz);
        const minDateIso = store.ensureMinDateIso(dateIso);
        // Solo aplica para nuevos días a partir del cursor inicial (>= minDateIso)
        if (dateIso < minDateIso) continue;
        // Modo legacy: esperar a sendTime fija (ej. "12:00")
        if (campaign.hoursBeforeStart == null && timeHm < campaign.sendTime) continue;

        let events: CalendarEventRecord[];
        try {
          events = await fetchCalendarEventsFromFirebase({
            rtdbBaseUrl: options.rtdbBaseUrl,
            authToken: options.firebaseAuthToken,
          });
        } catch (err) {
          console.error("[Asistencia] Error leyendo Firebase en tick:", err);
          continue;
        }

        const matching = events.filter((evt) => matchesCampaignEvent(evt, campaign));
        const hasPendingToday = matching.some((evt) => {
          const ev = evaluateEventOnDate(evt, dateIso);
          if (ev.status !== "SESSION_TODAY" || store.hasSent(evt.id, dateIso)) return false;
          if (campaign.hoursBeforeStart != null) {
            const { startTimeSec } = computeEventUnixTimestamps(
              dateIso,
              evt.time,
              tz,
              campaign.durationMinutes ?? 180,
            );
            const sendAtMs = startTimeSec * 1000 - campaign.hoursBeforeStart * 3_600_000;
            if (now.getTime() < sendAtMs) return false;
          }
          return true;
        });

        if (hasPendingToday) {
          await runAttendanceJob({
            targetDateIso: dateIso,
            campaigns: [campaign],
            store,
            adapter,
            gmNotifyJid: options.gmNotifyJid,
            loadEvents: async () => events,
          });
          await store.persistToQdrant(qdrantUrl);
        }
      }

      await runAttendanceFollowups({
        store,
        adapter,
        campaigns,
        nowMs: now.getTime(),
        qdrantUrl,
      });

      await runAttendanceCancelChecks({
        store,
        adapter,
        nowMs: now.getTime(),
        qdrantUrl,
      });
    } finally {
      running = false;
    }
  };

  const intervalMs = options.checkIntervalMs ?? 60_000;
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return {
    stop: () => clearInterval(timer),
    triggerNow,
    store,
  };
}
