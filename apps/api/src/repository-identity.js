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

// Printable form of a git remote URL with credentials, query and fragment removed (safe for messages and logs).
export function redactRepositoryUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "sin configurar";
  const scp = raw.match(/^[^/@\s]+@([^:/\s]+):(?!\/\/)(.*)$/);
  if (scp) return `${scp[1]}:${scp[2]}`.slice(0, 300);
  try {
    const url = new URL(raw);
    if (!["http:", "https:", "ssh:", "git:", "file:"].includes(url.protocol)) throw new Error("opaque");
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 300);
  } catch {
    // Not a URL: drop anything that looks like user:secret@ and control characters.
    return raw.replace(/[^\s/@]*@/g, "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 300);
  }
}

export function repositoryMismatchMessage(origin, configured) {
  return `El remoto origin (${redactRepositoryUrl(origin)}) no coincide con el repositorio configurado (${redactRepositoryUrl(configured)}). ` +
    "Corrige «Repositorio Git» en Configuración o el remoto del checkout y genera otro plan.";
}
