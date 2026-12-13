import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildPollQuestion,
  diffCalendarDays,
  evaluateEventOnDate,
  formatEventTimeEs,
  getLocalDateAndTime,
  matchesCampaignTitle,
  type CalendarEventRecord,
  type CampaignPollConfig,
} from "./attendance-recurrence.js";
import { AttendanceDispatchStore } from "./attendance-store.js";
import { loadMandatoryPersona } from "./chronicler-client.js";
import {
  computePollFollowupPlan,
  runAttendanceCancelChecks,
  runAttendanceFollowups,
  runAttendanceJob,
  type PollPayload,
  type WhatsAppPollAdapter,
} from "./attendance-scheduler.js";
import { clearGroupChatLog, getGroupMessagesSince, recordGroupMessage } from "./group-chat-log.js";

const BTTF2_EVENT: CalendarEventRecord = {
  id: "evt_1794258339423_ofli",
  title: "BTTF2",
  date: "2026-11-21",
  time: "20:30",
  recurrence: "WEEKLY",
  skippedOccurrenceDates: ["2026-11-28"],
};

const BTTF2_CAMPAIGN: CampaignPollConfig = {
  id: "bttf2",
  titlePattern: "BTTF2",
  groupJid: "120363431644729615@g.us",
  sendTime: "11:00",
  timezone: "America/Mexico_City",
  questionTemplate: "Hoy hay sesión a las {hora}. ¿Vas?",
  options: ["Si", "Que no we"],
  selectableCount: 1,
  enabled: true,
};

describe("Cálculo puro de ocurrencias (NONE, WEEKLY, BIWEEKLY, MONTHLY y saltos)", () => {
  it("NONE: solo hay sesión cuando la fecha es exactamente igual a hoy y no está saltada", () => {
    const oneOff: CalendarEventRecord = {
      id: "evt_one",
      title: "One Shot BTTF",
      date: "2026-11-14",
      time: "20:30",
      recurrence: "NONE",
    };

    assert.deepEqual(evaluateEventOnDate(oneOff, "2026-11-14"), {
      hasSession: true,
      status: "SESSION_TODAY",
      reason: "enviado",
    });
    assert.equal(evaluateEventOnDate(oneOff, "2026-11-13").hasSession, false);
    assert.equal(evaluateEventOnDate(oneOff, "2026-11-21").hasSession, false);
  });

  it("WEEKLY y skippedOccurrenceDates: BTTF2 desde 21 nov 2026 con 28 nov saltado y 5 dic activo", () => {
    // 21 nov 2026 (día de inicio) -> hay sesión
    const nov21 = evaluateEventOnDate(BTTF2_EVENT, "2026-11-21");
    assert.equal(nov21.hasSession, true);
    assert.equal(nov21.status, "SESSION_TODAY");

    // 28 nov 2026 (en skippedOccurrenceDates) -> no manda encuesta y registra «sin sesión (saltada)»
    const nov28 = evaluateEventOnDate(BTTF2_EVENT, "2026-11-28");
    assert.equal(nov28.hasSession, false);
    assert.equal(nov28.status, "SKIPPED");
    assert.equal(nov28.reason, "sin sesión (saltada)");

    // 5 dic 2026 (sin salto, +14 días desde 21 nov) -> hay sesión
    const dec05 = evaluateEventOnDate(BTTF2_EVENT, "2026-12-05");
    assert.equal(dec05.hasSession, true);
    assert.equal(dec05.status, "SESSION_TODAY");

    // Día entre semana (ej. martes 24 nov) -> sin sesión
    const nov24 = evaluateEventOnDate(BTTF2_EVENT, "2026-11-24");
    assert.equal(nov24.hasSession, false);
    assert.equal(nov24.status, "NO_SESSION");
  });

  it("BIWEEKLY: ocurre cada 14 días exactos a partir de date y respeta saltos", () => {
    const biweeklyEvent: CalendarEventRecord = {
      id: "evt_reveil",
      title: "RE:VEIL",
      date: "2026-10-07",
      time: "19:30",
      recurrence: "BIWEEKLY",
      skippedOccurrenceDates: ["2026-11-18"],
    };

    // +0 días
    assert.equal(evaluateEventOnDate(biweeklyEvent, "2026-10-07").hasSession, true);
    // +7 días (semana intermedia) -> false
    assert.equal(evaluateEventOnDate(biweeklyEvent, "2026-10-14").hasSession, false);
    // +14 días -> true
    assert.equal(evaluateEventOnDate(biweeklyEvent, "2026-10-21").hasSession, true);
    // +42 días (2026-11-18, en skippedOccurrenceDates) -> SKIPPED
    const skipped = evaluateEventOnDate(biweeklyEvent, "2026-11-18");
    assert.equal(skipped.hasSession, false);
    assert.equal(skipped.status, "SKIPPED");
    assert.equal(skipped.reason, "sin sesión (saltada)");
    // +56 días (2026-12-02) -> true
    assert.equal(evaluateEventOnDate(biweeklyEvent, "2026-12-02").hasSession, true);
  });

  it("MONTHLY: ocurre el mismo día del mes a partir de date y respeta saltos", () => {
    const monthlyEvent: CalendarEventRecord = {
      id: "evt_monthly",
      title: "Consejo Mensual",
      date: "2026-09-15",
      time: "18:00",
      recurrence: "MONTHLY",
      skippedOccurrenceDates: ["2026-11-15"],
    };

    assert.equal(evaluateEventOnDate(monthlyEvent, "2026-08-15").hasSession, false);
    assert.equal(evaluateEventOnDate(monthlyEvent, "2026-09-15").hasSession, true);
    assert.equal(evaluateEventOnDate(monthlyEvent, "2026-10-15").hasSession, true);
    assert.equal(evaluateEventOnDate(monthlyEvent, "2026-10-16").hasSession, false);

    const skippedNov = evaluateEventOnDate(monthlyEvent, "2026-11-15");
    assert.equal(skippedNov.hasSession, false);
    assert.equal(skippedNov.status, "SKIPPED");

    assert.equal(evaluateEventOnDate(monthlyEvent, "2026-12-15").hasSession, true);
  });

  it("Formateo de pregunta y hora en español (America/Mexico_City)", () => {
    assert.equal(formatEventTimeEs("20:30"), "8:30 p.m.");
    assert.equal(formatEventTimeEs("11:00"), "11:00 a.m.");
    assert.equal(formatEventTimeEs("00:15"), "12:15 a.m.");
    assert.equal(formatEventTimeEs("12:45"), "12:45 p.m.");
    assert.equal(formatEventTimeEs("19:30 - 22:30"), "7:30 p.m.");
    assert.equal(
      buildPollQuestion("Hoy hay sesión a las {hora}. ¿Vas?", "20:30"),
      "Hoy hay sesión a las 8:30 p.m. ¿Vas?",
    );

    // 17:00 UTC equivale a 11:00 en America/Mexico_City (UTC-6 estándar)
    const sampleUtc = new Date("2026-12-05T17:00:00.000Z");
    const local = getLocalDateAndTime(sampleUtc, "America/Mexico_City");
    assert.equal(local.dateIso, "2026-12-05");
    assert.equal(local.timeHm, "11:00");
    assert.equal(diffCalendarDays("2026-11-21", "2026-12-05"), 14);
    assert.equal(matchesCampaignTitle("BTTF2", "BTTF"), true);
  });
});

describe("Criterios de aceptación del job: saltos, envío, idempotencia, cambios dinámicos y errores", () => {
  it("28 nov 2026 (saltada): no manda encuesta y registra «sin sesión (saltada)»", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-test-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const sentPolls: Array<{ groupJid: string; poll: PollPayload }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll(groupJid, poll) {
          sentPolls.push({ groupJid, poll });
          return { messageId: "msg_1" };
        },
        async notifyGmError() {},
      };

      const result = await runAttendanceJob({
        targetDateIso: "2026-11-28",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(sentPolls.length, 0);
      assert.equal(result.length, 1);
      assert.equal(result[0].action, "SKIPPED");
      assert.equal(result[0].reason, "sin sesión (saltada)");
      assert.equal(store.getEntry(BTTF2_EVENT.id, "2026-11-28")?.reason, "sin sesión (saltada)");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("5 dic 2026 sin salto e idempotencia: manda una sola encuesta aunque el job corra dos veces", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-test-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const sentPolls: Array<{ groupJid: string; poll: PollPayload }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll(groupJid, poll) {
          sentPolls.push({ groupJid, poll });
          return { messageId: `poll_msg_${sentPolls.length}` };
        },
        async notifyGmError() {},
      };

      // Primera ejecución a las 11:00
      const firstRun = await runAttendanceJob({
        targetDateIso: "2026-12-05",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(sentPolls.length, 1);
      assert.equal(sentPolls[0].groupJid, "120363431644729615@g.us");
      assert.deepEqual(sentPolls[0].poll, {
        name: "Hoy hay sesión a las 8:30 p.m. ¿Vas?",
        values: ["Si", "Que no we"],
        selectableCount: 1,
      });
      assert.equal(firstRun[0].action, "SENT");

      // Segunda ejecución el mismo día -> idempotencia garantiza que NO se envía otra vez
      const secondRun = await runAttendanceJob({
        targetDateIso: "2026-12-05",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(sentPolls.length, 1);
      assert.equal(secondRun[0].action, "ALREADY_SENT");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Refleja cambios de hora o borrado en el calendario sin tocar código", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-test-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const sentPolls: Array<{ groupJid: string; poll: PollPayload }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll(groupJid, poll) {
          sentPolls.push({ groupJid, poll });
          return { messageId: "msg_time_change" };
        },
        async notifyGmError() {},
      };

      // Hora cambiada en Firebase a 21:15 para la siguiente semana (12 dic 2026)
      const modifiedEvent: CalendarEventRecord = {
        ...BTTF2_EVENT,
        time: "21:15",
      };

      await runAttendanceJob({
        targetDateIso: "2026-12-12",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        loadEvents: async () => [modifiedEvent],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(sentPolls.length, 1);
      assert.equal(sentPolls[0].poll.name, "Hoy hay sesión a las 9:15 p.m. ¿Vas?");

      // Si el evento es borrado para el 19 dic 2026 -> no manda nada
      const afterDelete = await runAttendanceJob({
        targetDateIso: "2026-12-19",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        loadEvents: async () => [],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(sentPolls.length, 1);
      assert.equal(afterDelete[0].action, "NO_SESSION");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Si el calendario no responde o WhatsApp está caído, no manda nada y avisa al GM con el motivo", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-test-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const gmAlerts: Array<{ jid: string; text: string }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll() {
          throw new Error("Sesión de WhatsApp desconectada");
        },
        async notifyGmError(gmJid, message) {
          gmAlerts.push({ jid: gmJid, text: message });
        },
      };

      // Caso 1: Calendario de Firebase caído
      const fbFail = await runAttendanceJob({
        targetDateIso: "2026-12-05",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        gmNotifyJid: "5219881035908@s.whatsapp.net",
        loadEvents: async () => {
          throw new Error("Timeout al conectar con Firebase RTDB");
        },
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(fbFail[0].action, "ERROR");
      assert.equal(gmAlerts.length, 1);
      assert.match(gmAlerts[0].text, /Timeout al conectar con Firebase RTDB/);

      // Caso 2: Calendario responde pero WhatsApp falla al enviar encuesta
      const waFail = await runAttendanceJob({
        targetDateIso: "2026-12-05",
        campaigns: [BTTF2_CAMPAIGN],
        store,
        adapter,
        gmNotifyJid: "5219881035908@s.whatsapp.net",
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(waFail[0].action, "ERROR");
      assert.equal(gmAlerts.length, 2);
      assert.match(gmAlerts[1].text, /Sesión de WhatsApp desconectada/);
      assert.equal(store.hasSent(BTTF2_EVENT.id, "2026-12-05"), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Seguimiento 7:00 p.m. (19:00): solo hace @ a quienes no respondieron si no todos pueden, y no repite", async () => {
    const participants = [
      { id: "5211111111111@s.whatsapp.net" },
      { id: "5212222222222@s.whatsapp.net" },
      { id: "5213333333333@s.whatsapp.net" },
      { id: "5219999999999@s.whatsapp.net" }, // bot
    ];

    // 1. Todos votaron "Si" -> no manda @
    const allYes = computePollFollowupPlan({
      participants,
      botJids: ["5219999999999@s.whatsapp.net"],
      voters: {
        "5211111111111@s.whatsapp.net": ["Si"],
        "5212222222222@s.whatsapp.net": ["Si"],
        "5213333333333@s.whatsapp.net": ["Si"],
      },
      positiveOption: "Si",
    });
    assert.equal(allYes.action, "ALL_CONFIRMED");
    assert.deepEqual(allYes.nonResponders, []);

    // 2. Solo 1 votó -> falta respuesta -> @ a los otros 2
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-followup-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const mentionsSent: Array<{ groupJid: string; text: string; mentions: string[] }> = [];
      const adapter: WhatsAppPollAdapter = {
        async sendPoll() {
          return {
            messageId: "poll_follow_1",
            pollEncKeyBase64: "AAAA",
            pollCreatorJid: "5219999999999@s.whatsapp.net",
          };
        },
        async getGroupParticipants() {
          return participants;
        },
        getBotJids() {
          return ["5219999999999@s.whatsapp.net"];
        },
        async sendMentionMessage(groupJid, text, mentions) {
          mentionsSent.push({ groupJid, text, mentions });
        },
        async notifyGmError() {},
      };

      await runAttendanceJob({
        targetDateIso: "2026-12-12",
        campaigns: [{ ...BTTF2_CAMPAIGN, messageType: "poll", sendTime: "12:00", followupTime: "19:00" }],
        store,
        adapter,
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });

      const entry = store.getEntry(BTTF2_EVENT.id, "2026-12-12")!;
      assert.ok(entry.sentAtMs);
      store.recordPollVote("poll_follow_1", "5211111111111@s.whatsapp.net", ["Si"]);

      // 18:59 America/Mexico_City (UTC-6 -> 00:59 UTC del día siguiente) -> no manda nada
      const before19Ms = Date.parse("2026-12-13T00:59:00Z");
      await runAttendanceFollowups({
        store,
        adapter,
        nowMs: before19Ms,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(mentionsSent.length, 0);

      // 19:00 America/Mexico_City (UTC-6 -> 01:00 UTC del día siguiente) -> manda @ a los 2 que no votaron
      const at19Ms = Date.parse("2026-12-13T01:00:00Z");
      await runAttendanceFollowups({
        store,
        adapter,
        nowMs: at19Ms,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(mentionsSent.length, 1);
      assert.deepEqual(mentionsSent[0].mentions, [
        "5212222222222@s.whatsapp.net",
        "5213333333333@s.whatsapp.net",
      ]);

      // Segunda pasada -> idempotente, no vuelve a mandar
      await runAttendanceFollowups({
        store,
        adapter,
        nowMs: at19Ms + 3600 * 1000,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(mentionsSent.length, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("DM anuncia sin sesión: adelanta cancelación con reply y @todos (sin recordatorio)", async () => {
    clearGroupChatLog(BTTF2_CAMPAIGN.groupJid);
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-dm-preempt-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const mentionsSent: Array<{ groupJid: string; text: string; mentions: string[] }> = [];
      const quotedSent: Array<{
        groupJid: string;
        quoteId: string;
        text: string;
        mentions: string[];
      }> = [];
      const participants = [
        { id: "521admin@s.whatsapp.net", admin: "admin" },
        { id: "5212222222222@s.whatsapp.net", admin: null },
        { id: "5213333333333@s.whatsapp.net", admin: null },
      ];
      const adapter: WhatsAppPollAdapter = {
        async sendPoll() {
          return {
            messageId: "poll_dm_1",
            pollEncKeyBase64: "AAAA",
            pollCreatorJid: "5219999999999@s.whatsapp.net",
          };
        },
        async getGroupParticipants() {
          return participants;
        },
        getBotJids() {
          return ["5219999999999@s.whatsapp.net"];
        },
        getGroupMessagesSince(groupJid, sinceMs) {
          return getGroupMessagesSince(groupJid, sinceMs);
        },
        async sendMentionMessage(groupJid, text, mentions) {
          mentionsSent.push({ groupJid, text, mentions });
        },
        async sendQuotedMentionMessage(groupJid, quote, text, mentions) {
          quotedSent.push({
            groupJid,
            quoteId: quote.messageId,
            text,
            mentions,
          });
        },
        async notifyGmError() {},
      };

      const sentAt = Date.parse("2026-12-13T00:00:00Z");
      recordGroupMessage({
        groupJid: BTTF2_CAMPAIGN.groupJid,
        messageId: "dm_msg_cancel",
        participantJid: "521admin@s.whatsapp.net",
        text: "Hoy no habrá sesión, descansen",
        timestampMs: sentAt + 60_000,
      });

      await runAttendanceJob({
        targetDateIso: "2026-12-12",
        campaigns: [
          {
            ...BTTF2_CAMPAIGN,
            dmSessionPreemptFollowup: true,
            messageType: "poll",
            minConfirmedPlayers: 3,
            hoursBeforeFollowup: 3,
            followupTime: "19:00",
          },
        ],
        store,
        adapter,
        loadEvents: async () => [BTTF2_EVENT],
        logger: { info: () => {}, error: () => {} },
      });
      const entry = store.getEntry(BTTF2_EVENT.id, "2026-12-12")!;
      entry.sentAtMs = sentAt;

      const atFollowupMs = Date.parse("2026-12-13T01:00:00Z");
      await runAttendanceFollowups({
        store,
        adapter,
        campaigns: [{ ...BTTF2_CAMPAIGN, dmSessionPreemptFollowup: true }],
        nowMs: atFollowupMs,
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(mentionsSent.length, 0);
      assert.equal(quotedSent.length, 1);
      assert.equal(quotedSent[0].quoteId, "dm_msg_cancel");
      assert.match(quotedSent[0].text, /Se cancela la sesión/);
      assert.match(quotedSent[0].text, /@todos/);
      assert.deepEqual(quotedSent[0].mentions, [
        "5212222222222@s.whatsapp.net",
        "5213333333333@s.whatsapp.net",
      ]);
      const after = store.getEntry(BTTF2_EVENT.id, "2026-12-12")!;
      assert.equal(after.followupOutcome, "DM_NO_SESSION");
      assert.equal(after.cancelOutcome, "CANCELLED");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Evento dinámico (8h antes) + seguimiento @ 3h antes según RSVP", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-evt-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const mentionsSent: Array<{ groupJid: string; text: string; mentions: string[] }> = [];
      const eventsSent: Array<{ groupJid: string; name: string; startTimeSec: number }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll() {
          return { messageId: "unused_poll" };
        },
        async sendEvent(groupJid, evt) {
          eventsSent.push({ groupJid, name: evt.name, startTimeSec: evt.startTimeSec });
          return {
            messageId: "evt_msg_1",
            pollEncKeyBase64: Buffer.alloc(32, 2).toString("base64"),
            pollCreatorJid: "5219999999999@s.whatsapp.net",
          };
        },
        async getGroupParticipants() {
          return [
            { id: "5219999999999@s.whatsapp.net" },
            { id: "5211111111111@s.whatsapp.net" },
            { id: "5212222222222@s.whatsapp.net" },
          ];
        },
        getBotJids() {
          return ["5219999999999@s.whatsapp.net"];
        },
        async sendMentionMessage(groupJid, text, mentions) {
          mentionsSent.push({ groupJid, text, mentions });
        },
        async notifyGmError() {},
      };

      const ddEvent: CalendarEventRecord = {
        id: "evt_dd_test",
        title: "Darkest Dungeon",
        date: "2026-12-10",
        time: "20:00",
        recurrence: "WEEKLY",
      };

      await runAttendanceJob({
        targetDateIso: "2026-12-10",
        campaigns: [
          {
            ...BTTF2_CAMPAIGN,
            id: "darkest-dungeon",
            titlePattern: "Darkest Dungeon",
            eventIds: ["evt_dd_test"],
            messageType: "event",
            hoursBeforeStart: 8,
            hoursBeforeFollowup: 3,
          },
        ],
        store,
        adapter,
        loadEvents: async () => [ddEvent],
        logger: { info: () => {}, error: () => {} },
      });

      assert.equal(eventsSent.length, 1);
      assert.equal(eventsSent[0].name, "Darkest Dungeon");
      const entry = store.getEntry("evt_dd_test", "2026-12-10")!;
      assert.equal(entry.messageType, "event");
      assert.equal(entry.followupAtMs, eventsSent[0].startTimeSec * 1000 - 3 * 3_600_000);

      // 1111 confirma asistencia ("GOING")
      store.recordPollVote("evt_msg_1", "5211111111111@s.whatsapp.net", ["GOING"]);

      // 16:59 America/Mexico_City (3h 01m antes de 20:00) -> aún no manda
      const before3hMs = entry.followupAtMs! - 60_000;
      await runAttendanceFollowups({
        store,
        adapter,
        nowMs: before3hMs,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(mentionsSent.length, 0);

      // 17:00 America/Mexico_City (exactamente 3h antes de 20:00) -> manda @ solo a 2222
      await runAttendanceFollowups({
        store,
        adapter,
        nowMs: entry.followupAtMs!,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(mentionsSent.length, 1);
      assert.deepEqual(mentionsSent[0].mentions, ["5212222222222@s.whatsapp.net"]);
      assert.match(mentionsSent[0].text, /confirmar su asistencia en el evento/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Cancelación automática 1h antes: Darkest Dungeon (<3) y BTTF2 (<4) cancelan; sin mínimo no cancela", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "wa-att-cancel-"));
    try {
      const store = new AttendanceDispatchStore(join(tempDir, "dispatches.json"));
      const messagesSent: Array<{ groupJid: string; text: string }> = [];

      const adapter: WhatsAppPollAdapter = {
        async sendPoll() {
          return { messageId: "unused" };
        },
        async sendEvent(groupJid) {
          return {
            messageId: `evt_${groupJid}`,
            pollEncKeyBase64: Buffer.alloc(32, 3).toString("base64"),
            pollCreatorJid: "5219999999999@s.whatsapp.net",
          };
        },
        async getGroupParticipants() {
          return [
            { id: "5219999999999@s.whatsapp.net" },
            { id: "5211111111111@s.whatsapp.net" },
            { id: "5212222222222@s.whatsapp.net" },
            { id: "5213333333333@s.whatsapp.net" },
            { id: "5214444444444@s.whatsapp.net" },
          ];
        },
        getBotJids() {
          return ["5219999999999@s.whatsapp.net"];
        },
        async sendMentionMessage(groupJid, text) {
          messagesSent.push({ groupJid, text });
        },
        async notifyGmError() {},
      };

      const ddEvent: CalendarEventRecord = {
        id: "evt_dd_c",
        title: "Darkest Dungeon",
        date: "2026-12-10",
        time: "20:00",
        recurrence: "WEEKLY",
      };
      const bttfEvent: CalendarEventRecord = {
        id: "evt_bttf_c",
        title: "BTTF2",
        date: "2026-12-10",
        time: "20:00",
        recurrence: "WEEKLY",
      };

      await runAttendanceJob({
        targetDateIso: "2026-12-10",
        campaigns: [
          {
            ...BTTF2_CAMPAIGN,
            id: "darkest-dungeon",
            titlePattern: "Darkest Dungeon",
            eventIds: ["evt_dd_c"],
            groupJid: "dd@g.us",
            messageType: "event",
            hoursBeforeStart: 8,
            hoursBeforeFollowup: 3,
            hoursBeforeCancel: 1,
            minConfirmedPlayers: 3,
          },
          {
            ...BTTF2_CAMPAIGN,
            id: "bttf2",
            titlePattern: "BTTF2",
            eventIds: ["evt_bttf_c"],
            groupJid: "bttf@g.us",
            messageType: "event",
            hoursBeforeStart: 8,
            hoursBeforeFollowup: 3,
            hoursBeforeCancel: 1,
            minConfirmedPlayers: 4,
          },
        ],
        store,
        adapter,
        loadEvents: async () => [ddEvent, bttfEvent],
        logger: { info: () => {}, error: () => {} },
      });

      // Darkest Dungeon: 2 confirmados (< 3) -> debe cancelar
      store.recordPollVote("evt_dd@g.us", "5211111111111@s.whatsapp.net", ["GOING"]);
      store.recordPollVote("evt_dd@g.us", "5212222222222@s.whatsapp.net", ["GOING"]);

      // BTTF2: 3 confirmados (< 4) -> debe cancelar
      store.recordPollVote("evt_bttf@g.us", "5211111111111@s.whatsapp.net", ["GOING"]);
      store.recordPollVote("evt_bttf@g.us", "5212222222222@s.whatsapp.net", ["GOING"]);
      store.recordPollVote("evt_bttf@g.us", "5213333333333@s.whatsapp.net", ["GOING"]);

      const ddEntry = store.getEntry("evt_dd_c", "2026-12-10")!;
      // 1h 01m antes -> aún no cancela
      await runAttendanceCancelChecks({
        store,
        adapter,
        nowMs: ddEntry.cancelAtMs! - 60_000,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(messagesSent.length, 0);

      // Exactamente 1h antes -> cancela DD (2/3) y BTTF2 (3/4) sin exponer conteos
      await runAttendanceCancelChecks({
        store,
        adapter,
        nowMs: ddEntry.cancelAtMs!,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(messagesSent.length, 2);
      assert.equal(
        messagesSent[0].text,
        "❌ Se cancela la sesión de Darkest Dungeon de hoy por falta de jugadores",
      );
      assert.equal(
        messagesSent[1].text,
        "❌ Se cancela la sesión de BTTF2 de hoy por falta de jugadores",
      );
      assert.equal(store.getEntry("evt_dd_c", "2026-12-10")!.cancelOutcome, "CANCELLED");
      assert.equal(store.getEntry("evt_bttf_c", "2026-12-10")!.cancelOutcome, "CANCELLED");

      // Caso confirmado: 3/3 en DD -> avisa que sí inicia en 1 hora
      const storeOk = new AttendanceDispatchStore(join(tempDir, "dispatches-ok.json"));
      await runAttendanceJob({
        targetDateIso: "2026-12-17",
        campaigns: [
          {
            ...BTTF2_CAMPAIGN,
            id: "darkest-dungeon",
            titlePattern: "Darkest Dungeon",
            eventIds: ["evt_dd_c"],
            groupJid: "dd@g.us",
            messageType: "event",
            hoursBeforeStart: 8,
            hoursBeforeFollowup: 3,
            hoursBeforeCancel: 1,
            minConfirmedPlayers: 3,
          },
        ],
        store: storeOk,
        adapter,
        loadEvents: async () => [{ ...ddEvent, date: "2026-12-17" }],
        logger: { info: () => {}, error: () => {} },
      });
      storeOk.recordPollVote("evt_dd@g.us", "5211111111111@s.whatsapp.net", ["GOING"]);
      storeOk.recordPollVote("evt_dd@g.us", "5212222222222@s.whatsapp.net", ["GOING"]);
      storeOk.recordPollVote("evt_dd@g.us", "5213333333333@s.whatsapp.net", ["GOING"]);
      const okEntry = storeOk.getEntry("evt_dd_c", "2026-12-17")!;
      await runAttendanceCancelChecks({
        store: storeOk,
        adapter,
        nowMs: okEntry.cancelAtMs!,
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal(messagesSent.length, 3);
      assert.equal(
        messagesSent[2].text,
        "✅ Si tenemos gente, dentro de 1 hora vamos a iniciar, estemos listos.",
      );
      assert.equal(okEntry.cancelOutcome, "CONFIRMED");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Omite a los admins de grupo (DM/asistentes) en @menciones y no cuenta sus votos", () => {
    const plan = computePollFollowupPlan({
      participants: [
        { id: "5219999999999@s.whatsapp.net", admin: null },
        { id: "5210000000001@s.whatsapp.net", admin: "superadmin" },
        { id: "5210000000002@s.whatsapp.net", admin: "admin" },
        { id: "5211111111111@s.whatsapp.net", admin: null },
        { id: "5212222222222@s.whatsapp.net", admin: null },
        { id: "5213333333333@s.whatsapp.net", admin: null },
      ],
      botJids: ["5219999999999@s.whatsapp.net"],
      voters: {
        "5210000000001@s.whatsapp.net": ["GOING"], // admin vota GOING -> no debe contar
        "5211111111111@s.whatsapp.net": ["GOING"],
        "5212222222222@s.whatsapp.net": ["GOING"],
      },
      positiveOption: "GOING",
    });

    assert.equal(plan.totalHumans, 3);
    assert.equal(plan.yesCount, 2);
    assert.equal(plan.action, "SEND_REMINDER");
    assert.deepEqual(plan.nonResponders, ["5213333333333@s.whatsapp.net"]);
  });

  it("Carga el archivo obligatorio de personalidad nous-persona.md", () => {
    const persona = loadMandatoryPersona();
    assert.match(persona, /## Rol/);
    assert.match(persona, /Eres Nous/);
    assert.match(persona, /## Ejemplos de tono/);
  });
});
