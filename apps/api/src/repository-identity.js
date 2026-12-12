const caseInsensitiveHosts = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

// Canonical "host/path" identity for a git remote URL (https, ssh:// or scp-like git@host:path).
export function repositoryIdentity(value) {
  const raw = String(value || "").trim();
  const scp = raw.match(/^[^/@\s]+@([^:/\s]+):(?!\/\/)(.*)$/);
  let host;
  let pathname;
  if (scp) {
    host = scp[1];
    pathname = scp[2];
  } else {
    try {
      const url = new URL(raw);
      host = url.hostname;
      pathname = url.pathname;
    } catch {
      return raw.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
    }
  }
  host = host.toLowerCase().replace(/^www\./, "");
  pathname = pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  if (caseInsensitiveHosts.has(host)) pathname = pathname.toLowerCase();
  return `${host}/${pathname}`;
}
