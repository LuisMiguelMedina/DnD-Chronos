# Infra — operaciones remotas Foundry

Toolkit mínimo para hablar con el host Windows vía SSH (túnel Playit) sin pelear
con el escape de comillas de PowerShell.

## Setup

```bash
cp infra/.env.example infra/.env
# edita NOUS_SSH_HOST, NOUS_SSH_USER, NOUS_SSH_PORT
# NOUS_SSH_IDENTITY_FILE=~/.ssh/nous_key   # chmod 600
```

Autenticación: clave SSH en `NOUS_SSH_IDENTITY_FILE` (o el agent por defecto).
Password interactivo no está soportado (`BatchMode=yes`).

**Playit.gg:** el toolkit fuerza `ssh -4` (IPv4). Sin eso el proxy web de Playit
responde `HTTP 400 Bad Request` por IPv6.

## Comandos

```bash
# desde la raíz del repo
python -m infra.foundry_ops health
python -m infra.foundry_ops status
python -m infra.foundry_ops resources
python -m infra.foundry_ops restart
python -m infra.foundry_ops guard-log

python -m infra.remote_pipe "Get-Process Foundry*"
python -m infra.remote_pipe --encoded "Write-Host 'ok'"
```

Documentación del host: [docs/infra/foundry-server.md](../docs/infra/foundry-server.md).
