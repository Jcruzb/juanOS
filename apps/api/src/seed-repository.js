import { spawn } from "node:child_process";

// Helpers for the JuanOS self-registration seed. Only Node built-ins: testable without npm deps.

/** True for empty values and for the example placeholder of infra/compose.env.example. */
export function isPlaceholderRepositoryUrl(value) {
  const raw = String(value ?? "").trim();
  return !raw || /github\.com[/:]owner\//i.test(raw);
}

/**
 * Picks the repository URL used by the seed: a real JUANOS_REPOSITORY_URL wins, then the checkout's
 * origin, then (only so a fresh install still registers itself) the placeholder from the environment.
 * `real` tells the SQL whether the value may overwrite an existing repository_url.
 * @returns {{ url: string | null, real: boolean, source: "env" | "origin" | "placeholder" | null }}
 */
export function selectSeedRepositoryUrl({ envUrl, originUrl } = {}) {
  const env = String(envUrl ?? "").trim();
  const origin = String(originUrl ?? "").trim();
  if (!isPlaceholderRepositoryUrl(env)) return { url: env, real: true, source: "env" };
  if (!isPlaceholderRepositoryUrl(origin)) return { url: origin, real: true, source: "origin" };
  if (env) return { url: env, real: false, source: "placeholder" };
  return { url: null, real: false, source: null };
}

/** Reads `git remote get-url origin` of a checkout without a shell; resolves null on any failure. */
export function readOriginUrl(projectPath, { timeoutMs = 5000, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = spawnImpl("git", ["-c", `safe.directory=${projectPath}`, "-C", projectPath, "remote", "get-url", "origin"], {
        shell: false,
        timeout: timeoutMs,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME || "/tmp", GIT_TERMINAL_PROMPT: "0" }
      });
    } catch {
      finish(null);
      return;
    }
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout = (stdout + chunk).slice(0, 4096); });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? stdout.trim() || null : null));
  });
}
