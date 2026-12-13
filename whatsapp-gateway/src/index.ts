import "dotenv/config";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import QRCode from "qrcode";
import makeWASocket, {
  aesDecryptGCM,
  Browsers,
  decryptPollVote,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  hmacSign,
  jidNormalizedUser,
  proto as waProto,
  useMultiFileAuthState,
  type WASocket,
  type proto,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import pino from "pino";
import {
  askChronicler,
  askFriendlyChat,
  parseEmojiReactionDirective,
  parseMode,
  searchRules2024,
  searchVaultWiki,
  synthesizeTts,
  type ChatHistoryEntry,
  type RuleSearchHit,
  type VaultSearchHit,
} from "./chronicler-client.js";
import { GroupVectorMemory } from "./group-memory.js";
import { getLocalDateAndTime } from "./attendance-recurrence.js";
import {
  allowChat,
  applyWhatsAppMentions,
  isSafeMentionNameAlias,
  sanitizeMentionNameAliasMap,
  extractConversationalPrompt,
  formatForWhatsApp,
  extractImageTarget,
  extractQuotedText,
  extractRolePrompt,
  extractVoicePrompt,
  isMentioned,
  isRepliedToBot,
  messageText,
  wantsConversationalAudio,
  wantsRulesSearch,
  wantsWikiSearch,
} from "./filter.js";
import type { CampaignPollConfig } from "./attendance-recurrence.js";
import type { AttendanceDispatchStore } from "./attendance-store.js";
import { recordGroupMessage } from "./group-chat-log.js";
import {
  DEFAULT_CAMPAIGN_CONFIGS,
  startDailyAttendanceScheduler,
} from "./attendance-scheduler.js";
import {
  DEFAULT_CALENDAR_URL,
  DEFAULT_COMMUNITY_NAME,
  findCommunityAnnouncementJid,
  sendMonthlyCalendarNow,
  startMonthlyCalendarScheduler,
} from "./monthly-calendar.js";

const FAMILY_GROUP_JID = process.env.WHATSAPP_FAMILY_GROUP_JID?.trim() || "";
const ALLOW_DM =
  (process.env.WHATSAPP_ALLOW_DM?.trim().toLowerCase() || "false") === "true";
const ALLOWED_DM_JIDS = process.env.WHATSAPP_DM_ALLOWED_JIDS?.trim() || "";
const KNOWN_USERS_RAW =
  process.env.WHATSAPP_KNOWN_USERS?.trim() ||
  "5219889672267:Luis,529889672267:Luis,5219994149185:Bruno,71176281923816:Bruno,5219999961036:Rafa VC,135803074293886:Rafa VC";
const resolvedAllowedDmSet = new Set<string>(
  ALLOWED_DM_JIDS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);
const knownUsersByKey = new Map<string, string>();

function normalizeUserKey(jidOrPhone: string | null | undefined): string {
  if (!jidOrPhone) return "";
  return jidOrPhone.trim().toLowerCase().split(":")[0].split("@")[0];
}

for (const entry of KNOWN_USERS_RAW.split(",").map((s) => s.trim()).filter(Boolean)) {
  const [rawId, ...nameParts] = entry.split(":");
  const key = normalizeUserKey(rawId);
  const name = nameParts.join(":").trim();
  if (key && name) {
    knownUsersByKey.set(key, name);
  }
}
const CHRONICLER_API_URL =
  process.env.CHRONICLER_API_URL?.trim() || "http://chronicler-api:8080";
const CHRONICLER_API_TOKEN = process.env.CHRONICLER_API_TOKEN?.trim() || "";
const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR || "./auth_info_baileys";
const QR_IMAGE_PATH =
  process.env.WHATSAPP_QR_PATH ||
  join(homedir(), "Desktop", "wa-chronicler-qr.png");

const FIREBASE_RTDB_URL =
  process.env.FIREBASE_RTDB_URL?.trim() ||
  "https://multiverseofmadness21-fefd9-default-rtdb.firebaseio.com";
const FIREBASE_AUTH_TOKEN = process.env.FIREBASE_AUTH_TOKEN?.trim() || "";
const ATTENDANCE_STORE_PATH =
  process.env.ATTENDANCE_STORE_PATH?.trim() ||
  resolve(AUTH_DIR, "..", "attendance-dispatches.json");
const ATTENDANCE_CAMPAIGNS_FILE =
  process.env.ATTENDANCE_CAMPAIGNS_FILE?.trim() ||
  resolve(process.cwd(), "campaigns.config.json");
const GM_NOTIFY_JID = process.env.GM_NOTIFY_JID?.trim() || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim() || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
const GEMINI_EMBEDDING_MODEL =
  process.env.GEMINI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001";
const QDRANT_URL = process.env.QDRANT_URL?.trim() || "http://qdrant:6333";
const MAX_CHAT_HISTORY = 35;

const groupMemory = new GroupVectorMemory({
  qdrantUrl: QDRANT_URL,
  geminiApiKey: GEMINI_API_KEY,
  embeddingModel: GEMINI_EMBEDDING_MODEL,
});

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

const seenGroups = new Set<string>();
const chatHistoryByGroup = new Map<string, ChatHistoryEntry[]>();
const groupMetaByJid = new Map<string, { id: string }>();
const groupMemberJidsByGroup = new Map<string, Map<string, string>>();
const GROUP_MEMBERS_FILE = resolve(
  process.env.ATTENDANCE_STORE_PATH
    ? resolve(process.env.ATTENDANCE_STORE_PATH, "..")
    : resolve(AUTH_DIR, ".."),
  "group-members.json",
);

function loadGroupMemberDirectory(): void {
  try {
    if (!existsSync(GROUP_MEMBERS_FILE)) return;
    const raw = JSON.parse(readFileSync(GROUP_MEMBERS_FILE, "utf-8")) as Record<
      string,
      Record<string, string>
    >;
    for (const [gJid, entries] of Object.entries(raw || {})) {
      const m = new Map<string, string>();
      for (const [alias, targetJid] of Object.entries(entries || {})) {
        if (alias && targetJid) m.set(alias, targetJid);
      }
      sanitizeMentionNameAliasMap(m);
      if (m.size > 0) groupMemberJidsByGroup.set(gJid, m);
    }
    saveGroupMemberDirectory();
  } catch {}
}

function saveGroupMemberDirectory(): void {
  try {
    const out: Record<string, Record<string, string>> = {};
    for (const [gJid, m] of groupMemberJidsByGroup.entries()) {
      out[gJid] = Object.fromEntries(m.entries());
    }
    void writeFile(GROUP_MEMBERS_FILE, JSON.stringify(out, null, 2), "utf-8").catch(() => {});
  } catch {}
}

loadGroupMemberDirectory();
const botSentMessageIds = new Set<string>();
let activeSocket: WASocket | null = null;
let commandQueueTail: Promise<void> = Promise.resolve();
let queuedCount = 0;

function enqueueCommand(label: string, task: () => Promise<void>): Promise<void> {
  queuedCount += 1;
  const position = queuedCount;
  if (position > 1) {
    console.log(`[Queue] Encolado ${label} (posición en cola: ${position})`);
  }
  const run = async () => {
    try {
      await task();
    } finally {
      queuedCount = Math.max(0, queuedCount - 1);
    }
  };
  const next = commandQueueTail.then(run, run);
  commandQueueTail = next.catch(() => {});
  return next;
}

function trackBotSent(res: proto.WebMessageInfo | undefined) {
  const id = res?.key?.id;
  if (id) {
    botSentMessageIds.add(id);
    if (botSentMessageIds.size > 500) {
      const first = botSentMessageIds.values().next().value;
      if (first) botSentMessageIds.delete(first);
    }
  }
}

function appendChatHistory(jid: string, sender: string, text: string, messageId?: string) {
  const clean = text.trim();
  if (!clean) return;
  const { dateIso, timeHm } = getLocalDateAndTime(new Date(), "America/Mexico_City");
  const list = chatHistoryByGroup.get(jid) ?? [];
  list.push({ sender, text: clean, time: timeHm });
  if (list.length > MAX_CHAT_HISTORY) {
    list.splice(0, list.length - MAX_CHAT_HISTORY);
  }
  chatHistoryByGroup.set(jid, list);

  if (jid.endsWith("@g.us") && groupMemory.isEnabled()) {
    const groupName = groupMetaByJid.get(jid)?.id || jid;
    void groupMemory
      .rememberMessage({
        groupJid: jid,
        groupName,
        messageId,
        sender,
        text: clean,
        dateIso,
        timeHm,
      })
      .catch((err) => {
        console.warn("[Memoria] No se pudo guardar en Qdrant:", err instanceof Error ? err.message : err);
      });
  }
}

function getAllowedEventGroupFilter(): string {
  const campaigns = loadCampaignConfigs();
  for (const c of campaigns) {
    if (c.enabled && c.groupJid) {
      groupMetaByJid.set(c.groupJid.trim(), { id: c.id });
    }
  }
  return FAMILY_GROUP_JID;
}

function resolveKnownSenderName(msg: proto.IWebMessageInfo): string {
  const keyObj = msg.key as proto.IMessageKey & { participantPn?: string };
  const candidates = [
    keyObj.participantPn,
    keyObj.participant,
    keyObj.remoteJid?.endsWith("@g.us") ? undefined : keyObj.remoteJid,
  ];
  for (const cand of candidates) {
    const k = normalizeUserKey(cand);
    if (!k) continue;
    const known = knownUsersByKey.get(k);
    if (known) {
      const partKey = normalizeUserKey(keyObj.participant);
      if (partKey && !knownUsersByKey.has(partKey)) {
        knownUsersByKey.set(partKey, known);
      }
      return known;
    }
  }
  return msg.pushName?.trim() || keyObj.participant?.split("@")[0] || "Integrante";
}

function isAttendanceMonitoredGroup(jid: string): boolean {
  return loadCampaignConfigs().some((c) => c.enabled && c.groupJid.trim() === jid);
}

function messageTimestampMs(msg: proto.IWebMessageInfo): number {
  const ts = Number(msg.messageTimestamp || 0);
  return ts > 0 ? ts * 1000 : Date.now();
}

function loadCampaignConfigs(): CampaignPollConfig[] {
  try {
    if (existsSync(ATTENDANCE_CAMPAIGNS_FILE)) {
      const raw = readFileSync(ATTENDANCE_CAMPAIGNS_FILE, "utf-8");
      const parsed = JSON.parse(raw) as CampaignPollConfig[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn(
      "[Asistencia] No se pudo cargar campaigns.config.json; usando configuración por defecto:",
      err,
    );
  }
  return DEFAULT_CAMPAIGN_CONFIGS;
}

let resolvedBotLid: string | undefined = process.env.WHATSAPP_BOT_LID?.trim() || "239011473928263@lid";

function botIdentities(sock: WASocket): string[] {
  const user = sock.user as { id?: string; lid?: string } | undefined;
  return [user?.id, user?.lid, resolvedBotLid].filter((x): x is string => Boolean(x));
}

async function reply(sock: WASocket, msg: proto.IWebMessageInfo, prompt: string) {
  const jid = msg.key.remoteJid;
  if (!jid) return;

  const { mode, query } = parseMode(prompt);
  if (query.length < 3) {
    await sock.sendMessage(
      jid,
      {
        text: "Uso: `@bot /r <pregunta>`, `@bot /r detallado <pregunta>` o `@bot /r audio <pregunta>`.",
      },
      { quoted: msg },
    );
    return;
  }

  await sock.sendPresenceUpdate(mode === "audio" ? "recording" : "composing", jid);
  try {
    const result = await askChronicler(
      CHRONICLER_API_URL,
      CHRONICLER_API_TOKEN,
      query,
      mode,
    );
    if (result.audio_base64) {
      if (result.text) {
        appendChatHistory(jid, "Nous (Bot)", result.text);
      }
      const audio = Buffer.from(result.audio_base64, "base64");
      await sock.sendMessage(
        jid,
        {
          audio,
          mimetype: result.audio_mime || "audio/ogg; codecs=opus",
          ptt: true,
        },
        { quoted: msg },
      );
      return;
    }
    const parts = result.chunks?.length ? result.chunks : [result.text];
    if (result.text) {
      appendChatHistory(jid, "Nous (Bot)", result.text);
    }
    for (const part of parts) {
      if (part) {
        const formatted = formatForWhatsApp(part);
        const sent = await sock.sendMessage(jid, { text: formatted }, { quoted: msg });
        trackBotSent(sent);
      }
    }
  } catch (err) {
    const text =
      err instanceof Error ? err.message : "No pude consultar al Chronicler.";
    await sock.sendMessage(jid, { text }, { quoted: msg });
  } finally {
    await sock.sendPresenceUpdate("paused", jid);
  }
}

function splitTtsChunks(text: string, maxChars = 650): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const sentences = clean.split(/(?<=[.!?])\s+/);
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        chunks.push(sentence.slice(i, i + maxChars).trim());
      }
      continue;
    }
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > maxChars) {
      if (current) chunks.push(current.trim());
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

async function sendTtsVoiceReply(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  jid: string,
  text: string,
): Promise<boolean> {
  const cleanText = text.trim();
  if (!cleanText) return false;
  let tempAudioPath: string | null = null;
  try {
    await sock.sendPresenceUpdate("recording", jid);
    const tts = await synthesizeTts(
      CHRONICLER_API_URL,
      CHRONICLER_API_TOKEN,
      cleanText,
    );
    if (!tts.audio_base64) return false;
    const audioBuffer = Buffer.from(tts.audio_base64, "base64");
    tempAudioPath = join(
      tmpdir(),
      `wa-voice-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`,
    );
    await writeFile(tempAudioPath, audioBuffer);
    const sentAudio = await sock.sendMessage(
      jid,
      {
        audio: { url: tempAudioPath },
        mimetype: tts.audio_mime || "audio/ogg; codecs=opus",
        ptt: true,
      },
      { quoted: msg },
    );
    trackBotSent(sentAudio);
    return true;
  } finally {
    if (tempAudioPath) {
      await unlink(tempAudioPath).catch(() => {});
    }
  }
}

async function replyVoice(sock: WASocket, msg: proto.IWebMessageInfo, prompt: string) {
  const jid = msg.key.remoteJid;
  if (!jid) return;

  const query = prompt.trim();
  if (query.length < 3) {
    await sock.sendMessage(
      jid,
      {
        text: "Uso: `@bot /v <pregunta>` para recibir el resumen por escrito y en audio de WhatsApp.",
      },
      { quoted: msg },
    );
    return;
  }

  await sock.sendPresenceUpdate("recording", jid);
  try {
    const result = await askChronicler(
      CHRONICLER_API_URL,
      CHRONICLER_API_TOKEN,
      query,
      "preguntar",
    );
    const parts = result.chunks?.length ? result.chunks : [result.text];
    const fullText = (result.text || parts.join("\n\n")).trim();
    if (fullText) {
      appendChatHistory(jid, "Nous (Bot)", fullText);
      await sendTtsVoiceReply(sock, msg, jid, fullText);
    }
  } catch (err) {
    const text =
      err instanceof Error ? err.message : "No pude consultar al Chronicler.";
    await sock.sendMessage(jid, { text }, { quoted: msg });
  } finally {
    await sock.sendPresenceUpdate("paused", jid);
  }
}

async function replyConversational(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  jid: string,
  senderName: string,
  question: string,
  allowReactOnly = false,
) {
  const wantsAudio = wantsConversationalAudio(question);
  const canReactOnly = allowReactOnly && !wantsAudio;
  if (!canReactOnly) {
    await sock.sendPresenceUpdate(wantsAudio ? "recording" : "composing", jid);
  }
  try {
    const memHistory = chatHistoryByGroup.get(jid) ?? [];
    const groupLabel = groupMetaByJid.get(jid)?.id || jid;
    const useRulesSearch = wantsRulesSearch(question);
    const useWikiSearch = wantsWikiSearch(question);
    const isGroupChat = jid.endsWith("@g.us") && groupMemory.isEnabled();
    const [hydratedRecent, recalledMemories, rulesHits, vaultHits]: [
      ChatHistoryEntry[],
      ChatHistoryEntry[],
      RuleSearchHit[],
      VaultSearchHit[],
    ] = await Promise.all([
      isGroupChat ? groupMemory.getRecentMessages(jid, 20).catch(() => []) : Promise.resolve([]),
      isGroupChat
        ? groupMemory.recallMemories(jid, question, 8).catch(() => [])
        : Promise.resolve([]),
      useRulesSearch
        ? searchRules2024(CHRONICLER_API_URL, CHRONICLER_API_TOKEN, question, 4).catch(() => [])
        : Promise.resolve([]),
      useWikiSearch
        ? searchVaultWiki(CHRONICLER_API_URL, CHRONICLER_API_TOKEN, question, 4).catch(() => [])
        : Promise.resolve([]),
    ]);
    const seenKeys = new Set(memHistory.map((h) => `${h.sender}:${h.text}`));
    const history =
      hydratedRecent.length > 0
        ? [
            ...hydratedRecent.filter((h) => !seenKeys.has(`${h.sender}:${h.text}`)),
            ...memHistory,
          ].slice(-MAX_CHAT_HISTORY)
        : memHistory;
    const images: Array<{ mimeType: string; dataBase64: string }> = [];
    const imgTarget = extractImageTarget(msg);
    if (imgTarget) {
      try {
        const mediaBuf = (await downloadMediaMessage(
          imgTarget.targetMsg,
          "buffer",
          {},
          {
            logger,
            reuploadRequest: sock.updateMediaMessage,
          },
        )) as Buffer;
        if (mediaBuf && mediaBuf.length > 0) {
          images.push({
            mimeType: imgTarget.mimeType,
            dataBase64: mediaBuf.toString("base64"),
          });
        }
      } catch (err) {
        console.warn("[Imagen] No se pudo descargar la imagen:", err instanceof Error ? err.message : err);
      }
    }
    let answer = "";
    if (GEMINI_API_KEY) {
      answer = await askFriendlyChat({
        apiKey: GEMINI_API_KEY,
        model: GEMINI_MODEL,
        groupName: groupLabel,
        history,
        recalledMemories,
        rulesHits,
        vaultHits,
        images,
        userName: senderName,
        question,
        wantsAudio,
        allowReactOnly: canReactOnly,
      });
    } else {
      const res = await askChronicler(
        CHRONICLER_API_URL,
        CHRONICLER_API_TOKEN,
        question,
        "preguntar",
      );
      answer = res.text;
    }
    if (answer) {
      const reactEmoji = canReactOnly ? parseEmojiReactionDirective(answer) : null;
      if (reactEmoji) {
        await sock.sendMessage(jid, { react: { text: reactEmoji, key: msg.key } });
        console.log(`[Chat] Reacción enviada (${reactEmoji}) en ${jid} para ${senderName}`);
        return;
      }
      appendChatHistory(jid, "Nous (Bot)", answer);
      if (wantsAudio) {
        try {
          const sentVoice = await sendTtsVoiceReply(sock, msg, jid, answer);
          if (sentVoice) return;
        } catch (ttsErr) {
          console.warn(
            "[Audio] Falló síntesis conversacional, respondo en texto:",
            ttsErr instanceof Error ? ttsErr.message : ttsErr,
          );
        }
      }
      const memberDir = groupMemberJidsByGroup.get(jid) ?? new Map<string, string>();
      const { text: textWithMentions, mentions } = applyWhatsAppMentions(
        formatForWhatsApp(answer),
        memberDir,
      );
      const sent = await sock.sendMessage(
        jid,
        mentions.length > 0 ? { text: textWithMentions, mentions } : { text: textWithMentions },
        { quoted: msg },
      );
      trackBotSent(sent);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && "cause" in err ? (err as { cause?: unknown }).cause : undefined;
    console.error("[Chat] Error en replyConversational:", rawMsg, cause || "");
    const isTimeout =
      (err instanceof Error && err.name === "TimeoutError") || /timeout|aborted/i.test(rawMsg);
    const isNetwork = /fetch failed|econnreset|etimedout|socket|network/i.test(rawMsg);
    const text = isTimeout
      ? "Me tardé de más procesando eso y se cortó la conexión, ¿me lo vuelves a mandar?"
      : isNetwork
        ? "Se me fue tantito la señal al intentar responder, ¿me lo repites?"
        : rawMsg || "No pude procesar tu pregunta en este momento.";
    await sock.sendMessage(jid, { text }, { quoted: msg });
  } finally {
    await sock.sendPresenceUpdate("paused", jid);
  }
}

async function processMessage(sock: WASocket, msg: proto.IWebMessageInfo) {
  if (!msg.message) return;
  if (msg.key.id && botSentMessageIds.has(msg.key.id)) return;
  const jid = msg.key.remoteJid;
  const allowedGroups = getAllowedEventGroupFilter();
  const effectiveDmFilter = Array.from(resolvedAllowedDmSet).join(",");
  const isGroup = Boolean(jid?.endsWith("@g.us"));
  const isAllowed = isGroup
    ? allowChat(jid, allowedGroups, ALLOW_DM, effectiveDmFilter)
    : Boolean(ALLOW_DM && allowChat(jid, allowedGroups, ALLOW_DM, effectiveDmFilter));
  const rawText = messageText(msg);
  console.log(`[MSG] jid=${jid} fromMe=${Boolean(msg.key.fromMe)} allowed=${isAllowed} mentioned=${isMentioned(botIdentities(sock), msg)} text=${JSON.stringify(rawText.slice(0, 60))}`);
  if (!isAllowed) return;

  if (isGroup && jid && !seenGroups.has(jid)) {
    seenGroups.add(jid);
    console.log("Grupo activo conectado: " + jid);
    if (!groupMetaByJid.has(jid)) {
      try {
        const meta = await sock.groupMetadata(jid);
        if (meta?.subject) {
          groupMetaByJid.set(jid, { id: meta.subject });
        }
      } catch {}
    }
  }

  const senderName = resolveKnownSenderName(msg);
  const participantJid = msg.key.participant || (!isGroup ? jid : "");
  if (isGroup && jid && participantJid && !msg.key.fromMe) {
    let dir = groupMemberJidsByGroup.get(jid);
    if (!dir) {
      dir = new Map<string, string>();
      groupMemberJidsByGroup.set(jid, dir);
    }
    const addAlias = (alias: string) => {
      const clean = alias.trim().toLowerCase();
      if (!isSafeMentionNameAlias(clean)) return;
      if (dir!.get(clean) !== participantJid) {
        dir!.set(clean, participantJid);
        changedDir = true;
      }
    };
    let changedDir = false;
    addAlias(senderName);
    const firstWord = senderName.split(/\s+/)[0] || "";
    if (firstWord.length >= 3) addAlias(firstWord);
    if (senderName.toLowerCase().includes("mauricio")) addAlias("maruco");
    if (senderName.toLowerCase() === "luis") addAlias("luismi");
    if (changedDir) saveGroupMemberDirectory();
  }
  if (jid && rawText && !msg.key.fromMe) {
    appendChatHistory(jid, senderName, rawText, msg.key.id || undefined);
    if (isGroup && participantJid && msg.key.id && isAttendanceMonitoredGroup(jid)) {
      recordGroupMessage({
        groupJid: jid,
        messageId: msg.key.id,
        participantJid,
        text: rawText,
        timestampMs: messageTimestampMs(msg),
      });
    }
  }

  const ids = botIdentities(sock);
  const mentioned = isMentioned(ids, msg);
  const repliedToBot = isRepliedToBot(ids, msg, botSentMessageIds);
  if (isGroup && !mentioned && !repliedToBot) return;
  // Si el mensaje viene del propio número del bot (fromMe), solo responder si se mencionó explícitamente al bot
  if (msg.key.fromMe && !mentioned) return;

  console.log(`[Bot] Procesando ${mentioned ? "mención" : "reply"} en ${jid} (fromMe=${Boolean(msg.key.fromMe)}, sender=${senderName}): "${rawText.slice(0, 80)}"`);

  const voicePrompt = extractVoicePrompt(rawText);
  if (voicePrompt !== null) {
    await enqueueCommand(`/v (${senderName})`, () => replyVoice(sock, msg, voicePrompt));
    return;
  }

  const calMatch = rawText
    .replace(/@[\w.-]+/g, " ")
    .trim()
    .match(/^\/calendario(?:\s+(aqui|aquí))?$/i);
  if (calMatch && (senderName === "Luis" || msg.key.fromMe)) {
    const sendHere = Boolean(calMatch[1]);
    await enqueueCommand(`/calendario (${senderName})`, async () => {
      const wantsAudio = wantsConversationalAudio(question);
  if (!canReactOnly) {
    await sock.sendPresenceUpdate(wantsAudio ? "recording" : "composing", jid);
  }
      try {
        const res = await sendMonthlyCalendarNow({
          sock,
          communityName:
            process.env.MONTHLY_CALENDAR_COMMUNITY_NAME?.trim() || DEFAULT_COMMUNITY_NAME,
          overrideGroupJid: sendHere
            ? jid
            : process.env.MONTHLY_CALENDAR_GROUP_JID?.trim() || undefined,
          calendarUrl: process.env.MONTHLY_CALENDAR_URL?.trim() || DEFAULT_CALENDAR_URL,
        });
        if (!sendHere) {
          await sock.sendMessage(
            jid,
            {
              text: `📅 Calendario (${res.filename}) enviado al grupo de avisos "${res.targetSubject}".`,
            },
            { quoted: msg },
          );
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        await sock.sendMessage(jid, { text: `⚠️ Error al capturar calendario: ${text}` }, { quoted: msg });
      } finally {
        await sock.sendPresenceUpdate("paused", jid);
      }
    });
    return;
  }

  const rolePrompt = extractRolePrompt(rawText);
  if (rolePrompt !== null) {
    await enqueueCommand(`/r (${senderName})`, () => reply(sock, msg, rolePrompt));
    return;
  }

  const hasImage = Boolean(extractImageTarget(msg));
  const basePrompt =
    extractConversationalPrompt(rawText) ||
    (hasImage ? "Analiza esta imagen y dime qué contiene o qué dice." : "Hola");
  const quotedText = extractQuotedText(msg);
  const chatPrompt = quotedText
    ? repliedToBot
      ? `[${senderName} está haciendo reply directamente a TU mensaje anterior que decía: "${quotedText}"]\n${basePrompt}`
      : `[${senderName} está citando un mensaje que decía: "${quotedText}"]\n${basePrompt}`
    : basePrompt;
  const allowReactOnly = Boolean(repliedToBot && !mentioned);
  if (jid) {
    if (wantsConversationalAudio(chatPrompt)) {
      await enqueueCommand(`audio (${senderName})`, () =>
        replyConversational(sock, msg, jid, senderName, chatPrompt, false),
      );
    } else {
      await enqueueCommand(`chat (${senderName})`, () =>
        replyConversational(sock, msg, jid, senderName, chatPrompt, allowReactOnly),
      );
    }
  }
}

let reconnectDelayMs = 2000;
let attendanceSchedulerStarted = false;
let activeAttendanceStore: AttendanceDispatchStore | null = null;

async function handlePollUpdate(sock: WASocket, msg: proto.IWebMessageInfo) {
  const pollUpdate = msg.message?.pollUpdateMessage;
  if (!pollUpdate?.pollCreationMessageKey?.id || !pollUpdate.vote || !activeAttendanceStore) return;
  const pollMsgId = pollUpdate.pollCreationMessageKey.id;
  const entry = activeAttendanceStore.findByMessageId(pollMsgId);
  if (!entry || !entry.pollEncKeyBase64 || !entry.pollOptions?.length) return;

  const voterJid = msg.key.participant || msg.key.remoteJid || "";
  if (!voterJid) return;
  const pollEncKey = Buffer.from(entry.pollEncKeyBase64, "base64");
  const candidates = [
    entry.pollCreatorJid,
    sock.user?.id ? jidNormalizedUser(sock.user.id) : "",
    (sock.user as { lid?: string } | undefined)?.lid
      ? jidNormalizedUser((sock.user as { lid?: string }).lid!)
      : "",
  ].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);

  let voteMsg: proto.Message.IPollVoteMessage | null = null;
  for (const pollCreatorJid of candidates) {
    try {
      voteMsg = decryptPollVote(pollUpdate.vote, {
        pollEncKey,
        pollCreatorJid,
        pollMsgId,
        voterJid: jidNormalizedUser(voterJid),
      });
      break;
    } catch {}
  }
  if (!voteMsg) return;

  const hashToOption = new Map<string, string>();
  for (const opt of entry.pollOptions) {
    hashToOption.set(createHash("sha256").update(opt).digest("hex"), opt);
  }
  const selected = (voteMsg.selectedOptions || [])
    .map((buf) => hashToOption.get(Buffer.from(buf).toString("hex")))
    .filter((v): v is string => Boolean(v));

  if (activeAttendanceStore.recordPollVote(pollMsgId, voterJid, selected)) {
    console.log(
      `[Asistencia] Voto en ${entry.eventTitle} (${entry.dateIso}): ${voterJid} -> [${selected.join(", ")}]`,
    );
    void activeAttendanceStore.persistToQdrant(
      process.env.QDRANT_URL?.trim() || "http://qdrant:6333",
    );
  }
}

function decryptEventResponse(
  encResp: proto.Message.IEncEventResponseMessage,
  opts: { eventCreatorJid: string; eventMsgId: string; eventEncKey: Uint8Array; responderJid: string },
): proto.Message.IEventResponseMessage {
  const sign = Buffer.concat([
    Buffer.from(opts.eventMsgId),
    Buffer.from(opts.eventCreatorJid),
    Buffer.from(opts.responderJid),
    Buffer.from("Event Response"),
    new Uint8Array([1]),
  ]);
  const key0 = hmacSign(opts.eventEncKey, new Uint8Array(32), "sha256");
  const decKey = hmacSign(sign, key0, "sha256");
  const aad = Buffer.from(`${opts.eventMsgId}\u0000${opts.responderJid}`);
  const decrypted = aesDecryptGCM(encResp.encPayload!, decKey, encResp.encIv!, aad);
  return waProto.Message.EventResponseMessage.decode(decrypted);
}

async function handleEventResponseUpdate(sock: WASocket, msg: proto.IWebMessageInfo) {
  const encResp = msg.message?.encEventResponseMessage;
  if (
    !encResp?.eventCreationMessageKey?.id ||
    !encResp.encPayload ||
    !encResp.encIv ||
    !activeAttendanceStore
  ) {
    return;
  }
  const eventMsgId = encResp.eventCreationMessageKey.id;
  const entry = activeAttendanceStore.findByMessageId(eventMsgId);
  if (!entry || !entry.pollEncKeyBase64) return;

  const responderJid = msg.key.participant || msg.key.remoteJid || "";
  if (!responderJid) return;
  const responderNorm = normalizeUserKey(responderJid);
  if (botIdentities(sock).some((b) => normalizeUserKey(b) === responderNorm)) return;

  const eventEncKey = Buffer.from(entry.pollEncKeyBase64, "base64");
  const candidates = [
    entry.pollCreatorJid,
    sock.user?.id ? jidNormalizedUser(sock.user.id) : "",
    (sock.user as { lid?: string } | undefined)?.lid
      ? jidNormalizedUser((sock.user as { lid?: string }).lid!)
      : "",
  ].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);

  let decoded: proto.Message.IEventResponseMessage | null = null;
  for (const eventCreatorJid of candidates) {
    try {
      decoded = decryptEventResponse(encResp, {
        eventEncKey,
        eventCreatorJid,
        eventMsgId,
        responderJid: jidNormalizedUser(responderJid),
      });
      break;
    } catch {}
  }
  if (!decoded) return;

  const respType = decoded.response ?? 0;
  const label =
    respType === 1
      ? "GOING"
      : respType === 2
        ? "NOT_GOING"
        : respType === 3
          ? "MAYBE"
          : "";
  const selected = label ? [label] : [];
  if (activeAttendanceStore.recordPollVote(eventMsgId, responderJid, selected)) {
    console.log(
      `[Asistencia] RSVP en ${entry.eventTitle} (${entry.dateIso}): ${responderJid} -> [${selected.join(", ")}]`,
    );
    void activeAttendanceStore.persistToQdrant(
      process.env.QDRANT_URL?.trim() || "http://qdrant:6333",
    );
  }
}

async function start() {
  if (!CHRONICLER_API_TOKEN) {
    throw new Error("Falta CHRONICLER_API_TOKEN");
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version: [number, number, number] | undefined;
  try {
    const waLatest = await fetchLatestWaWebVersion({});
    if (waLatest?.version) {
      version = waLatest.version;
    } else {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    }
  } catch {
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }
  }

  const msgRetryCounterCache = (() => {
    const store = new Map<string, unknown>();
    return {
      get: <T,>(key: string) => store.get(key) as T | undefined,
      set: <T,>(key: string, value: T) => {
        store.set(key, value);
        if (store.size > 2000) {
          const first = store.keys().next().value;
          if (first) store.delete(first);
        }
      },
      del: (key: string) => {
        store.delete(key);
      },
      flushAll: () => {
        store.clear();
      },
    };
  })();

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    fireInitQueries: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: true,
    keepAliveIntervalMs: 25_000,
    defaultQueryTimeoutMs: 30_000,
    msgRetryCounterCache,
    ...(version ? { version } : {}),
  });

  const gracefulShutdown = (signal: string) => {
    console.log(`[Gateway] Recibido ${signal}; cerrando sesión de WhatsApp limpiamente...`);
    try {
      sock.end(undefined);
    } catch {}
    setTimeout(() => process.exit(0), 1000);
  };
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

  sock.ws.on("CB:message", (node: { attrs?: Record<string, string> }) => {
    console.log(`[RAW-WS] from=${node?.attrs?.from} participant=${node?.attrs?.participant} id=${node?.attrs?.id}`);
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      void (async () => {
        console.log("Escanea el QR con el WhatsApp del numero dedicado al bot:");
        try {
          await QRCode.toFile(QR_IMAGE_PATH, qr, { width: 480, margin: 2 });
          console.log("QR guardado en: " + QR_IMAGE_PATH);
          console.log(
            "Abre esa imagen en el Escritorio y escaneala (Dispositivos vinculados).",
          );
        } catch (err) {
          console.error("No pude guardar PNG del QR:", err);
        }
        qrcode.generate(qr, { small: true });
      })();
    }
    if (connection === "close") {
      activeSocket = null;
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      if (loggedOut) {
        console.error(
          "Sesion cerrada (logged out). Borra auth y vuelve a escanear.",
        );
        return;
      }
      const wait = Math.min(reconnectDelayMs, 60_000);
      console.log("Conexion cerrada (" + (lastDisconnect?.error?.message || code || "unknown") + "); reintento en " + wait + " ms");
      reconnectDelayMs *= 2;
      setTimeout(() => start(), wait);
    } else if (connection === "open") {
      reconnectDelayMs = 2000;
      activeSocket = sock;
      const botUser = sock.user as { id?: string; lid?: string } | undefined;
      if (botUser?.lid) {
        resolvedBotLid = botUser.lid;
      } else if (botUser?.id) {
        const botNum = botUser.id.split(":")[0].split("@")[0].replace(/\D/g, "");
        if (botNum) {
          void sock.onWhatsApp(botNum).then((info) => {
            const lid = (info?.[0] as { lid?: string } | undefined)?.lid;
            if (lid) {
              resolvedBotLid = lid;
              console.log("[Bot] LID resuelto:", resolvedBotLid);
            }
          }).catch(() => {});
        }
      }
      const ids = botIdentities(sock).join(", ");
      console.log("WhatsApp Chronicler conectado (" + ids + ") [requiere @mencion + /r] -> API " + CHRONICLER_API_URL);
      void sock.uploadPreKeysToServerIfRequired?.().catch(() => {});
      void (async () => {
        for (const [key, name] of Array.from(knownUsersByKey.entries())) {
          const num = key.replace(/\D/g, "");
          if (!num || num.length < 10) continue;
          try {
            const info = await sock.onWhatsApp(num);
            for (const row of info || []) {
              if (row?.jid) knownUsersByKey.set(normalizeUserKey(row.jid), name);
              const lid = (row as { lid?: string })?.lid;
              if (lid) knownUsersByKey.set(normalizeUserKey(lid), name);
            }
          } catch {}
        }
        console.log("[Users] Usuarios conocidos resueltos:", knownUsersByKey.size);
      })();
      if (ALLOW_DM && resolvedAllowedDmSet.size > 0) {
        void (async () => {
          for (const rawEntry of Array.from(resolvedAllowedDmSet)) {
            const num = rawEntry.split(":")[0].split("@")[0].replace(/\D/g, "");
            if (!num) continue;
            try {
              const info = await sock.onWhatsApp(num);
              for (const row of info || []) {
                if (row?.jid) resolvedAllowedDmSet.add(row.jid.toLowerCase());
                const lid = (row as { lid?: string })?.lid;
                if (lid) resolvedAllowedDmSet.add(lid.toLowerCase());
              }
            } catch {}
          }
          console.log("[DM] Lista blanca resuelta:", Array.from(resolvedAllowedDmSet).join(", "));
        })();
      }
      void (async () => {
        try {
          const groups = await sock.groupFetchAllParticipating();
          const allParticipantJids = new Set<string>();
          for (const g of Object.values(groups)) {
            console.log("[Groups] " + g.id + " | " + g.subject);
            let dir = groupMemberJidsByGroup.get(g.id);
            if (!dir) {
              dir = new Map<string, string>();
              groupMemberJidsByGroup.set(g.id, dir);
            }
            for (const p of g.participants || []) {
              if (p.id) allParticipantJids.add(p.id);
              const rawP = p as unknown as { id?: string; lid?: string; phoneNumber?: string; notify?: string };
              const targetJid = rawP.id || rawP.lid || rawP.phoneNumber;
              if (!targetJid) continue;
              const candidates = [rawP.id, rawP.lid, rawP.phoneNumber]
                .map((c) => normalizeUserKey(c))
                .filter(Boolean);
              for (const k of candidates) {
                const known = knownUsersByKey.get(k);
                if (known) {
                  dir.set(known.toLowerCase(), targetJid);
                  const first = known.split(/\s+/)[0]?.toLowerCase() || "";
                  if (isSafeMentionNameAlias(first)) dir.set(first, targetJid);
                  if (known.toLowerCase() === "luis") dir.set("luismi", targetJid);
                  if (known.toLowerCase().includes("mauricio")) dir.set("maruco", targetJid);
                }
              }
              if (rawP.notify && rawP.notify.trim().length >= 3) {
                dir.set(rawP.notify.trim().toLowerCase(), targetJid);
              }
            }
          }
          const jidList = Array.from(allParticipantJids);
          const assertFn = (sock as unknown as { assertSessions?: (jids: string[], force: boolean) => Promise<boolean> }).assertSessions;
          if (assertFn && jidList.length > 0) {
            for (let i = 0; i < jidList.length; i += 50) {
              await assertFn(jidList.slice(i, i + 50), false).catch(() => false);
            }
            console.log(`[Signal] Sesiones verificadas para ${jidList.length} participantes.`);
          }
          saveGroupMemberDirectory();
        } catch (err) {
          console.warn("[Groups] Error:", err);
        }
      })();
      if (FAMILY_GROUP_JID) {
        console.log("Grupo familiar filtrado: " + FAMILY_GROUP_JID);
      } else {
        console.log("Grupo familiar sin filtro fijo (responde a @mencion + /r en cualquier grupo).");
      }

      if (!attendanceSchedulerStarted) {
        attendanceSchedulerStarted = true;
        const campaigns = loadCampaignConfigs();
        const rawUserId = sock.user?.id?.replace(/:\d+@/, "@") || "";
        const notifyJid = GM_NOTIFY_JID || rawUserId;
        const scheduler = startDailyAttendanceScheduler({
          rtdbBaseUrl: FIREBASE_RTDB_URL,
          firebaseAuthToken: FIREBASE_AUTH_TOKEN,
          storePath: ATTENDANCE_STORE_PATH,
          qdrantUrl: process.env.QDRANT_URL?.trim() || "http://qdrant:6333",
          campaigns,
          gmNotifyJid: notifyJid,
          getSocket: () => activeSocket,
        });
        activeAttendanceStore = scheduler.store;
        console.log(
          `[Asistencia] Scheduler diario activo (${campaigns.length} campaña(s), store: ${ATTENDANCE_STORE_PATH}, RTDB: ${FIREBASE_RTDB_URL})`,
        );

        const monthlyCommunity =
          process.env.MONTHLY_CALENDAR_COMMUNITY_NAME?.trim() || DEFAULT_COMMUNITY_NAME;
        const monthlyOverrideJid = process.env.MONTHLY_CALENDAR_GROUP_JID?.trim() || "";
        const monthlyStorePath = resolve(AUTH_DIR, "..", "monthly-calendar-dispatch.json");
        startMonthlyCalendarScheduler({
          getSocket: () => activeSocket,
          storePath: monthlyStorePath,
          communityName: monthlyCommunity,
          overrideGroupJid: monthlyOverrideJid || undefined,
          calendarUrl: process.env.MONTHLY_CALENDAR_URL?.trim() || DEFAULT_CALENDAR_URL,
          sendTime: process.env.MONTHLY_CALENDAR_SEND_TIME?.trim() || "10:00",
          timezone: "America/Mexico_City",
          gmNotifyJid: notifyJid,
        });
        void findCommunityAnnouncementJid(sock, monthlyCommunity)
          .then((found) => {
            if (found) {
              console.log(
                `[CalendarioMensual] Grupo de avisos detectado: "${found.subject}" (${found.jid})`,
              );
            } else {
              console.warn(
                `[CalendarioMensual] Aún no se detecta el grupo de avisos de "${monthlyCommunity}"`,
              );
            }
          })
          .catch(() => {});
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    console.log(`[UPSERT] type=${type} count=${messages.length}`);
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.message?.pollUpdateMessage) {
        await handlePollUpdate(sock, msg);
      }
      if (msg.message?.encEventResponseMessage) {
        await handleEventResponseUpdate(sock, msg);
      }
      void processMessage(sock, msg).catch((err) => {
        console.error("[Gateway] Error procesando mensaje:", err instanceof Error ? err.message : err);
      });
    }
  });
}

process.on("unhandledRejection", (reason) => {
  console.error("[Gateway] Unhandled rejection:", reason instanceof Error ? reason.message : reason);
});

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
