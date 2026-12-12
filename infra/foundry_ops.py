#!/usr/bin/env python3
"""Operaciones de salud y reinicio de Foundry en nous-brain-cell.

Comandos:
  python -m infra.foundry_ops status
  python -m infra.foundry_ops health
  python -m infra.foundry_ops restart
  python -m infra.foundry_ops guard-log [--lines 80]
  python -m infra.foundry_ops resources
"""

from __future__ import annotations

import argparse
import json
import sys

from infra.remote_pipe import run_powershell

FOUNDRY_USER_DATA = r"C:\Users\Nous-Brain-Cell\AppData\Local\FoundryVTT"
FOUNDRY_PORT = 30000
AUTOSTART_TASK = "Foundry Virtual Tabletop AutoStart"
GUARD_LOG = rf"{FOUNDRY_USER_DATA}\Logs\foundry-guard.log"


STATUS_SCRIPT = rf"""
$ErrorActionPreference = 'Continue'
$port = {FOUNDRY_PORT}
$listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -First 1 LocalAddress, LocalPort, OwningProcess
$procs = Get-CimInstance Win32_Process -Filter "Name = 'Foundry Virtual Tabletop.exe'" -ErrorAction SilentlyContinue |
  Select-Object ProcessId, WorkingSetSize, CommandLine
$playit = Get-Process -Name playit* -ErrorAction SilentlyContinue |
  Select-Object -First 3 Id, ProcessName, WorkingSet
$tasks = @(
  'Foundry Guard',
  'Foundry Daily Restart',
  '{AUTOSTART_TASK}'
) | ForEach-Object {{
  $t = Get-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue
  if ($t) {{
    [pscustomobject]@{{
      TaskName = $t.TaskName
      State = [string]$t.State
    }}
  }}
}}
$lock = Test-Path '{FOUNDRY_USER_DATA}\Config\options.json.lock'
[pscustomobject]@{{
  portListen = $listen
  foundryProcesses = @($procs)
  playit = @($playit)
  scheduledTasks = @($tasks)
  optionsLockPresent = $lock
  timestamp = (Get-Date).ToString('o')
}} | ConvertTo-Json -Depth 5 -Compress
"""

RESOURCES_SCRIPT = r"""
$os = Get-CimInstance Win32_OperatingSystem
$freeGB = [math]::Round($os.FreePhysicalMemory / 1MB, 2)
$totalGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"
$diskFreeGB = [math]::Round($disk.FreeSpace / 1GB, 2)
$diskTotalGB = [math]::Round($disk.Size / 1GB, 2)
[pscustomobject]@{
  ramFreeGB = $freeGB
  ramTotalGB = $totalGB
  diskCFreeGB = $diskFreeGB
  diskCTotalGB = $diskTotalGB
  timestamp = (Get-Date).ToString('o')
} | ConvertTo-Json -Compress
"""

RESTART_SCRIPT = rf"""
$ErrorActionPreference = 'Stop'
$lock = '{FOUNDRY_USER_DATA}\Config\options.json.lock'
Get-Process -Name 'Foundry Virtual Tabletop' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
if (Test-Path $lock) {{
  Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
}}
Start-ScheduledTask -TaskName '{AUTOSTART_TASK}'
Start-Sleep -Seconds 8
$listening = $false
for ($i = 0; $i -lt 15; $i++) {{
  $c = Get-NetTCPConnection -LocalPort {FOUNDRY_PORT} -State Listen -ErrorAction SilentlyContinue
  if ($c) {{ $listening = $true; break }}
  Start-Sleep -Seconds 2
}}
[pscustomobject]@{{
  restarted = $true
  portListening = $listening
  timestamp = (Get-Date).ToString('o')
}} | ConvertTo-Json -Compress
"""


def _run(script: str) -> tuple[int, str, str]:
    result = run_powershell(script, timeout=180)
    return result.returncode, result.stdout or "", result.stderr or ""


def cmd_status(_: argparse.Namespace) -> int:
    code, out, err = _run(STATUS_SCRIPT)
    if out.strip():
        try:
            data = json.loads(out.strip().splitlines()[-1])
            print(json.dumps(data, indent=2, ensure_ascii=False))
        except json.JSONDecodeError:
            sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    return code


def cmd_health(_: argparse.Namespace) -> int:
    code, out, err = _run(STATUS_SCRIPT)
    if err and not out:
        sys.stderr.write(err)
        return code or 1
    try:
        data = json.loads(out.strip().splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        sys.stderr.write("No se pudo parsear el estado remoto.\n")
        sys.stderr.write(out)
        return 1

    listening = bool(data.get("portListen"))
    procs = data.get("foundryProcesses") or []
    lock = bool(data.get("optionsLockPresent"))
    ok = listening and len(procs) >= 1 and not lock
    report = {
        "healthy": ok,
        "portListening": listening,
        "processCount": len(procs),
        "optionsLockPresent": lock,
        "timestamp": data.get("timestamp"),
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if ok else 2


def cmd_restart(_: argparse.Namespace) -> int:
    code, out, err = _run(RESTART_SCRIPT)
    if out.strip():
        try:
            data = json.loads(out.strip().splitlines()[-1])
            print(json.dumps(data, indent=2, ensure_ascii=False))
        except json.JSONDecodeError:
            sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    return code


def cmd_guard_log(args: argparse.Namespace) -> int:
    lines = int(args.lines)
    script = rf"""
$path = '{GUARD_LOG}'
if (-not (Test-Path $path)) {{
  Write-Output "MISSING:$path"
  exit 0
}}
Get-Content -LiteralPath $path -Tail {lines}
"""
    code, out, err = _run(script)
    if out:
        sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    return code


def cmd_resources(_: argparse.Namespace) -> int:
    code, out, err = _run(RESOURCES_SCRIPT)
    if out.strip():
        try:
            data = json.loads(out.strip().splitlines()[-1])
            print(json.dumps(data, indent=2, ensure_ascii=False))
        except json.JSONDecodeError:
            sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    return code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Procesos, puerto 30000 y tareas")
    p_status.set_defaults(func=cmd_status)

    p_health = sub.add_parser("health", help="Salud binaria (exit 0/2)")
    p_health.set_defaults(func=cmd_health)

    p_restart = sub.add_parser(
        "restart", help="Cierra Foundry, limpia lock y relanza AutoStart"
    )
    p_restart.set_defaults(func=cmd_restart)

    p_log = sub.add_parser("guard-log", help="Últimas líneas de foundry-guard.log")
    p_log.add_argument("--lines", type=int, default=80)
    p_log.set_defaults(func=cmd_guard_log)

    p_res = sub.add_parser("resources", help="RAM y disco C:")
    p_res.set_defaults(func=cmd_resources)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
