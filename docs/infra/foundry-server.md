# Host Foundry — nous-brain-cell

Mapa operativo del servidor Windows que hospeda Foundry VTT y servicios auxiliares.
Los datos de conexión viven en `infra/.env` (no en git). Plantilla: `infra/.env.example`.

## Rol en DnD-Chronos

Este host es la mesa viva (`bttfdimension-2` / dnd5e). DungeonChronicler (Discord → Obsidian)
vive en otro proceso; este documento cubre solo la resiliencia y el acceso remoto a Foundry.

## Stack en el host

| Pieza | Detalle |
| --- | --- |
| OS | Windows 10/11 Pro 64-bit |
| Foundry | v14.365.0 headless (`node.exe` → `main.mjs`), puerto TCP **30000** |
| Install | `C:\Program Files\Foundry Virtual Tabletop\` |
| User data | `C:\Users\Nous-Brain-Cell\AppData\Local\FoundryVTT\` |
| Túnel | Playit.gg agent (también expone SSH) |
| Otros | Minecraft Java/Bedrock + BVC |

### Datos Foundry

- `Config/options.json` — puerto 30000, compresión de sockets/estáticos, UPnP off
- `Data/` — mundos, sistemas, módulos (~1.5 GB)
- `Backups/worlds/` — snapshots
- `Logs/` — `debug.YYYY-MM-DD.log`, `error.YYYY-MM-DD.log`, `foundry-guard.log`

### Mundo activo

- **ID:** `bttfdimension-2` (*Back To The Future: Dimension 2*)
- **Sistema:** `dnd5e` 5.3.0
- Compendios de campaña + `bttf-curios`
- Otros mundos instalados: `black-dust-`, `elixir`, `neo-frontier`, `re-veil`, `strixhaven`, `the-darkest-dungeon`, `zenith`

### Sistemas y módulos relevantes

Sistemas: `dnd5e`, `daggerheart`, `fallout`, `fate-core-official`, `ptu`, `sf2e`, `worldofdarkness`.

Módulos clave: `potato-or-not`, `dice-so-nice`, `lib-wrapper`, `multi-token-edit`,
`permission_viewer`, `dice-calculator`, `global-progress-clocks`, `mobile-phone-layout`,
`ptu-client-config`, `plutonium`, `combat-theme-expansion-pack`.

## Watchdogs (Scheduled Tasks)

1. **Foundry Guard** (cada 5 min + logon) — `foundry-guard.ps1`  
   Si el puerto 30000 o el proceso caen >45s: limpia `options.json.lock` y relanza.
   También vigila el agente playit.
2. **Foundry Daily Restart** (07:00) — `restart-foundry-daily.ps1`  
   Cierre limpio + purge de locks + relanzamiento (mitiga fugas Node/Electron).
3. **Foundry Virtual Tabletop AutoStart** (al login)  
   Arranque en sesión interactiva. Desde SSH no interactivo usar:
   `Start-ScheduledTask -TaskName 'Foundry Virtual Tabletop AutoStart'`.

## Optimizaciones ya aplicadas

- `potato-or-not` 0.9.0 parcheado para Foundry v14: perfil Patata baja FPS, apaga luces
  continuas y desactiva Dice So Nice.
- Parches de núcleo (`foundry.mjs` / `foundry2.css`): `maxFPS` 30, sin
  `pixelRatioResolutionScaling`, CSS con tope de viewport, fichas dnd5e a 750px.
- Guardias limpian carpetas residuales `options.json.lock` de `proper-lockfile`.

## Operación desde este repo

```bash
cp infra/.env.example infra/.env   # completa host/user/clave
python -m infra.foundry_ops health
python -m infra.foundry_ops status
python -m infra.foundry_ops resources
python -m infra.foundry_ops restart
python -m infra.foundry_ops guard-log --lines 100
```

PowerShell ad-hoc:

```bash
python -m infra.remote_pipe "Get-Date"
```

Requisitos: `ssh` en PATH, autenticación por clave (`NOUS_SSH_IDENTITY_FILE`),
agente Playit levantado, y **IPv4** (`ssh -4`; el toolkit lo fuerza solo). Sin
`-4`, Playit suele devolver `HTTP 400`.
