import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowChat,
  allowGroupChat,
  applyWhatsAppMentions,
  isSafeMentionNameAlias,
  extractQuotedText,
  extractRolePrompt,
  formatForWhatsApp,
  isMentioned,
  isRepliedToBot,
  messageText,
  promptFromMessage,
  wantsConversationalAudio,
  wantsRulesSearch,
  wantsWikiSearch,
} from "./filter.js";
import { parseMode } from "./chronicler-client.js";

const BOT = "5215512345678:1@s.whatsapp.net";
const BOT_LID = "120363123456789012:1@lid";

describe("filter", () => {
  it("messageText lee extendedTextMessage y ephemeralMessage", () => {
    const msg = {
      message: { extendedTextMessage: { text: "Hola mundo" } },
    } as Parameters<typeof messageText>[0];
    assert.equal(messageText(msg), "Hola mundo");

    const eph = {
      message: {
        ephemeralMessage: {
          message: { extendedTextMessage: { text: "Mensaje efimero" } },
        },
      },
    } as Parameters<typeof messageText>[0];
    assert.equal(messageText(eph), "Mensaje efimero");
  });

  it("isMentioned detecta mentionedJid @s.whatsapp.net y @lid", () => {
    const msg = {
      message: {
        extendedTextMessage: {
          text: "@cronista /r hola",
          contextInfo: {
            mentionedJid: ["5215512345678@s.whatsapp.net"],
          },
        },
      },
    } as Parameters<typeof isMentioned>[1];
    assert.equal(isMentioned(BOT, msg), true);

    const msgLid = {
      message: {
        extendedTextMessage: {
          text: "@cronista /r hola",
          contextInfo: {
            mentionedJid: ["120363123456789012@lid"],
          },
        },
      },
    } as Parameters<typeof isMentioned>[1];
    assert.equal(isMentioned([BOT, BOT_LID], msgLid), true);
  });

  it("isMentioned NO se dispara solo por citar, pero isRepliedToBot sí detecta replies al bot", () => {
    const msg = {
      message: {
        extendedTextMessage: {
          text: "jaja si claro",
          contextInfo: {
            stanzaId: "MSG_BOT_1",
            participant: "120363123456789012@lid",
            quotedMessage: { conversation: "¿Sobrevivió o ya está haciendo personaje nuevo?" },
          },
        },
      },
    } as Parameters<typeof isMentioned>[1];
    assert.equal(isMentioned([BOT, BOT_LID], msg), false);
    assert.equal(isRepliedToBot([BOT, BOT_LID], msg), true);
    assert.equal(isRepliedToBot([BOT], msg, new Set(["MSG_BOT_1"])), true);
    assert.equal(extractQuotedText(msg), "¿Sobrevivió o ya está haciendo personaje nuevo?");

    const msgOther = {
      message: {
        extendedTextMessage: {
          text: "reply a otra persona",
          contextInfo: {
            stanzaId: "MSG_OTHER_1",
            participant: "5219999999999@s.whatsapp.net",
          },
        },
      },
    } as Parameters<typeof isMentioned>[1];
    assert.equal(isRepliedToBot([BOT, BOT_LID], msgOther), false);
  });

  it("allowGroupChat y allowChat respetan JID configurado y DMs", () => {
    assert.equal(allowGroupChat("1@g.us", ""), true);
    assert.equal(allowGroupChat("1@g.us", "2@g.us"), false);
    assert.equal(allowGroupChat("2@g.us", "1@g.us, 2@g.us"), true);
    assert.equal(allowGroupChat("1@s.whatsapp.net", ""), false);
    assert.equal(allowChat("1@s.whatsapp.net", "", false), false);
    assert.equal(allowChat("1@s.whatsapp.net", "", true), true);
  });

  it("extractRolePrompt exige /r (o /rol) ademas de la @mencion", () => {
    assert.equal(extractRolePrompt("@5215512345678 hola como estas"), null);
    assert.equal(extractRolePrompt("@5215512345678 /resumen"), null);
    assert.equal(
      extractRolePrompt("@5215512345678 /r detallado Amanda"),
      "detallado Amanda",
    );
    assert.equal(
      extractRolePrompt("/r @5215512345678 audio quien es Amanda"),
      "audio quien es Amanda",
    );
    assert.equal(
      extractRolePrompt("@5215512345678 /rol detallado Amanda"),
      "detallado Amanda",
    );
    assert.equal(promptFromMessage("@bot /r Amanda"), "Amanda");
    assert.equal(promptFromMessage("@bot sin comando"), "");
  });

  it("wantsConversationalAudio detecta peticiones naturales de audio y evita falsos positivos", () => {
    assert.equal(
      wantsConversationalAudio("puedes enviar un audio de lo que acabas de decir"),
      true,
    );
    assert.equal(
      wantsConversationalAudio("mándame una nota de voz explicando los bastiones"),
      true,
    );
    assert.equal(wantsConversationalAudio("dímelo en audio porfa"), true);
    assert.equal(wantsConversationalAudio("por medio de un audio we, nmms"), true);
    assert.equal(wantsConversationalAudio("puedes hacer la prueba de tu modulo de voz?"), true);
    assert.equal(wantsConversationalAudio("te agrego voz, puedes usarla?"), true);
    assert.equal(wantsConversationalAudio("presume tu voz de miku"), true);
    assert.equal(wantsConversationalAudio("usa la skill de voz para saludar"), true);
    assert.equal(wantsConversationalAudio("quiero escuchar tu voz"), true);
    assert.equal(wantsConversationalAudio("háblame con tu voz"), true);
    assert.equal(wantsConversationalAudio("¿cómo funciona el cansancio en 2024?"), false);
    assert.equal(wantsConversationalAudio("wey el pícaro se aventó al dragón"), false);
    assert.equal(wantsConversationalAudio("ademas tiene voz de miku"), false);
  });

  it("wantsRulesSearch y wantsWikiSearch separan cotorreo de reglas y campaña", () => {
    assert.equal(wantsRulesSearch("wey, el pícaro se aventó a un dragón joven él solito"), false);
    assert.equal(wantsWikiSearch("wey, el pícaro se aventó a un dragón joven él solito"), false);
    assert.equal(wantsRulesSearch("jajaja qué onda con el cotorreo del dragón"), false);
    assert.equal(wantsWikiSearch("jajaja qué onda con el cotorreo del dragón"), false);

    assert.equal(wantsRulesSearch("¿cómo funcionan los bastiones en 2024?"), true);
    assert.equal(wantsRulesSearch("¿aplica Jack of All Trades a iniciativa?"), true);
    assert.equal(wantsWikiSearch("¿cómo funcionan los bastiones en 2024?"), false);

    assert.equal(wantsWikiSearch("¿quién es Aurora en la campaña?"), true);
    assert.equal(wantsWikiSearch("qué pasó en la sesión pasada con Amanda?"), true);
    assert.equal(wantsRulesSearch("¿quién es Aurora?"), false);
  });
});

describe("parseMode", () => {
  it("prefijos audio y detallado (con o sin slash o dos puntos)", () => {
    assert.deepEqual(parseMode("audio quien es X"), {
      mode: "audio",
      query: "quien es X",
    });
    assert.deepEqual(parseMode("/audio: quien es X"), {
      mode: "audio",
      query: "quien es X",
    });
    assert.deepEqual(parseMode("detallado quien es X"), {
      mode: "detallado",
      query: "quien es X",
    });
  });

  it("isSafeMentionNameAlias rechaza artículos españoles como alias (Una Persona)", () => {
    assert.equal(isSafeMentionNameAlias("una"), false);
    assert.equal(isSafeMentionNameAlias("Una"), false);
    assert.equal(isSafeMentionNameAlias("maruco"), true);
    assert.equal(isSafeMentionNameAlias("una persona"), true);
  });

  it("applyWhatsAppMentions no menciona a «Una Persona» cuando el texto dice «Una hora»", () => {
    const dir = new Map<string, string>([
      ["una", "99295365750953@lid"],
      ["una persona", "99295365750953@lid"],
    ]);
    const res = applyWhatsAppMentions("Dentro de una hora iniciamos la sesión.", dir);
    assert.equal(res.text, "Dentro de una hora iniciamos la sesión.");
    assert.deepEqual(res.mentions, []);
  });

  it("applyWhatsAppMentions convierte nombres/apodos en @menciones reales de WhatsApp", () => {
    const dir = new Map<string, string>([
      ["maruco", "144598697525288@lid"],
      ["mauricio", "144598697525288@lid"],
      ["bruno", "71176281923816@lid"],
    ]);
    const res = applyWhatsAppMentions("Ni que fuera Maruco o Bruno", dir);
    assert.equal(res.text, "Ni que fuera @144598697525288 o @71176281923816");
    assert.deepEqual(res.mentions, ["144598697525288@lid", "71176281923816@lid"]);
  });

  it("formatForWhatsApp convierte markdown a WhatsApp y compacta espacios en listas", () => {
    const raw = "## Apariencia\n\n- **Pelo**: rubio\n\n- **Ojos**: vino\n\n\n### Notas\n1. Primero\n\n2. Segundo";
    const formatted = formatForWhatsApp(raw);
    assert.equal(
      formatted,
      "*Apariencia*\n• *Pelo*: rubio\n• *Ojos*: vino\n\n*Notas*\n1. Primero\n2. Segundo",
    );
  });
});