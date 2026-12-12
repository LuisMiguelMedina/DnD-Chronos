"""Pruebas unitarias del encoding y armado de argv SSH (sin red)."""

from __future__ import annotations

import base64
import os
from unittest import mock

import pytest

from infra import remote_pipe


def test_encode_powershell_utf16le_base64():
    script = "Write-Host 'hola'"
    b64 = remote_pipe.encode_powershell(script)
    assert base64.b64decode(b64) == script.encode("utf-16-le")


def test_build_ssh_argv_with_identity():
    cfg = {
        "host": "example.tun.ply.gg",
        "user": "nous-brain-cell",
        "port": 20322,
        "timeout": 15,
        "identity": "/tmp/id_ed25519",
        "force_ipv4": True,
    }
    argv = remote_pipe.build_ssh_argv(cfg, "powershell -NoProfile -Command -")
    assert argv[:4] == ["ssh", "-4", "-p", "20322"]
    assert "-i" in argv
    assert argv[argv.index("-i") + 1] == "/tmp/id_ed25519"
    assert argv[-2] == "nous-brain-cell@example.tun.ply.gg"
    assert argv[-1] == "powershell -NoProfile -Command -"


def test_build_ssh_argv_can_disable_ipv4():
    cfg = {
        "host": "example.tun.ply.gg",
        "user": "u",
        "port": 22,
        "timeout": 10,
        "identity": "",
        "force_ipv4": False,
    }
    argv = remote_pipe.build_ssh_argv(cfg, "echo hi")
    assert argv[0] == "ssh"
    assert "-4" not in argv


def test_ssh_config_requires_host_user(monkeypatch):
    monkeypatch.delenv("NOUS_SSH_HOST", raising=False)
    monkeypatch.delenv("NOUS_SSH_USER", raising=False)
    with mock.patch.object(remote_pipe, "load_env", lambda: None):
        with pytest.raises(SystemExit):
            remote_pipe.ssh_config()


def test_ssh_config_reads_env(monkeypatch):
    monkeypatch.setenv("NOUS_SSH_HOST", "h.example")
    monkeypatch.setenv("NOUS_SSH_USER", "u")
    monkeypatch.setenv("NOUS_SSH_PORT", "2222")
    with mock.patch.object(remote_pipe, "load_env", lambda: None):
        cfg = remote_pipe.ssh_config()
    assert cfg["host"] == "h.example"
    assert cfg["user"] == "u"
    assert cfg["port"] == 2222


def test_main_print_argv(monkeypatch, capsys):
    monkeypatch.setenv("NOUS_SSH_HOST", "h.example")
    monkeypatch.setenv("NOUS_SSH_USER", "u")
    with mock.patch.object(remote_pipe, "load_env", lambda: None):
        code = remote_pipe.main(["--print-argv", "Get-Date"])
    assert code == 0
    out = capsys.readouterr().out
    assert "ssh -4 -p" in out
    assert "u@h.example" in out
