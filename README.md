# DnD-Chronos

Herramientas alrededor de la campaña en Foundry VTT (host **nous-brain-cell**) y el
copiloto Discord **DungeonChronicler** (rama `cursor/dungeon-chronicler-d878`).

## Infra Foundry

Operaciones remotas del servidor Windows (salud, reinicio, logs del guard):

- [infra/README.md](infra/README.md)
- [docs/infra/foundry-server.md](docs/infra/foundry-server.md)

```bash
cp infra/.env.example infra/.env
python -m pytest tests/infra -q
python -m infra.foundry_ops health   # requiere SSH configurado
```

## DungeonChronicler

El bot Discord → Obsidian está en la rama de implementación; aún no está en `main`.
Ver el README de esa rama para Docker, Gemini y el vault.
