# WhatsApp gateway (producción)

Encuestas de asistencia por campaña. La config vive en `campaigns.config.json`
(montada en el contenedor `dnd-chronos-whatsapp-gateway`).

## BTTF2 — quórum de sesión

`minConfirmedPlayers` en la entrada `id: "bttf2"` define cuántos jugadores deben
confirmar (RSVP / “Asistiré”) para que la verificación de cancelación anuncie que
**sí habrá sesión**. Por debajo de ese número, el bot avisa cancelación.

Valor actual en producción: **3**.