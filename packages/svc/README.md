# svc

Linux `systemd` (`--user` / `--system`) and `journald` companion to `dc` and `proc`: service listing and interactive picker, one-shot health summary, unit status, redacted logs, timers, and lifecycle control.

```sh
bun install -g @kaynooo/cli-svc
```

## Commands

| Command | What it does |
| --- | --- |
| `svc ls [pattern]` | lists systemd units (`--user` by default, `--system` for the system bus), optional `--all`, `--failed`, `--type`, `--pick`, `--json`; alias `list`, and the default when running `svc` bare |
| `svc health [unit...]` | one-shot health check: failed or degraded units, restart counts, and deduplicated recent journald errors (redacted); exits 0 when healthy, 1 when any unit is failed or degraded |
| `svc status <unit>` | detailed inspection from `systemctl show`: state, main PID, tasks, memory, CPU time, uptime, fragment path, redacted `ExecStart`, restart count, and recent deduplicated errors |
| `svc logs <unit>` | `journalctl` wrapper with secret redaction on by default (`--raw` disables it); supports `-n/--tail`, `--since`, `--grep`, `--errors`, `-f/--follow` (off by default), `--json` |
| `svc timers` | lists systemd timers with `NEXT`, `LEFT`, `LAST`, `PASSED`, `UNIT`, and `ACTIVATES` (`--no-all` for active only, `--json`) |
| `svc start\|stop\|restart\|reload <unit...>` | runs the lifecycle action and prints each unit's post-action state; supports `--dry-run`, `--system`, `--json` |

## Scope and Safety

Every command targets the user bus (`--user`) by default and accepts `--system` for the system bus (`--user` and `--system` conflict).

- `svc logs` prints once and exits by default (never blocks an agent unless `-f`/`--follow` is passed) and redacts tokens, URL passwords, JWTs, opaque secrets, and multi-line PEM private keys via `@kaynooo/cli-kit`'s `maskText` unless `--raw` is given.
- Compact `--since` values like `15m`, `1h`, or `2d` are normalized to systemd's `-15m` / `-1h` / `-2d` format alongside native expressions such as `10m ago` or `today`.
- Lifecycle commands (`start`, `stop`, `restart`, `reload`) support `-n`/`--dry-run` to preview the exact `systemctl` invocation without changing unit state.

Linux only.
