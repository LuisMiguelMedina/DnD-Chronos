import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Carga el archivo obligatorio de personalidad (`nous-persona.md`).
 * Lanza un error explícito si falta para impedir que el bot opere sin su personalidad.
 */
export function loadMandatoryPersona(): string {
  const candidates = [
    resolve(MODULE_DIR, "nous-persona.md"),
    resolve(process.cwd(), "src", "nous-persona.md"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf-8").trim();
      if (content) return content;
    }
  }
  throw new Error(
    `Falta el archivo obligatorio de personalidad: ${candidates.join(" o ")}`,
  );
}

export type AskMode = "preguntar" | "detallado" | "audio" | "voz";

export interface AskResult {
  mode: AskMode;
  text: string;
  chunks: string[];
  source_count: number;
  audio_base64?: string | null;
  audio_mime?: string | null;
}

export async function askChronicler(
  baseUrl: string,
  token: string,
  query: string,
  mode: AskMode,
  timeoutMs = 240_000,
): Promise<AskResult> {
  const url = baseUrl.replace(/\/$/, "") + "/v1/ask";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, mode }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await response.json()) as {
    detail?: string | Array<{ msg?: string }>;
  } & Partial<AskResult>;
  if (!response.ok) {
    let detail = response.statusText;
    if (typeof body.detail === "string") {
      detail = body.detail;
    } else if (Array.isArray(body.detail)) {
      detail = body.detail.map((d) => d.msg).filter(Boolean).join("; ") || detail;
    }
    throw new Error(detail);
  }
  return body as AskResult;
}

export interface TtsResult {
  audio_base64: string;
  audio_mime: string;
}

export async function synthesizeTts(
  baseUrl: string,
  token: string,
  text: string,
): Promise<TtsResult> {
  const target = new URL(baseUrl.replace(/\/$/, "") + "/v1/tts");
  const payload = JSON.stringify({ text });
  const transport = target.protocol === "https:" ? https : http;

  return await new Promise<TtsResult>((resolve, reject) => {
    const req = transport.request(
      target,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 0,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf-8");
          let body: { detail?: string | Array<{ msg?: string }> } & Partial<TtsResult> = {};
          try {
            body = JSON.parse(raw) as typeof body;
          } catch {}
          const status = res.statusCode ?? 500;
          if (status < 200 || status >= 300) {
            let detail = res.statusMessage || `HTTP ${status}`;
            if (typeof body.detail === "string") {
              detail = body.detail;
            } else if (Array.isArray(body.detail)) {
              detail = body.detail.map((d) => d.msg).filter(Boolean).join("; ") || detail;
            }
            reject(new Error(detail));
            return;
          }
          resolve(body as TtsResult);
        });
      },
    );
    req.setTimeout(0);
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

export function parseMode(prompt: string): { mode: AskMode; query: string } {
  const cleaned = prompt.trim().replace(/^\/+/, "").trim();
  const match = cleaned.match(/^(audio|voz|detallado|detalle|preguntar)(?:[\s:,-]+)(.+)$/i);
  if (match) {
    const keyword = match[1].toLowerCase();
    const rest = match[2].trim();
    if (keyword === "audio" || keyword === "voz") {
      return { mode: "audio", query: rest };
    }
    if (keyword === "detallado" || keyword === "detalle") {
      return { mode: "detallado", query: rest };
    }
    return { mode: "preguntar", query: rest };
  }
  return { mode: "preguntar", query: cleaned };
}

export interface ChatHistoryEntry {
  sender: string;
  text: string;
  time: string;
}

export interface RuleSearchHit {
  book: string;
  chapter: string;
  page_num: number;
  excerpt: string;
}

export async function searchRules2024(
  baseUrl: string,
  token: string,
  query: string,
  limit = 4,
): Promise<RuleSearchHit[]> {
  const url = baseUrl.replace(/\/$/, "") + "/v1/rules/search";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, limit }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return [];
  const body = (await response.json()) as { hits?: RuleSearchHit[] };
  return Array.isArray(body.hits) ? body.hits : [];
}

export interface VaultSearchHit {
  relative_path: string;
  title: string;
  excerpt: string;
}

export async function searchVaultWiki(
  baseUrl: string,
  token: string,
  query: string,
  limit = 4,
): Promise<VaultSearchHit[]> {
  const url = baseUrl.replace(/\/$/, "") + "/v1/vault/search";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, limit }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return [];
  const body = (await response.json()) as { hits?: VaultSearchHit[] };
  return Array.isArray(body.hits) ? body.hits : [];
}

export interface ImageAttachment {
  mimeType: string;
  dataBase64: string;
}

export interface FriendlyChatParams {
  apiKey: string;
  model?: string;
  groupName?: string;
  history: ChatHistoryEntry[];
  recalledMemories?: ChatHistoryEntry[];
  rulesHits?: RuleSearchHit[];
  vaultHits?: VaultSearchHit[];
  images?: ImageAttachment[];
  userName: string;
  question: string;
  wantsAudio?: boolean;
  allowReactOnly?: boolean;
  timeoutMs?: number;
}

export async function askFriendlyChat(params: FriendlyChatParams): Promise<string> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new Error("No hay GEMINI_API_KEY configurada para respuestas conversacionales.");
  }
  const model = (params.model || "gemini-2.5-flash").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const recentSet = new Set(params.history.map((h) => `${h.sender}:${h.text}`));
  const uniqueMemories = (params.recalledMemories || []).filter(
    (m) => !recentSet.has(`${m.sender}:${m.text}`),
  );
  const memoryBlock = uniqueMemories
    .map((m) => `[${m.time}] ${m.sender}: ${m.text}`)
    .join("\n");

  const transcript = params.history
    .map((h) => `[${h.time}] ${h.sender}: ${h.text}`)
    .join("\n");

  const basePersona = loadMandatoryPersona();
  const systemInstruction = `${basePersona}

## Contexto y tus 3 índices separados
- Tienes 3 índices completamente separados y solo se consultan cuando corresponde:
  1. **Memoria del grupo (Qdrant wa_mem_<groupJid>)**: recuerdos a largo plazo de este chat de WhatsApp y mensajes recientes, para acuerdos, horarios, chistes o contexto de la conversación.
  2. **Wiki de campaña BTTF (Qdrant chronicler-vault, vía /v1/vault/search)**: notas, sesiones, PNJs, lugares y lore de la campaña. Solo se consulta cuando preguntan por la campaña.
  3. **Manuales oficiales D&D 2024/2025 (SQLite FTS5 dnd_2024_rules.db, vía /v1/rules/search)**: texto OCR de PHB 2024, DMG 2024 y MM 2025. Solo se consulta cuando preguntan por reglas, conjuros, monstruos o mecánicas.
- Nunca mezcles los manuales oficiales con la wiki de campaña ni con el cotorreo del chat; si algún bloque de contexto llega vacío o no aplica a lo que están platicando, ignóralo por completo.
- Sabes que el admin del grupo (y usuario de pruebas) se llama Luis (su número es +52 988 967 2267).
- Si te preguntan algo específico del chat que no aparece en tu memoria ni en el historial reciente, dilo con honestidad sin inventar.
- Nota técnica 2024: Jack of All Trades (Bardo, PHB 2024 cap. 3) ahora solo aplica a pruebas de característica que usen una competencia de habilidad (skill proficiency) que no tengas, por lo que en 2024 ya NO aplica a Iniciativa ni a Dispel Magic/Counterspell (en 2014 sí aplicaba a ambos).
- Sí tienes módulo de voz (TTS) para responder en audio cuando te lo piden. Si en el contexto aparece [MODO AUDIO ACTIVO], tu respuesta se enviará como nota de voz hablada: nunca digas que no puedes mandar audio, escribe como hablas en voz alta, sin asteriscos, sin negritas, sin listas y sin emojis.${
    params.allowReactOnly
      ? `\n- En este caso te hicieron reply sin @mención: si el mensaje del usuario NO incentiva interacción (por ejemplo solo dijo "xd", "jaja", "ok", "va" o cerró la plática), responde ÚNICAMENTE con \`[REACT:<emoji>]\` usando un solo emoji adecuado para dejar el tono sin mandar mensaje escrito. Si hay cualquier pregunta, comentario con sustancia o pie a seguir platicando, responde por escrito normalmente.`
      : ""
  }`;

  const rulesBlock = (params.rulesHits || [])
    .map(
      (r) =>
        `[${r.book}${r.chapter ? ` | ${r.chapter}` : ""} | p. ${r.page_num}]\n${r.excerpt}`,
    )
    .join("\n\n");

  const vaultBlock = (params.vaultHits || [])
    .map((v) => `[Wiki: ${v.title}]\n${v.excerpt}`)
    .join("\n\n");

  const userContent = [
    params.groupName ? `Grupo: ${params.groupName}` : "",
    params.wantsAudio
      ? "[MODO AUDIO ACTIVO]: Esta respuesta se enviará automáticamente como nota de voz usando tu módulo de voz TTS. Responde sabiendo que te van a escuchar hablando en audio (sin formato markdown, sin listas, sin asteriscos ni emojis, y sin decir que no puedes mandar audios)."
      : "",
    vaultBlock
      ? `[Índice 2: Wiki de campaña BTTF — úsalo solo si preguntan por personajes, lugares, sesiones o lore de la campaña]:\n${vaultBlock}`
      : "",
    rulesBlock
      ? `[Índice 3: Manuales oficiales D&D 2024/2025 (SQLite FTS5) — úsalo solo si preguntan por reglas, objetos, conjuros o monstruos oficiales]:\n${rulesBlock}`
      : "",
    memoryBlock ? `[Índice 1: Memoria del grupo]:\n${memoryBlock}` : "",
    transcript ? `Historial reciente del chat:\n${transcript}` : "Historial reciente del chat: (sin mensajes previos)",
    `\nMensaje actual de ${params.userName}: ${params.question}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const parts: Array<Record<string, unknown>> = [{ text: userContent }];
  for (const img of params.images || []) {
    if (img.dataBase64) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType || "image/jpeg",
          data: img.dataBase64,
        },
      });
    }
  }

  const defaultTimeout = (params.images?.length || 0) > 0 ? 90_000 : 60_000;
  const timeoutMs = params.timeoutMs ?? defaultTimeout;

  let response: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.35, maxOutputTokens: 800 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 503 && response.status !== 429) {
        break;
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cause = err instanceof Error && "cause" in err ? (err as { cause?: unknown }).cause : undefined;
      console.warn(`[Gemini] Intento ${attempt}/3 falló (${msg})`, cause || "");
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || /timeout|aborted/i.test(msg));
      const isTransientNet = /fetch failed|econnreset|etimedout|enotfound|eai_again|socket|network/i.test(msg);
      if (attempt < 3 && (isTimeout || isTransientNet)) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      if (isTimeout) {
        throw new Error("Tardé demasiado en analizar el mensaje y se agotó el tiempo de espera.");
      }
      if (isTransientNet) {
        throw new Error("Se cortó un momento la conexión con Gemini, ¿me lo repites?");
      }
      throw err;
    }
  }
  if (!response) {
    throw new Error("No recibí respuesta del modelo en este momento.");
  }

  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new Error(payload.error?.message || `Error HTTP ${response.status} en Gemini`);
  }
  const replyText = payload.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
  return replyText || "¡Aquí estoy! ¿En qué te ayudo?";
}

/**
 * Extrae el emoji si el modelo indicó responder únicamente con una reacción (`[REACT:👍]`).
 */
export function parseEmojiReactionDirective(text: string): string | null {
  const match = /^\s*\[REACT:\s*([^\]]+?)\s*\]\s*$/i.exec(text);
  if (!match) return null;
  const emoji = match[1].trim();
  return emoji.length > 0 && emoji.length <= 16 ? emoji : null;
}