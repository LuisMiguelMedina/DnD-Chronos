import { areJidsSameUser, type proto } from "@whiskeysockets/baileys";

/** Desenvuelve wrappers ephemeral / viewOnce de WhatsApp. */
export function unwrapMessage(
  content: proto.IMessage | null | undefined,
): proto.IMessage | null | undefined {
  if (!content) return null;
  if (content.ephemeralMessage?.message) {
    return unwrapMessage(content.ephemeralMessage.message);
  }
  if (content.viewOnceMessage?.message) {
    return unwrapMessage(content.viewOnceMessage.message);
  }
  if (content.viewOnceMessageV2?.message) {
    return unwrapMessage(content.viewOnceMessageV2.message);
  }
  if (content.documentWithCaptionMessage?.message) {
    return unwrapMessage(content.documentWithCaptionMessage.message);
  }
  return content;
}

/** Texto visible del mensaje (grupos suelen usar extendedTextMessage o wrappers efimeros). */
export function messageText(msg: proto.IWebMessageInfo): string {
  const content = unwrapMessage(msg.message);
  if (!content) return "";
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    ""
  );
}

/** ContextInfo del mensaje (menciones y citas). */
export function messageContextInfo(
  msg: proto.IWebMessageInfo,
): proto.IContextInfo | null | undefined {
  const content = unwrapMessage(msg.message);
  if (!content) return null;
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    null
  );
}

/**
 * Mencion explicita con @ al numero del bot.
 */
export function isMentioned(
  botUserIds: string | Array<string | undefined> | undefined,
  msg: proto.IWebMessageInfo,
): boolean {
  const rawList = Array.isArray(botUserIds) ? botUserIds : [botUserIds];
  const ids = rawList.filter((x): x is string => Boolean(x && x.trim()));
  if (ids.length === 0) return false;

  const ctx = messageContextInfo(msg);
  const mentionedJid = ctx?.mentionedJid || [];
  for (const botId of ids) {
    if (mentionedJid.some((jid) => areJidsSameUser(botId, jid))) {
      return true;
    }
  }

  const text = messageText(msg).toLowerCase();
  if (text.includes("@nous z") || text.includes("@nous")) {
    return true;
  }
  for (const botId of ids) {
    const userPart = botId.split(":")[0].split("@")[0].toLowerCase();
    if (userPart && text.includes(`@${userPart}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Detecta si el mensaje es un reply/cita directa a un mensaje del bot.
 */
export function isRepliedToBot(
  botUserIds: string | Array<string | undefined> | undefined,
  msg: proto.IWebMessageInfo,
  botSentMessageIds?: ReadonlySet<string>,
): boolean {
  const ctx = messageContextInfo(msg);
  if (!ctx) return false;
  if (ctx.stanzaId && botSentMessageIds?.has(ctx.stanzaId)) {
    return true;
  }
  const participant = ctx.participant;
  if (!participant) return false;
  const rawList = Array.isArray(botUserIds) ? botUserIds : [botUserIds];
  const ids = rawList.filter((x): x is string => Boolean(x && x.trim()));
  return ids.some((botId) => areJidsSameUser(botId, participant));
}

/** Extrae el texto del mensaje citado (reply) si existe. */
export function extractQuotedText(msg: proto.IWebMessageInfo): string {
  const ctx = messageContextInfo(msg);
  const quoted = unwrapMessage(ctx?.quotedMessage);
  if (!quoted) return "";
  const raw =
    quoted.conversation ||
    quoted.extendedTextMessage?.text ||
    quoted.imageMessage?.caption ||
    quoted.videoMessage?.caption ||
    "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 240);
}

export function allowGroupChat(
  jid: string | null | undefined,
  allowedGroupJid: string,
): boolean {
  if (!jid || !jid.endsWith("@g.us")) return false;
  const allowed = allowedGroupJid.trim();
  if (!allowed) return true;
  const list = allowed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes(jid);
}

export function allowChat(
  jid: string | null | undefined,
  allowedGroupJid: string,
  allowDirectMessages = false,
  allowedDmJids = "",
): boolean {
  if (!jid || jid === "status@broadcast") return false;
  if (jid.endsWith("@g.us")) {
    return allowGroupChat(jid, allowedGroupJid);
  }
  if (allowDirectMessages && (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid"))) {
    const dmList = allowedDmJids
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (dmList.length === 0) return true;
    const jidLower = jid.toLowerCase();
    const userPart = jidLower.split(":")[0].split("@")[0];
    return dmList.some((allowed) => {
      const allowedUser = allowed.split(":")[0].split("@")[0];
      return allowed === jidLower || (allowedUser && allowedUser === userPart);
    });
  }
  return false;
}

/**
 * Quita marcadores @... y exige el comando /r (o /rol como alias) en cualquier posicion:
 * "@bot /r quien es Amanda" o "/r @bot audio quien es Amanda".
 * Si el mensaje no incluye /r (ni /rol), devuelve null para que el bot lo ignore en silencio.
 */
export function extractRolePrompt(text: string): string | null {
  const withoutMentions = text.replace(/@[\w.-]+/g, " ").replace(/\s+/g, " ").trim();
  const match = withoutMentions.match(/(?:^|\s)\/(?:r|rol)(?=$|[\s:,-]+)(.*)$/i);
  if (!match) return null;
  return match[1].replace(/^[\s:,-]+/, "").trim();
}

/**
 * Quita marcadores @... y exige el comando /v (o /voz) para responder con resumen escrito + nota de voz.
 */
export function extractVoicePrompt(text: string): string | null {
  const withoutMentions = text.replace(/@[\w.-]+/g, " ").replace(/\s+/g, " ").trim();
  const match = withoutMentions.match(/(?:^|\s)\/(?:v|voz)(?=$|[\s:,-]+)(.*)$/i);
  if (!match) return null;
  return match[1].replace(/^[\s:,-]+/, "").trim();
}

/** Alias de compatibilidad: extrae el prompt tras /r o cadena vacia si no tiene /r. */
export function promptFromMessage(text: string): string {
  return extractRolePrompt(text) ?? "";
}

/** Extrae el texto conversacional limpio quitando menciones @... para responder preguntas generales en grupos de eventos. */
export function extractConversationalPrompt(text: string): string {
  return text
    .replace(/@nous\s*z\b/gi, " ")
    .replace(/@[\w.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Detecta si el usuario está pidiendo una nota de voz o audio de forma conversacional. */
export function wantsConversationalAudio(text: string): boolean {
  const clean = foldForIntent(text);
  if (!clean) return false;
  return (
    /\b(manda\w*|envia\w*|haz\w*|genera\w*|graba\w*|responde\w*|contesta\w*|di(?:me|melo|nos|noslo|lo)?|lee(?:me|lo|nos)?|canta(?:me|lo|nos)?|cuent\w*|narra\w*|explica\w*|presum\w*|muestra\w*|ensena\w*|activa\w*|enciende\w*|pon(?:me|te|nos)?|saca\w*|suelta\w*|tira\w*|escuch\w*|oir\w*|oig\w*|quiero|usa\w*|utiliza\w*|emplea\w*|prueba\w*|proba\w*|puedes|habla\w*)\b[\s\S]*\b(audio|nota\s+de\s+voz|mensaje\s+de\s+voz|modulo\s+de\s+voz|skill\s+de\s+voz|habilidad\s+de\s+voz|herramienta\s+de\s+voz|funcion\s+de\s+voz|modo\s+(?:de\s+)?voz|(?:tu|la|esa)\s+voz|en\s+voz(?:\s+alta)?|con\s+voz|hablando|hablado)\b/.test(
      clean,
    ) ||
    /\b(en|por|por\s+medio\s+de|como|con)\s+(?:un|una|el|la|tu)?\s*(audio|nota\s+de\s+voz|mensaje\s+de\s+voz|voz)\b/.test(
      clean,
    ) ||
    /\b(habla(?:me|nos)|escucharte|oirte|hablar\s+con\s+voz)\b/.test(clean) ||
    /\bvoz\b[\s\S]*\b(usar\w*|utiliza\w*|prueba\w*|proba\w*|activa\w*|presum\w*|escuch\w*|oir\w*)\b/.test(
      clean,
    )
  );
}

function foldForIntent(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Detecta si el mensaje pregunta sobre reglas, mecánicas, conjuros, monstruos o manuales de D&D 2024/2025. */
export function wantsRulesSearch(text: string): boolean {
  const clean = foldForIntent(text);
  if (!clean) return false;
  return (
    /\b(regla\w*|mecanica\w*|como\s+funciona\w*|como\s+se\s+(?:usa|juega|tira|calcula|aplica|hace|resuelve)|aplica\s+(?:a|en|para)|se\s+puede|puedo\s+(?:usar|lanzar|hacer|atacar)|diferencia\s+(?:entre|con)\s+(?:2014|2024|5e|5\.5)|en\s+(?:2024|2014|5e|5\.5))\b/.test(
      clean,
    ) ||
    /\b(phb|dmg|mm|manual\s+del\s+jugador|dungeon\s+master|monster\s+manual|player'?s\s+handbook|glosario\s+de\s+reglas)\b/.test(
      clean,
    ) ||
    /\b(conjuro\w*|hechizo\w*|truco\w*|cantrip\w*|ranura\w*|dote\w*|feat\w*|trasfondo\w*|especie\w*|clase\w*|subclase\w*|maestria\w*|bastion\w*|tirada\w*|salvacion\w*|iniciativa|ventaja|desventaja|concentracion|reaccion|accion\s+adicional|bonus\s+action|cansancio|agotamiento|exhaustion|agarre|grapple|sigilo|ocultarse|descanso\s+(?:corto|largo)|resistencia|vulnerabilidad|inmunidad|velocidad|ca|clase\s+de\s+armadura|ac|dc|cd|pv|hp|puntos\s+de\s+golpe|iniciativa|jack\s+of\s+all|dispel|counterspell|aboleth|estadistica\w*|statblock\w*|bloque\s+de\s+estadisticas|objeto\s+magico|magico\w*)\b/.test(
      clean,
    )
  );
}

/** Detecta si el mensaje pregunta sobre la campaña BTTF, sesiones pasadas, lore, PNJs o la wiki. */
export function wantsWikiSearch(text: string): boolean {
  const clean = foldForIntent(text);
  if (!clean) return false;
  return (
    /\b(campana|bttf\w*|wiki|chronicler|vault|sesion\w*|capitulo\w*|resumen|lore|historia|cronica\w*|quien\s+es|quienes\s+son|que\s+paso\s+(?:en|con)|cuando\s+fuimos|donde\s+esta\w*|acuerdas\s+de|recuerdas\s+(?:a|de|cuando|que)|nuestro\s+(?:grupo|party|equipo)|en\s+la\s+partida\s+pasada)\b/.test(
      clean,
    ) ||
    /\b(aurora|amanda|clorinde|alerce|dorian|volkxus|freddy|kasumi|glenn|memokeeper|eones|bloodfallen|celsius|moonstone|arkham|el\s+alba|alba\s+roja|cielo\s+de\s+cristal|sable|valeria|kaelen|thalia)\b/.test(
      clean,
    )
  );
}

export interface ImageTarget {
  targetMsg: proto.IWebMessageInfo;
  mimeType: string;
}

/** Detecta una imagen directa en el mensaje o una imagen citada (reply). */
export function extractImageTarget(msg: proto.IWebMessageInfo): ImageTarget | null {
  const content = unwrapMessage(msg.message);
  if (content?.imageMessage) {
    return {
      targetMsg: msg,
      mimeType: content.imageMessage.mimetype || "image/jpeg",
    };
  }
  const ctx = messageContextInfo(msg);
  const quoted = unwrapMessage(ctx?.quotedMessage);
  if (quoted?.imageMessage) {
    return {
      targetMsg: {
        key: {
          remoteJid: msg.key.remoteJid,
          id: ctx?.stanzaId || undefined,
          participant: ctx?.participant || undefined,
        },
        message: ctx?.quotedMessage,
      } as proto.IWebMessageInfo,
      mimeType: quoted.imageMessage.mimetype || "image/jpeg",
    };
  }
  return null;
}

/** Palabras que no deben usarse como alias de mención por nombre (evita "Una" → contacto «Una Persona»). */
const MENTION_NAME_STOPWORDS = new Set([
  "una",
  "uno",
  "dos",
  "tres",
  "cuatro",
  "cinco",
  "seis",
  "siete",
  "ocho",
  "nueve",
  "diez",
  "las",
  "los",
  "les",
  "del",
  "con",
  "por",
  "para",
  "que",
  "son",
  "era",
  "fue",
  "hay",
  "vez",
  "ese",
  "esa",
  "eso",
  "otro",
  "otra",
  "todo",
  "toda",
  "como",
  "pero",
  "mas",
  "más",
  "sin",
  "sus",
  "the",
  "and",
  "for",
]);

export function isSafeMentionNameAlias(alias: string): boolean {
  const clean = alias.trim().toLowerCase();
  if (clean.length < 3) return false;
  return !MENTION_NAME_STOPWORDS.has(clean);
}

/** Quita alias guardados que disparan menciones espurias. Devuelve true si hubo cambios. */
export function sanitizeMentionNameAliasMap(map: Map<string, string>): boolean {
  let changed = false;
  for (const key of [...map.keys()]) {
    if (!isSafeMentionNameAlias(key)) {
      map.delete(key);
      changed = true;
    }
  }
  return changed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Convierte menciones o referencias por nombre/apodo en el texto a `@<jidUser>`
 * y devuelve el arreglo `mentions` para que WhatsApp notifique y resalte a la persona.
 */
export function applyWhatsAppMentions(
  text: string,
  nameToJid: ReadonlyMap<string, string>,
): { text: string; mentions: string[] } {
  if (!text || nameToJid.size === 0) {
    return { text, mentions: [] };
  }

  const entries = Array.from(nameToJid.entries())
    .map(([name, jid]) => ({ name: name.trim(), jid: jid.trim() }))
    .filter(
      (e) =>
        e.name.length >= 3 && e.jid.includes("@") && isSafeMentionNameAlias(e.name),
    )
    .sort((a, b) => b.name.length - a.name.length);

  if (entries.length === 0) {
    return { text, mentions: [] };
  }

  let updated = text;
  const mentionsSet = new Set<string>();

  for (const { name, jid } of entries) {
    const userPart = jid.split(":")[0].split("@")[0];
    if (!userPart) continue;
    const normName = stripDiacritics(name);
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_/@])@?${escapeRegExp(normName)}(?![\\p{L}\\p{N}_])`,
      "giu",
    );
    const normUpdated = stripDiacritics(updated);
    const matches = Array.from(normUpdated.matchAll(pattern));
    if (matches.length === 0) continue;

    // Reemplazar de atrás hacia adelante usando los índices exactos sobre `updated`
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      const m = matches[i];
      if (m.index == null) continue;
      const start = m.index;
      const end = start + m[0].length;
      updated = `${updated.slice(0, start)}@${userPart}${updated.slice(end)}`;
      mentionsSet.add(jid);
    }
  }

  return { text: updated, mentions: Array.from(mentionsSet) };
}

/**
 * Convierte Markdown estándar a formato nativo de WhatsApp y compacta
 * espacios en blanco entre elementos de lista para evitar mensajes excesivamente largos.
 */
export function formatForWhatsApp(text: string): string {
  if (!text) return "";
  let out = text.replace(/\r\n/g, "\n");
  // Enlaces Markdown [texto](url) -> texto (url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)");
  // Encabezados Markdown (# Título) -> *Título*
  out = out.replace(/^#{1,6}\s+(.+?)\s*$/gm, (_, title: string) => {
    const clean = title.replace(/^\*+|\*+$/g, "").trim();
    return `*${clean}*`;
  });
  // Negritas Markdown (**texto** o __texto__) -> *texto*
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "*$1*");
  out = out.replace(/__([^_\n]+?)__/g, "*$1*");
  // Viñetas Markdown (- item / * item) -> • item
  out = out.replace(/^[ \t]*[-*]\s+/gm, "• ");
  // Compactar líneas en blanco entre elementos de lista (• o numerados 1.)
  out = out.replace(
    /(^(?:•|\d+\.)\s+[^\n]+)\n{2,}(?=(?:•|\d+\.)\s+)/gm,
    "$1\n",
  );
  // Limitar saltos múltiples a máximo 1 línea en blanco
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}