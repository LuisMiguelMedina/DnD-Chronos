/**
 * Memoria vectorial personal por grupo en Qdrant usando embeddings de Gemini.
 * Cada grupo de WhatsApp tiene su propia colección aislada: `wa_mem_<jid_sanitizado>`.
 */

import { createHash } from "node:crypto";
import type { ChatHistoryEntry } from "./chronicler-client.js";

export interface GroupMemoryConfig {
  qdrantUrl: string;
  geminiApiKey: string;
  embeddingModel?: string;
}

export interface StoreMemoryParams {
  groupJid: string;
  groupName?: string;
  messageId?: string;
  sender: string;
  text: string;
  dateIso: string;
  timeHm: string;
  timestampSec?: number;
}

const ensuredCollections = new Set<string>();

export function buildGroupCollectionName(groupJid: string): string {
  const sanitized = groupJid
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `wa_mem_${sanitized || "default"}`;
}

function toDeterministicUuid(seed: string): string {
  const hex = createHash("md5").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function embedWithGemini(
  text: string,
  apiKey: string,
  model = "gemini-embedding-001",
): Promise<number[]> {
  const cleanModel = model.trim() || "gemini-embedding-001";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:embedContent?key=${encodeURIComponent(apiKey.trim())}`;

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: { parts: [{ text }] },
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const data = (await resp.json()) as {
    embedding?: { values?: number[] };
    error?: { message?: string };
  };
  if (!resp.ok || !Array.isArray(data.embedding?.values)) {
    throw new Error(data.error?.message || `Error HTTP ${resp.status} generando embedding`);
  }
  return data.embedding.values;
}

async function ensureQdrantCollection(
  qdrantBaseUrl: string,
  collectionName: string,
  vectorSize: number,
): Promise<void> {
  if (ensuredCollections.has(collectionName)) return;
  const base = qdrantBaseUrl.replace(/\/+$/, "");

  const checkResp = await fetch(`${base}/collections/${encodeURIComponent(collectionName)}`, {
    method: "GET",
    signal: AbortSignal.timeout(8_000),
  });

  if (checkResp.ok) {
    ensuredCollections.add(collectionName);
    return;
  }

  const createResp = await fetch(`${base}/collections/${encodeURIComponent(collectionName)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      vectors: { size: vectorSize, distance: "Cosine" },
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!createResp.ok) {
    const errText = await createResp.text().catch(() => createResp.statusText);
    throw new Error(`No se pudo crear colección Qdrant ${collectionName}: ${errText}`);
  }
  ensuredCollections.add(collectionName);
}

export class GroupVectorMemory {
  private readonly qdrantUrl: string;
  private readonly geminiApiKey: string;
  private readonly embeddingModel: string;

  constructor(config: GroupMemoryConfig) {
    this.qdrantUrl = config.qdrantUrl.trim().replace(/\/+$/, "");
    this.geminiApiKey = config.geminiApiKey.trim();
    this.embeddingModel = (config.embeddingModel || "gemini-embedding-001").trim();
  }

  public isEnabled(): boolean {
    return Boolean(this.qdrantUrl && this.geminiApiKey);
  }

  public async rememberMessage(params: StoreMemoryParams): Promise<void> {
    if (!this.isEnabled()) return;
    const cleanText = params.text.trim();
    if (cleanText.length < 10) return;

    const collection = buildGroupCollectionName(params.groupJid);
    const formattedForEmbed = `[${params.dateIso} ${params.timeHm}] ${params.sender}: ${cleanText}`;
    const vector = await embedWithGemini(formattedForEmbed, this.geminiApiKey, this.embeddingModel);
    await ensureQdrantCollection(this.qdrantUrl, collection, vector.length);

    const ts = params.timestampSec ?? Math.floor(Date.now() / 1000);
    const pointId = toDeterministicUuid(
      `${params.groupJid}:${params.messageId || `${ts}:${params.sender}:${cleanText}`}`,
    );

    const resp = await fetch(
      `${this.qdrantUrl}/collections/${encodeURIComponent(collection)}/points?wait=false`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          points: [
            {
              id: pointId,
              vector,
              payload: {
                groupJid: params.groupJid,
                groupName: params.groupName || params.groupJid,
                sender: params.sender,
                text: cleanText,
                dateIso: params.dateIso,
                timeHm: params.timeHm,
                timestamp: ts,
              },
            },
          ],
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );

    if (!resp.ok) {
      const errText = await resp.text().catch(() => resp.statusText);
      throw new Error(`Error guardando memoria en Qdrant (${collection}): ${errText}`);
    }
  }

  public async recallMemories(
    groupJid: string,
    query: string,
    limit = 8,
  ): Promise<ChatHistoryEntry[]> {
    if (!this.isEnabled()) return [];
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];

    const collection = buildGroupCollectionName(groupJid);
    const vector = await embedWithGemini(cleanQuery, this.geminiApiKey, this.embeddingModel);

    // Si la colección aún no existe para este grupo, devolvemos vacío sin error
    const checkResp = await fetch(`${this.qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    });
    if (!checkResp.ok) return [];
    ensuredCollections.add(collection);

    const searchResp = await fetch(
      `${this.qdrantUrl}/collections/${encodeURIComponent(collection)}/points/search`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vector,
          limit,
          with_payload: true,
          score_threshold: 0.42,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!searchResp.ok) return [];

    const payload = (await searchResp.json()) as {
      result?: Array<{
        payload?: {
          sender?: string;
          text?: string;
          dateIso?: string;
          timeHm?: string;
        };
      }>;
    };

    const hits = payload.result || [];
    return hits
      .map((h) => h.payload)
      .filter((p): p is NonNullable<typeof p> => Boolean(p?.text && p?.sender))
      .map((p) => ({
        sender: p.sender!,
        text: p.text!,
        time: `${p.dateIso || ""} ${p.timeHm || ""}`.trim(),
      }));
  }

  /**
   * Recupera los últimos `limit` mensajes cronológicos del grupo desde Qdrant
   * ordenados por `timestamp` descendente y devueltos en orden cronológico.
   */
  public async getRecentMessages(
    groupJid: string,
    limit = 20,
  ): Promise<ChatHistoryEntry[]> {
    if (!this.isEnabled()) return [];
    const collection = buildGroupCollectionName(groupJid);
    if (!ensuredCollections.has(collection)) {
      const checkResp = await fetch(`${this.qdrantUrl}/collections/${encodeURIComponent(collection)}`, {
        method: "GET",
        signal: AbortSignal.timeout(5_000),
      });
      if (!checkResp.ok) return [];
      ensuredCollections.add(collection);
    }

    // Asegurar índice de payload en `timestamp` para poder ordenar con `order_by`
    await fetch(
      `${this.qdrantUrl}/collections/${encodeURIComponent(collection)}/index`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ field_name: "timestamp", field_schema: "integer" }),
        signal: AbortSignal.timeout(5_000),
      },
    ).catch(() => {});

    const scrollResp = await fetch(
      `${this.qdrantUrl}/collections/${encodeURIComponent(collection)}/points/scroll`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          limit,
          with_payload: true,
          with_vector: false,
          order_by: { key: "timestamp", direction: "desc" },
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!scrollResp.ok) return [];

    const payload = (await scrollResp.json()) as {
      result?: {
        points?: Array<{
          payload?: {
            sender?: string;
            text?: string;
            dateIso?: string;
            timeHm?: string;
            timestamp?: number;
          };
        }>;
      };
    };

    const points = (payload.result?.points || [])
      .map((pt) => pt.payload)
      .filter((p): p is NonNullable<typeof p> => Boolean(p?.text && p?.sender))
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

    return points.slice(-limit).map((p) => ({
      sender: p.sender!,
      text: p.text!,
      time: `${p.dateIso || ""} ${p.timeHm || ""}`.trim(),
    }));
  }
}
