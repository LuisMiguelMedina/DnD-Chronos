import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifySessionAnnouncementText,
  findDmNoSessionAnnouncement,
} from "./dm-session-announcement.js";

describe("Anuncios de sesión del DM", () => {
  it("detecta cancelación explícita", () => {
    assert.equal(classifySessionAnnouncementText("Hoy no habrá sesión chicos"), "NO_SESSION");
    assert.equal(classifySessionAnnouncementText("Se cancela la sesión por enfermedad"), "NO_SESSION");
    assert.equal(classifySessionAnnouncementText("Confirmados: sí hay sesión"), "YES_SESSION");
  });

  it("toma el anuncio NO más reciente del admin", () => {
    const hit = findDmNoSessionAnnouncement({
      adminKeys: new Set(["521111@s.whatsapp.net"]),
      messages: [
        {
          groupJid: "120@g.us",
          messageId: "a",
          participantJid: "521111@s.whatsapp.net",
          text: "nos vemos luego",
          timestampMs: 1000,
        },
        {
          groupJid: "120@g.us",
          messageId: "b",
          participantJid: "521111@s.whatsapp.net",
          text: "No hay sesión hoy",
          timestampMs: 2000,
        },
      ],
    });
    assert.ok(hit);
    assert.equal(hit!.entry.messageId, "b");
  });
});