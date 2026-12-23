import { windowsCaptureSync } from "./windows-spawn";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { SYSTEM_FOLDER } from "./system-folder";

function linuxBirthId(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return "";
    const fields = stat
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    const startTime = fields[19];
    return startTime ? `linux:${startTime}` : "";
  } catch {
    return "";
  }
}

function windowsBirthId(pid: number): string {
  try {
    const script = `(Get-CimInstance Win32_Process -Filter \"ProcessId=${pid}\" -ErrorAction SilentlyContinue).CreationDate`;
    const output = windowsCaptureSync(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
      3000,
    ).trim();
    return output ? `windows:${output}` : "";
  } catch {
    return "";
  }
}

/** utc: is the same for every caller. unix: is the older form, in local time, still found in saved records. */
function unixBirthId(pid: number, form: "utc" | "unix" = "utc"): string {
  try {
    const { TZ: _zone, ...env } = process.env;
    const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      cwd: SYSTEM_FOLDER,
      encoding: "utf8",
      timeout: 3000,
      env: { ...env, LC_ALL: "C", ...(form === "utc" ? { TZ: "UTC" } : {}) },
    }).trim();
    return output ? `${form}:${output.split(/ +/).join(" ")}` : "";
  } catch {
    return "";
  }
}

/** When the process started. Pass the saved value to compare with it: the answer then has the same form. */
export function getProcessBirthId(pid: number, saved = ""): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  if (process.platform === "win32") return windowsBirthId(pid);
  if (saved.startsWith("unix:")) return unixBirthId(pid, "unix");
  if (process.platform === "linux")
    return linuxBirthId(pid) || unixBirthId(pid);
  return unixBirthId(pid);
}
