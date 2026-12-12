#!/usr/bin/env python3
"""Ejecuta PowerShell remoto vía SSH stdin (evita líos de comillas en Windows).

Uso:
  python -m infra.remote_pipe "Get-Process | Select-Object -First 5"
  python infra/remote_pipe.py --encoded "Write-Host 'hola'"
  echo "Get-Date" | python infra/remote_pipe.py --stdin
"""

from __future__ import annotations

import argparse
import base64
import os
import subprocess
import sys
from pathlib import Path


def _load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


def load_env() -> None:
    root = Path(__file__).resolve().parent
    _load_dotenv(root / ".env")
    _load_dotenv(root.parent / ".env")


def ssh_config() -> dict[str, str | int | bool]:
    load_env()
    host = os.environ.get("NOUS_SSH_HOST", "").strip()
    user = os.environ.get("NOUS_SSH_USER", "").strip()
    port = int(os.environ.get("NOUS_SSH_PORT", "20322"))
    timeout = int(os.environ.get("NOUS_SSH_CONNECT_TIMEOUT", "20"))
    identity = os.environ.get("NOUS_SSH_IDENTITY_FILE", "").strip()
    # Playit.gg rechaza IPv6 al proxy web con HTTP 400; forzar IPv4 por defecto.
    force_ipv4 = os.environ.get("NOUS_SSH_FORCE_IPV4", "1").strip().lower() not in {
        "0",
        "false",
        "no",
    }
    if not host or not user:
        raise SystemExit(
            "Faltan NOUS_SSH_HOST / NOUS_SSH_USER. Copia infra/.env.example a infra/.env"
        )
    return {
        "host": host,
        "user": user,
        "port": port,
        "timeout": timeout,
        "identity": str(Path(identity).expanduser()) if identity else "",
        "force_ipv4": force_ipv4,
    }


def encode_powershell(script: str) -> str:
    """UTF-16LE Base64 para powershell -EncodedCommand."""
    return base64.b64encode(script.encode("utf-16-le")).decode("ascii")


def build_ssh_argv(cfg: dict[str, str | int | bool], remote_command: str) -> list[str]:
    argv = ["ssh"]
    if cfg.get("force_ipv4", True):
        argv.append("-4")
    argv.extend(
        [
            "-p",
            str(cfg["port"]),
            "-o",
            "BatchMode=yes",
            "-o",
            f"ConnectTimeout={cfg['timeout']}",
            "-o",
            "StrictHostKeyChecking=accept-new",
        ]
    )
    identity = str(cfg.get("identity") or "").strip()
    if identity:
        argv.extend(["-i", identity])
    argv.append(f"{cfg['user']}@{cfg['host']}")
    argv.append(remote_command)
    return argv


def run_powershell(
    script: str,
    *,
    encoded: bool = True,
    check: bool = False,
    timeout: int | None = 120,
) -> subprocess.CompletedProcess[str]:
    """Lanza el script en PowerShell remoto.

    Por defecto usa -EncodedCommand (UTF-16LE Base64): en OpenSSH→Windows el
    stdin a `powershell -Command -` suele llegar vacío.
    Con encoded=False intenta stdin.
    """
    cfg = ssh_config()
    if encoded:
        b64 = encode_powershell(script)
        remote = (
            "powershell -NoProfile -NonInteractive -EncodedCommand " + b64
        )
        argv = build_ssh_argv(cfg, remote)
        return subprocess.run(
            argv,
            check=check,
            text=True,
            capture_output=True,
            timeout=timeout,
        )

    remote = "powershell -NoProfile -NonInteractive -Command -"
    argv = build_ssh_argv(cfg, remote)
    return subprocess.run(
        argv,
        input=script,
        check=check,
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "script",
        nargs="?",
        help="Script PowerShell a ejecutar en el host remoto",
    )
    parser.add_argument(
        "--stdin",
        action="store_true",
        help="Leer el script desde stdin",
    )
    parser.add_argument(
        "--stdin-mode",
        action="store_true",
        help="Usar stdin a powershell -Command - (por defecto: -EncodedCommand)",
    )
    # Compat: --encoded sigue existiendo pero ya es el default.
    parser.add_argument(
        "--encoded",
        action="store_true",
        default=True,
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--print-argv",
        action="store_true",
        help="Solo imprime el comando SSH (sin ejecutar)",
    )
    args = parser.parse_args(argv)

    if args.stdin:
        script = sys.stdin.read()
    elif args.script:
        script = args.script
    else:
        parser.error("pasa un script o usa --stdin")

    use_encoded = not args.stdin_mode
    if args.print_argv:
        cfg = ssh_config()
        if use_encoded:
            remote = (
                "powershell -NoProfile -NonInteractive -EncodedCommand "
                + encode_powershell(script)
            )
        else:
            remote = "powershell -NoProfile -NonInteractive -Command -"
        print(" ".join(build_ssh_argv(cfg, remote)))
        return 0

    result = run_powershell(script, encoded=use_encoded)
    if result.stdout:
        sys.stdout.write(result.stdout)
    if result.stderr:
        # CLIXML de progreso de PowerShell no es un error útil.
        noise = result.stderr
        if "#< CLIXML" in noise:
            noise = noise.split("#< CLIXML", 1)[0].strip()
        if noise:
            sys.stderr.write(noise + ("\n" if not noise.endswith("\n") else ""))
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
