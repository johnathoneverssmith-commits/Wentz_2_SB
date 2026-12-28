# Render timeout settings check (Lead 3, 2026-12-24)

Question: would `SIM_JOB_TIMEOUT_MS=240000` and `PREPARE_JOB_TIMEOUT_MS=600000` make weeks 14-18 work on Render Free?
Outcome: keep current settings (owner, 2026-12-24). Nothing was changed on Render.

Build `5c9d145`. LOCAL runs only: cgroup CPU/memory limits (512 MB), 2.3 GHz Xeon, native PostgreSQL 16,
**8-player sample pool**, several limited servers side by side. These are not Render measurements.

- `all-runs.txt`: one line per press, grouped by scenario and case (`sum.py` output).
- `all-runs.jsonl`: the raw records. `env_comp0` is an aborted first run of the competing-league case (no hidden key).
- `scripts/`: the harness and fault-injection checks, saved as `.txt` so no tool picks them up. Paths inside them are
  from the original container.

Summary. 0.1 CPU, light load: prepared 6-8 s; unprepared or after an edit 49-70 s; no failures except a second
league pressing during another's advance (4 of 4 refused at about 33 s, retries succeeded). At 0.04 CPU current
settings failed every case; the proposed ones failed 5 of 5 after an edit. At 0.033 CPU after an edit failed 7 of 7.
No run or injected fault advanced a league twice. Not covered: Render itself, the full player pool.
