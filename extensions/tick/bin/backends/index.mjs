// backends/index.mjs — platform dispatch.
//
// Picks the right backend for the current platform, with explicit
// env-var overrides for tests and exotic setups:
//   PI_TICK_BACKEND=launchd  → force launchd
//   PI_TICK_BACKEND=cron     → force cron
//   PI_TICK_BACKEND=systemd  → force systemd --user
//
// Default: launchd on darwin; on Linux, systemd --user when the system has no
// crontab but does have systemctl (NixOS, minimal containers), cron otherwise.

import { launchdBackend } from "./launchd.mjs";
import { cronBackend } from "./cron.mjs";
import { systemdBackend } from "./systemd.mjs";
import { which } from "../bin-resolve.mjs";

export function getBackend() {
  const override = process.env.PI_TICK_BACKEND;
  if (override === "launchd") return launchdBackend;
  if (override === "cron") return cronBackend;
  if (override === "systemd") return systemdBackend;
  if (process.platform === "darwin") return launchdBackend;
  // A host without `crontab` cannot be served by the cron backend at all, so
  // prefer the user systemd timers it does have. Preferring cron when both
  // exist keeps existing Linux installs (and their crontab entries) untouched.
  if (!which("crontab") && which("systemctl")) return systemdBackend;
  return cronBackend;
}

export { launchdBackend, cronBackend, systemdBackend };
