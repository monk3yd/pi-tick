# pi-tick fork roadmap

- [x] **Pi invocation options**: `--thinking <level>`, `--tools <list|none>`, `--skills <path,...|none>`, and `--persist-session`
- [ ] **Per-job IANA timezones & cron expressions** (e.g. `Europe/Madrid`, `America/Santiago`, systemd `OnCalendar` / `croner`)
- [x] **Discord notifications + 2-way thread follow-ups** (`pi-tick discord init|test|notify|bot|install`): per-run embed (plus the job's `.html` dashboard) to `jobChannels[jobId] || defaultChannelId`, one thread per run, and read-only pi follow-ups from thread replies against the run's `--persist-session` session
- [ ] **More notification channels** (webhook / ntfy / Telegram / desktop `notify-send`, default on error)
- [ ] **Expanded Pi UX & tool surface** (`/loop`, `/remind`, full `tick_*` tool actions like update/enable/disable/run/log, and config `export`/`import`)
