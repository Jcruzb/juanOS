// Alta rápida: reads a GitHub repository WITHOUT executing anything from it
// and recommends the values of a new application (POST /api/projects/inspect).
//
// Only Node modules are imported so `analyzeRepository` and
// `buildCreationPayload` can be tested without zod, pg, argon2 or express.
//
// Mapping recommendations → POST /api/projects payload (buildCreationPayload):
//   name, slug, localPath, defaultBranch, applicationType, strategy → same keys
//   serviceName       → serviceName (systemd: juanos-<slug>.service, pm2: processName, else slug)
//   strategy          → deploymentType ("docker-compose" for docker/docker_compose, else "systemd")
//   workingDirectory, frontendPath, backendPath, buildOutputDir, packageManager,
//   frontendPackageManager, hasBuild, backendBuild, port, ecosystemFile,
//   processName, pythonVenv, requirements, backupStrategy → strategyConfig.<same key>
//   systemdGenerate + start → strategyConfig.systemdUnit { generate, start } (systemd only)
//   nginxEnabled, nginxKind, domain, port → strategyConfig.nginx { enabled, kind, domain, webPort (proxy) }
//   sslActivate       → strategyConfig.ssl { activate, includeWww: false }
//   domain            → domain (primary application domain)
//   healthUrl         → healthCheck { url, expectedStatus: 200, timeoutMs: 5000, retries: 3 }
// A recommendation whose value is null is left out of the payload.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const RESERVED_PORTS = Object.freeze([4000, 5173, 5432, 5433, 6379, 27017, 22, 80, 443]);
export const PORT_RANGE = Object.freeze({ min: 8100, max: 8999 });
export const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 60;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_SUBDIRECTORIES = 60;
const CLONE_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_INSPECTIONS = 2;
const RESERVED_SLUGS = new Set(["certbot", "html", "juanos", "default"]);
const DEFAULT_PROJECTS_ROOT = "/srv/juanos/projects";

const FRONTEND_DIRS = ["client", "web", "frontend"];
const BACKEND_DIRS = ["server", "api", "backend"];
const NODE_SERVER_DEPS = ["express", "fastify", "koa", "socket.io", "@hapi/hapi", "hono", "@nestjs/core"];
const ENTRY_CANDIDATES = [
  "server/index.js", "server/index.mjs", "server/index.cjs", "server/server.js", "server/app.js", "server/main.js",
  "server.js", "server.mjs", "server.cjs", "index.js", "index.mjs", "app.js", "main.js",
  "src/server.js", "src/index.js", "src/app.js", "api/index.js", "api/server.js", "backend/index.js", "backend/server.js"
];
// Names read from the repository (depth ≤ 2). Anything else is only listed.
const DETECTION_FILE = new RegExp([
  "^package\\.json$", "^package-lock\\.json$", "^yarn\\.lock$", "^pnpm-lock\\.yaml$",
  "^vite\\.config\\.(?:js|mjs|cjs|ts|mts)$", "^next\\.config\\.(?:js|mjs|cjs|ts)$",
  "^ecosystem\\.config\\.(?:js|cjs|mjs|json)$", "^Dockerfile$",
  "^compose(?:\\.[\\w-]+)?\\.ya?ml$", "^docker-compose(?:\\.[\\w-]+)?\\.ya?ml$",
  "^manage\\.py$", "^requirements[\\w.-]{0,100}\\.txt$", "^pyproject\\.toml$", "^wsgi\\.py$", "^asgi\\.py$"
].join("|"));

// ---------------------------------------------------------------------------
// Repository URL
// ---------------------------------------------------------------------------

const URL_HELP = "Solo se admiten repositorios de GitHub: https://github.com/usuario/repositorio o git@github.com:usuario/repositorio.git";

function inspectionError(message, code, status) {
  return Object.assign(new Error(message), { code, status });
}

// Returns { url, owner, repo } or throws a 400 with a Spanish message.
export function parseGitHubRepositoryUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.length > 500 || /\s/.test(raw) || [...raw].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw inspectionError(`URL no válida. ${URL_HELP}`, "INVALID_REPOSITORY_URL", 400);
  }
  if (/^https?:\/\/[^/]*@/i.test(raw)) {
    throw inspectionError("No incluyas usuario, contraseña ni token en la URL del repositorio.", "INVALID_REPOSITORY_URL", 400);
  }
  const owner = "([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))";
  const repo = "([A-Za-z0-9._-]{1,100}?)";
  const https = raw.match(new RegExp(`^https://github\\.com/${owner}/${repo}(\\.git)?/?$`));
  const ssh = raw.match(new RegExp(`^git@github\\.com:${owner}/${repo}(\\.git)?$`));
  const match = https || ssh;
  if (!match || [".", ".."].includes(match[2])) {
    throw inspectionError(`URL no válida. ${URL_HELP}`, "INVALID_REPOSITORY_URL", 400);
  }
  const suffix = match[3] || "";
  const url = https ? `https://github.com/${match[1]}/${match[2]}${suffix}` : `git@github.com:${match[1]}/${match[2]}${suffix}`;
  return { url, owner: match[1], repo: match[2] };
}

// juanos.juancarloscruz.tech → juancarloscruz.tech; null for localhost, IPs or < 3 labels.
export function baseDomainFromOrigin(appOrigin) {
  let host;
  try {
    host = new URL(appOrigin).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || host === "localhost" || host.endsWith(".localhost") || /^[\d.]+$/.test(host) || host.includes(":")) return null;
  const labels = host.split(".");
  if (labels.length < 3) return null;
  return labels.slice(1).join(".");
}

// ---------------------------------------------------------------------------
// Pure analysis
// ---------------------------------------------------------------------------

export function slugFromRepositoryName(name) {
  const base = String(name || "")
    .replace(/\.git$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 59)
    .replace(/-+$/g, "");
  return base || "app";
}

function humanName(repoName, slug) {
  const words = String(repoName || "")
    .replace(/\.git$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (index > 0 && ["of", "the", "and", "de", "del", "la", "el", "y"].includes(lower)) return lower;
      return word[0].toUpperCase() + word.slice(1);
    });
  const name = words.join(" ").slice(0, 80).trim();
  return name.length >= 2 ? name : slug;
}

function uniqueSlug(base, usedSlugs, usedLocalPaths, projectsRoot) {
  const taken = (candidate) => RESERVED_SLUGS.has(candidate) || usedSlugs.has(candidate) ||
    usedLocalPaths.has(path.posix.join(projectsRoot, candidate));
  if (!taken(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken(candidate)) return candidate;
  }
  throw inspectionError("No se encontró un identificador libre para la aplicación.", "SLUG_UNAVAILABLE", 409);
}

function firstFreePort(blocked) {
  for (let port = PORT_RANGE.min; port <= PORT_RANGE.max; port += 1) if (!blocked.has(port)) return port;
  return null;
}

function toSet(value) {
  if (value instanceof Set) return value;
  return new Set(Array.isArray(value) ? value : []);
}

function rec(value, reason, alternatives) {
  return alternatives && alternatives.length ? { value, reason, alternatives } : { value, reason };
}

function parseJson(content) {
  if (typeof content !== "string") return null;
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Content regexes only look at the first 64 KiB of a file.
const REGEX_WINDOW = 65536;
function head(content) {
  return typeof content === "string" ? content.slice(0, REGEX_WINDOW) : "";
}

function join(dir, file) {
  return dir === "." ? file : `${dir}/${file}`;
}

function packageManagerIn(files, dir) {
  if (typeof files[join(dir, "pnpm-lock.yaml")] !== "undefined") return { value: "pnpm", reason: `Hay pnpm-lock.yaml${dir === "." ? "" : ` en ${dir}/`}.` };
  if (typeof files[join(dir, "yarn.lock")] !== "undefined") return { value: "yarn", reason: `Hay yarn.lock${dir === "." ? "" : ` en ${dir}/`}.` };
  if (typeof files[join(dir, "package-lock.json")] !== "undefined") return { value: "npm", reason: `Hay package-lock.json${dir === "." ? "" : ` en ${dir}/`}.` };
  return { value: "npm", reason: "No hay archivo de bloqueo; se usa npm por defecto." };
}

function dependencies(pkg) {
  return { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
}

function firstExisting(files, names) {
  return names.find((name) => typeof files[name] === "string") || null;
}

// Frontend built by the package.json in `dir`, or null.
function frontendIn(files, dir) {
  const pkg = parseJson(files[join(dir, "package.json")]);
  if (!pkg) return null;
  const deps = dependencies(pkg);
  const buildScript = typeof pkg.scripts?.build === "string" ? pkg.scripts.build : "";
  const viteConfig = firstExisting(files, ["js", "mjs", "cjs", "ts", "mts"].map((ext) => join(dir, `vite.config.${ext}`)));
  if (deps.vite || viteConfig) {
    const outDir = viteConfig ? head(files[viteConfig]).match(/outDir\s*:\s*["'`]([A-Za-z0-9_./-]+)["'`]/)?.[1] : null;
    const safeOut = outDir && !outDir.startsWith("/") && !outDir.split("/").includes("..") ? outDir.replace(/^\.\//, "").replace(/\/$/, "") : null;
    const framework = deps.react ? "Vite + React" : deps.vue ? "Vite + Vue" : deps.svelte ? "Vite + Svelte" : "Vite";
    return {
      dir, kind: "vite", framework, hasBuild: Boolean(buildScript),
      buildOutputDir: safeOut || "dist",
      outputReason: safeOut
        ? `${path.posix.basename(viteConfig)} define build.outDir = ${safeOut}.`
        : `Hay ${viteConfig ? path.posix.basename(viteConfig) : "vite en las dependencias"} y Vite genera dist/.`
    };
  }
  if (deps["react-scripts"]) {
    return { dir, kind: "cra", framework: "Create React App", hasBuild: Boolean(buildScript), buildOutputDir: "build", outputReason: "react-scripts genera build/." };
  }
  if (deps.next) {
    const nextConfig = firstExisting(files, ["js", "mjs", "cjs", "ts"].map((ext) => join(dir, `next.config.${ext}`)));
    const exported = /next\s+export/.test(buildScript) ||
      (nextConfig && /output\s*:\s*["'`]export["'`]/.test(head(files[nextConfig])));
    return {
      dir, kind: exported ? "next-export" : "next-server", framework: "Next.js", hasBuild: Boolean(buildScript),
      buildOutputDir: exported ? "out" : ".next",
      outputReason: exported ? "Next.js con output: 'export' genera out/." : "Next.js con servidor propio."
    };
  }
  return null;
}

function startScriptEntry(pkg) {
  const start = typeof pkg?.scripts?.start === "string" ? pkg.scripts.start.trim() : "";
  if (!start || /[;&|<>`$()"'\\]/.test(start)) return null;
  const tokens = start.split(/\s+/);
  while (tokens.length && /^[A-Z_][A-Z0-9_]*=/.test(tokens[0])) tokens.shift();
  if (tokens[0] !== "node") return null;
  if (!tokens.slice(1).every((token) => /^[A-Za-z0-9_./:=,@+%-]+$/.test(token))) return null;
  const file = tokens.slice(1).find((token) => !token.startsWith("-"));
  return file ? { tokens, file: file.replace(/^\.\//, "") } : null;
}

// Node server whose package.json is in `dir`, or null.
function nodeServerIn(files, dir) {
  const pkg = parseJson(files[join(dir, "package.json")]);
  if (!pkg) return null;
  const deps = dependencies(pkg);
  const serverDeps = NODE_SERVER_DEPS.filter((name) => pkg.dependencies?.[name] || deps[name]);
  const script = startScriptEntry(pkg);
  if (!serverDeps.length && !script) return null;
  const relative = (name) => (dir === "." ? name : name.startsWith(`${dir}/`) ? name.slice(dir.length + 1) : null);
  let entry = null;
  let entryReason = null;
  if (script && typeof files[join(dir, script.file)] !== "undefined") {
    entry = script.file;
    entryReason = `El script start de package.json ejecuta node ${script.file}.`;
  }
  if (!entry && typeof pkg.main === "string") {
    const main = pkg.main.replace(/^\.\//, "");
    if (typeof files[join(dir, main)] !== "undefined" && /^[A-Za-z0-9_./-]+\.(?:c|m)?js$/.test(main) && !main.split("/").includes("..")) {
      entry = main;
      entryReason = `package.json indica main: ${main}.`;
    }
  }
  if (!entry) {
    const found = ENTRY_CANDIDATES.map(relative).filter(Boolean)
      .find((name) => typeof files[join(dir, name)] === "string" && /\b(?:listen|createServer)\s*\(/.test(head(files[join(dir, name)])));
    if (found) {
      entry = found;
      entryReason = `${join(dir, found)} arranca el servidor (listen).`;
    }
  }
  if (!entry) {
    const found = ENTRY_CANDIDATES.map(relative).filter(Boolean).find((name) => typeof files[join(dir, name)] !== "undefined");
    if (found && (found.startsWith("server") || !frontendIn(files, dir))) {
      entry = found;
      entryReason = `Existe ${join(dir, found)}.`;
    }
  }
  return { dir, pkg, serverDeps, script, entry, entryReason, hasBuild: typeof pkg.scripts?.build === "string" };
}

function detectHealthPath(files, candidates) {
  for (const name of candidates.slice(0, 6)) {
    const content = files[name];
    if (typeof content !== "string") continue;
    const match = head(content).match(/["'`](\/api\/health(?:z|check)?|\/health(?:z|check)?|\/api\/status)["'`]/);
    if (match) return { path: match[1], file: name };
  }
  return null;
}

function detectCodePort(files, candidates) {
  for (const name of candidates.slice(0, 6)) {
    const content = files[name];
    if (typeof content !== "string") continue;
    const match = head(content).match(/process\.env\.PORT\s*(?:\|\||\?\?)\s*["'`]?(\d{2,5})/) ||
      head(content).match(/\.listen\(\s*(\d{4,5})\s*[,)]/);
    if (match) return { port: Number(match[1]), file: name };
  }
  return null;
}

function ecosystemIn(files, dir) {
  const name = firstExisting(files, ["config.js", "config.cjs", "config.mjs", "config.json"].map((ext) => join(dir, `ecosystem.${ext}`)));
  if (!name) return null;
  const processName = head(files[name]).match(/\bname["']?\s*:\s*["'`]([A-Za-z0-9][A-Za-z0-9_.@-]{0,199})["'`]/)?.[1] || null;
  return { file: dir === "." ? name : name.slice(dir.length + 1), path: name, processName };
}

function pythonInfo(files, dir) {
  const requirementFiles = Object.keys(files)
    .filter((name) => typeof files[name] === "string" && path.posix.dirname(name) === dir && /^requirements[\w.-]{0,100}\.txt$/.test(path.posix.basename(name)))
    .sort((left, right) => (path.posix.basename(left) === "requirements.txt" ? -1 : 0) - (path.posix.basename(right) === "requirements.txt" ? -1 : 0) || left.localeCompare(right));
  const pyproject = files[join(dir, "pyproject.toml")];
  const requirements = requirementFiles[0] || null;
  const texts = [...requirementFiles.map((name) => files[name]), typeof pyproject === "string" ? pyproject : ""];
  return {
    requirements: requirements ? (dir === "." ? requirements : requirements.slice(dir.length + 1)) : null,
    hasGunicorn: texts.some((text) => /^[ \t]*["']?gunicorn\b/im.test(head(text))),
    hasUvicorn: texts.some((text) => /^[ \t]*["']?uvicorn\b/im.test(head(text))),
    hasPyproject: typeof pyproject === "string"
  };
}

function wsgiModule(files, dir) {
  const prefix = dir === "." ? "" : `${dir}/`;
  const candidates = Object.keys(files).filter((name) => {
    if (!name.startsWith(prefix)) return false;
    const rest = name.slice(prefix.length).split("/");
    return rest.length === 2 && rest[1] === "wsgi.py" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rest[0]);
  }).sort();
  return candidates.length ? candidates[0].slice(prefix.length).split("/")[0] : null;
}

/**
 * @param {Record<string, string | {type: "dir" | "file"}>} files relative path → content (read files) or a marker
 * @param {{ repositoryUrl: string, defaultBranch?: string, baseDomain?: string | null, usedSlugs?: Iterable<string>,
 *   usedPorts?: Iterable<number>, reservedPorts?: Iterable<number>, usedLocalPaths?: Iterable<string>,
 *   usedDomains?: Iterable<string>, projectsRoot?: string, repositoryName?: string }} context
 */
export function analyzeRepository(files, context) {
  // Null prototype: a repository file named __proto__ or constructor is just a key.
  const input = Object.assign(Object.create(null), files && typeof files === "object" ? files : {});
  const repositoryUrl = context.repositoryUrl;
  const repositoryName = context.repositoryName ||
    String(repositoryUrl || "").replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1) || "app";
  const projectsRoot = context.projectsRoot || DEFAULT_PROJECTS_ROOT;
  const usedSlugs = toSet(context.usedSlugs && [...context.usedSlugs]);
  const usedLocalPaths = toSet(context.usedLocalPaths && [...context.usedLocalPaths]);
  const usedDomains = new Set([...(context.usedDomains || [])].map((value) => String(value).toLowerCase()));
  const usedPorts = new Set([...(context.usedPorts || [])].map(Number).filter(Number.isInteger));
  const reservedPorts = new Set([...(context.reservedPorts || RESERVED_PORTS)].map(Number).filter(Number.isInteger));
  const blockedPorts = new Set([...usedPorts, ...reservedPorts]);
  const defaultBranch = context.defaultBranch || "main";
  const detected = [];
  const warnings = [];

  const slugBase = slugFromRepositoryName(repositoryName);
  const slug = uniqueSlug(slugBase, usedSlugs, usedLocalPaths, projectsRoot);
  const name = humanName(repositoryName, slug);
  const recommendations = {
    name: rec(name, `Nombre del repositorio (${repositoryName}).`),
    slug: rec(slug, slug === slugBase
      ? `Nombre del repositorio en minúsculas con guiones.`
      : `${slugBase} ya está en uso; se añade un sufijo.`),
    defaultBranch: rec(defaultBranch, context.defaultBranch
      ? `Es la rama por defecto del repositorio en GitHub.`
      : "No se pudo leer la rama por defecto; se usa main."),
    localPath: rec(path.posix.join(projectsRoot, slug), `Carpeta estándar de JuanOS para ${slug}.`)
  };

  const rootPkg = parseJson(input["package.json"]);
  const hasRootManage = typeof input["manage.py"] !== "undefined";
  const subManage = Object.keys(input).find((key) => /^[^/]+\/manage\.py$/.test(key)) || null;
  const composeFile = Object.keys(input).filter((key) => !key.includes("/") && /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/.test(key)).sort()[0] || null;
  const hasDockerfile = typeof input.Dockerfile !== "undefined";

  // Node: frontend and server, at the root or in a conventional subfolder.
  const frontends = [frontendIn(input, "."), ...FRONTEND_DIRS.map((dir) => frontendIn(input, dir))].filter(Boolean);
  const servers = [nodeServerIn(input, "."), ...BACKEND_DIRS.map((dir) => nodeServerIn(input, dir))].filter(Boolean);
  const frontend = frontends.find((item) => item.kind !== "next-server") || null;
  const nextServer = frontends.find((item) => item.kind === "next-server") || null;
  const server = servers[0] || null;

  let kind = "other";
  if (hasRootManage || (subManage && !rootPkg)) kind = "django";
  else if (server || nextServer) kind = frontend || nextServer ? "fullstack" : "backend";
  else if (frontend) kind = "frontend";
  else if (composeFile || hasDockerfile) kind = "container";

  let applicationType;
  let strategy;
  let workingDirectory = ".";
  let workingReason = "La aplicación está en la raíz del repositorio.";
  let frontendPath = null;
  let frontendPathReason = "No hay un frontend separado que publicar.";
  let backendPath = null;
  let buildOutputDir = null;
  let buildReason = "No hay build de frontend que publicar.";
  let packageManager = null;
  let packageReason = "No es un proyecto Node.";
  let frontendPackageManager = null;
  let hasBuild = false;
  let backendBuild = null;
  let start = null;
  let startReason = "Solo se usa con un servicio systemd.";
  let systemdGenerate = false;
  let needsPort = false;
  let ecosystem = null;
  let entryFiles = [];
  let pythonVenv = null;
  let requirements = null;
  let backupStrategy = null;
  let backupReason = "Solo se usa en aplicaciones Django.";
  let strategyReason = "";
  const strategyAlternatives = [];
  let typeReason = "";

  if (kind === "frontend") {
    applicationType = "frontend";
    strategy = "static_nginx";
    workingDirectory = frontend.dir;
    workingReason = frontend.dir === "." ? "El package.json del frontend está en la raíz." : `El frontend está en ${frontend.dir}/.`;
    buildOutputDir = frontend.buildOutputDir;
    buildReason = frontend.outputReason;
    hasBuild = frontend.hasBuild;
    ({ value: packageManager, reason: packageReason } = packageManagerIn(input, frontend.dir));
    typeReason = `${frontend.framework} sin servidor propio: solo hay que publicar el build.`;
    strategyReason = "Una web estática se publica con Nginx desde /var/www sin proceso en marcha.";
    detected.push(`${frontend.framework} en ${frontend.dir === "." ? "/" : `${frontend.dir}/`}`);
    if (!frontend.hasBuild) warnings.push("El package.json del frontend no tiene script build; revisa la carpeta que se publica.");
  } else if (kind === "backend" || kind === "fullstack") {
    const serverInfo = server || nodeServerIn(input, nextServer.dir) || { dir: nextServer.dir, pkg: null, serverDeps: [], script: null, entry: null, entryReason: null, hasBuild: nextServer.hasBuild };
    needsPort = true;
    workingDirectory = serverInfo.dir;
    backendPath = serverInfo.dir;
    workingReason = serverInfo.dir === "." ? "El servidor arranca desde la raíz del repositorio." : `El servidor tiene su propio package.json en ${serverInfo.dir}/.`;
    ({ value: packageManager, reason: packageReason } = packageManagerIn(input, serverInfo.dir));
    entryFiles = [serverInfo.entry && join(serverInfo.dir, serverInfo.entry), ...ENTRY_CANDIDATES.map((name) => join(serverInfo.dir, name))]
      .filter((name, index, all) => name && typeof input[name] === "string" && all.indexOf(name) === index);
    if (server) {
      const deps = server.serverDeps.length ? ` con ${server.serverDeps.join(", ")}` : "";
      detected.push(`Servidor Node${deps}${server.entry ? ` (${join(server.dir, server.entry)})` : ""}`);
    }
    if (kind === "fullstack") {
      applicationType = "fullstack";
      const front = frontend || nextServer;
      detected.push(`${front.framework} en ${front.dir === "." ? "/" : `${front.dir}/`}`);
      if (frontend && frontend.dir !== serverInfo.dir) {
        frontendPath = frontend.dir;
        frontendPathReason = `El frontend tiene su propio package.json en ${frontend.dir === "." ? "la raíz" : `${frontend.dir}/`}; se construye y se publica por releases.`;
        buildOutputDir = frontend.buildOutputDir;
        buildReason = frontend.outputReason;
        frontendPackageManager = packageManagerIn(input, frontend.dir).value;
        backendBuild = serverInfo.hasBuild;
        hasBuild = frontend.hasBuild;
      } else {
        frontendPathReason = "El frontend está en el mismo package.json que el servidor: un solo build y el servidor lo sirve.";
        buildOutputDir = front.buildOutputDir;
        buildReason = front.outputReason;
        hasBuild = Boolean(serverInfo.hasBuild || front.hasBuild);
      }
      typeReason = `Hay un servidor Node y un frontend ${front.framework}.`;
      if (frontend && !frontend.hasBuild) warnings.push("El package.json del frontend no tiene script build.");
    } else {
      applicationType = "backend";
      hasBuild = Boolean(serverInfo.hasBuild);
      buildReason = hasBuild ? "El package.json tiene script build." : "El servidor no tiene script build.";
      typeReason = "Hay un servidor Node sin frontend propio.";
    }
    if (nextServer && !server) {
      start = "node node_modules/next/dist/bin/next start -p PORT_PLACEHOLDER";
      startReason = "Next.js con servidor se arranca con next start en el puerto elegido.";
    } else if (serverInfo.script && serverInfo.entry === serverInfo.script.file) {
      start = serverInfo.script.tokens.join(" ");
      startReason = `Es el script start de package.json, sin shell.`;
    } else if (serverInfo.entry) {
      start = `node ${serverInfo.entry}`;
      startReason = serverInfo.entryReason;
    } else {
      startReason = "No se encontró el archivo que arranca el servidor; indícalo a mano.";
      warnings.push("No se encontró el archivo de arranque del servidor; indica el comando de arranque.");
    }
    ecosystem = ecosystemIn(input, serverInfo.dir) || (serverInfo.dir !== "." ? ecosystemIn(input, ".") : null);
    strategy = start ? "systemd" : ecosystem ? "pm2" : "systemd";
    systemdGenerate = strategy === "systemd" && Boolean(start);
    strategyReason = strategy === "pm2"
      ? `Hay ${ecosystem.path} y no se encontró cómo arrancar el servidor sin él.`
      : "JuanOS crea un servicio systemd propio (juanos-<slug>.service) que reinicia la app si se cae.";
    if (strategy === "systemd" && ecosystem) {
      strategyAlternatives.push({ value: "pm2", label: "Servidor con PM2", reason: `Hay ${ecosystem.path}.` });
    }
    if (strategy === "pm2") {
      strategyAlternatives.push({ value: "systemd", label: "Servidor con servicio systemd", reason: "Necesita indicar el comando de arranque." });
    }
  } else if (kind === "django") {
    applicationType = "django";
    strategy = "systemd";
    needsPort = true;
    const dir = hasRootManage ? "." : path.posix.dirname(subManage);
    workingDirectory = dir;
    workingReason = dir === "." ? "manage.py está en la raíz." : `manage.py está en ${dir}/.`;
    const python = pythonInfo(input, dir);
    const module = wsgiModule(input, dir);
    pythonVenv = "venv";
    requirements = python.requirements;
    typeReason = `Hay manage.py${python.requirements ? ` y ${python.requirements}` : ""}.`;
    detected.push(`Django (${join(dir, "manage.py")})`);
    if (module) detected.push(`WSGI: ${module}.wsgi`);
    if (!python.requirements) warnings.push(python.hasPyproject
      ? "Solo hay pyproject.toml: el despliegue instala dependencias desde requirements.txt; añádelo."
      : "No se encontró requirements.txt.");
    if (python.hasGunicorn && module) {
      start = `venv/bin/gunicorn ${module}.wsgi -b 127.0.0.1:PORT_PLACEHOLDER`;
      startReason = `gunicorn está en ${python.requirements || "las dependencias"} y ${module}/wsgi.py existe.`;
      systemdGenerate = true;
    } else {
      startReason = python.hasGunicorn ? "No se encontró el módulo wsgi.py; indica el comando." : "gunicorn no está en las dependencias.";
      warnings.push(python.hasGunicorn
        ? "No se encontró <proyecto>/wsgi.py; indica el comando de arranque de gunicorn."
        : "gunicorn no aparece en requirements.txt: añádelo para que JuanOS pueda crear el servicio.");
    }
    strategyReason = "Django se sirve con gunicorn en un servicio systemd creado por JuanOS.";
    backupStrategy = "none";
    backupReason = "Una app Django nueva no tiene backup configurado.";
    warnings.push("Una app Django nueva necesita un backup de base de datos configurado en el servidor antes de migrar; el plan no se generará hasta configurarlo.");
    if (!subManage && hasRootManage && rootPkg && (frontend || server)) {
      detected.push("También hay package.json en la raíz");
    }
  } else if (kind === "container") {
    applicationType = "other";
    strategy = composeFile ? "docker_compose" : "docker";
    needsPort = true;
    typeReason = "Solo se encontró configuración de contenedores.";
    strategyReason = composeFile ? `Hay ${composeFile}.` : "Hay un Dockerfile.";
    if (composeFile && hasDockerfile) strategyAlternatives.push({ value: "docker", label: "Contenedor Docker", reason: "También hay Dockerfile." });
    detected.push(composeFile ? `Docker Compose (${composeFile})` : "Dockerfile");
    warnings.push("Las apps Docker/Compose nuevas necesitan una entrada revisada en el servidor: el alta automática no las admite.");
  } else {
    applicationType = "other";
    strategy = null;
    typeReason = "No se reconoce el tipo de aplicación.";
    strategyReason = "No se pudo deducir cómo se publica; elige una estrategia.";
    warnings.push(Object.keys(input).length
      ? "No se reconoce el tipo de aplicación (no hay package.json, manage.py ni Dockerfile reconocibles)."
      : "El repositorio está vacío o no se pudo leer su contenido.");
    if (typeof input["index.html"] !== "undefined") warnings.push("Hay index.html sin package.json: el despliegue automático necesita un package.json con script build.");
  }
  if (kind !== "container" && (composeFile || hasDockerfile)) {
    detected.push(composeFile ? `También hay ${composeFile}` : "También hay Dockerfile");
  }

  // Port: the default of the server code when it is free, otherwise the first free one.
  let port = null;
  let portReason = "Una web estática no necesita puerto.";
  const portAlternatives = [];
  if (needsPort) {
    const free = firstFreePort(blockedPorts);
    const codePort = kind === "backend" || kind === "fullstack" ? detectCodePort(input, entryFiles) : null;
    const codePortFree = codePort && codePort.port >= 1024 && codePort.port <= 65535 && !blockedPorts.has(codePort.port);
    if (codePortFree) {
      port = codePort.port;
      portReason = `${codePort.file} escucha en ${codePort.port} por defecto y está libre.`;
      if (free) portAlternatives.push({ value: free, label: String(free), reason: "Primer puerto libre de JuanOS; requiere definir PORT." });
    } else {
      port = free;
      portReason = free
        ? `Primer puerto libre entre ${PORT_RANGE.min} y ${PORT_RANGE.max} que no usa otra app.`
        : `No queda ningún puerto libre entre ${PORT_RANGE.min} y ${PORT_RANGE.max}.`;
      if (codePort && kind !== "django") {
        warnings.push(`El servidor usa el puerto ${codePort.port} por defecto (${codePort.file}), que está ocupado o reservado: define PORT=${port} en sus variables.`);
      } else if (kind === "backend" || kind === "fullstack") {
        warnings.push(`Comprueba que el servidor escucha en el puerto ${port} (variable PORT).`);
      }
    }
    if (!free && !codePortFree) warnings.push("No hay puertos libres en el rango de JuanOS; indica uno a mano.");
  }
  if (start) start = start.replace("PORT_PLACEHOLDER", String(port ?? PORT_RANGE.min));

  // Domain and publication.
  const baseDomain = context.baseDomain || null;
  const domain = baseDomain ? `${slug}.${baseDomain}`.toLowerCase() : null;
  if (domain && usedDomains.has(domain)) warnings.push(`El dominio ${domain} ya lo usa otra aplicación; elige otro.`);
  const nginxKind = strategy === "static_nginx" ? "static" : "proxy";
  const nginxEnabled = strategy !== null && Boolean(domain);
  const health = kind === "backend" || kind === "fullstack" ? detectHealthPath(input, entryFiles) : null;
  if (health) detected.push(`Ruta de salud ${health.path} (${health.file})`);
  const healthUrl = domain ? `https://${domain}${health ? health.path : "/"}` : null;

  const serviceName = strategy === "systemd" ? `juanos-${slug}.service`
    : strategy === "pm2" ? ecosystem?.processName || slug : slug;
  const strategyLabels = {
    static_nginx: "Web estática", systemd: "Servidor con servicio systemd", pm2: "Servidor con PM2",
    docker: "Contenedor Docker", docker_compose: "Docker Compose"
  };

  Object.assign(recommendations, {
    applicationType: rec(applicationType, typeReason),
    strategy: rec(strategy, strategyReason, strategyAlternatives),
    workingDirectory: rec(workingDirectory, workingReason),
    frontendPath: rec(frontendPath, frontendPathReason),
    buildOutputDir: rec(buildOutputDir, buildReason),
    packageManager: rec(packageManager, packageReason),
    port: rec(port, portReason, portAlternatives),
    serviceName: rec(serviceName, strategy === "systemd"
      ? "JuanOS crea la unidad con este nombre fijo."
      : strategy === "pm2" ? (ecosystem?.processName ? `Nombre del proceso en ${ecosystem.path}.` : "Nombre del proceso PM2.")
        : "Identificador interno del servicio."),
    systemdGenerate: rec(systemdGenerate, systemdGenerate
      ? "JuanOS crea y mantiene el servicio con el comando de arranque."
      : strategy === "systemd" ? "Falta el comando de arranque para crear el servicio." : "Solo aplica a servicios systemd."),
    start: rec(strategy === "systemd" ? start : null, strategy === "systemd" ? startReason : "Solo se usa con un servicio systemd."),
    nginxEnabled: rec(nginxEnabled, nginxEnabled
      ? `Publica la app en ${domain} con Nginx.`
      : domain ? "Sin estrategia no se puede publicar." : "No se pudo deducir un dominio; indícalo para publicar con Nginx."),
    nginxKind: rec(nginxKind, nginxKind === "static" ? "Nginx sirve los archivos del build." : `Nginx reenvía las peticiones al puerto ${port ?? "de la app"}.`),
    domain: rec(domain, domain ? `Subdominio de ${baseDomain} con el identificador de la app.` : "No se pudo deducir el dominio base de JuanOS; indícalo."),
    sslActivate: rec(nginxEnabled, nginxEnabled ? "Certificado gratuito de Let's Encrypt para HTTPS."
      : domain ? "Sin publicación con Nginx no se activa HTTPS." : "Sin dominio no se puede activar HTTPS."),
    healthUrl: rec(healthUrl, !domain ? "Sin dominio no hay URL que comprobar."
      : health ? `${health.file} define la ruta ${health.path}.` : "No se encontró una ruta de salud; se comprueba la página principal."),
    backupStrategy: rec(backupStrategy, backupReason),
    // Extra values the creation payload needs (not shown as main fields).
    hasBuild: rec(hasBuild, hasBuild ? "El package.json tiene script build." : "No hay script build."),
    backendPath: rec(applicationType === "fullstack" && frontendPath ? backendPath : null,
      applicationType === "fullstack" && frontendPath ? `El servidor se instala en ${backendPath === "." ? "la raíz" : `${backendPath}/`}.` : "Solo con frontend separado."),
    frontendPackageManager: rec(frontendPackageManager, frontendPackageManager ? packageManagerIn(input, frontendPath).reason : "Solo con frontend separado."),
    backendBuild: rec(backendBuild, backendBuild === null ? "Solo con frontend separado." : backendBuild ? "El servidor tiene script build." : "El servidor no tiene script build."),
    ecosystemFile: rec(ecosystem?.file || null, ecosystem ? `Hay ${ecosystem.path}.` : "No hay ecosystem.config."),
    processName: rec(ecosystem ? (ecosystem.processName || slug) : null, ecosystem ? (ecosystem.processName ? `Nombre del proceso en ${ecosystem.path}.` : "Identificador de la app.") : "Solo con PM2."),
    pythonVenv: rec(pythonVenv, pythonVenv ? "Entorno virtual que crea el despliegue." : "Solo en aplicaciones Python."),
    requirements: rec(requirements, requirements ? `Dependencias en ${requirements}.` : "Solo en aplicaciones Python.")
  });
  if (strategy) recommendations.strategy.label = strategyLabels[strategy];

  return { repositoryUrl, defaultBranch, detected, warnings, recommendations };
}

// Builds the POST /api/projects body from the recommendations (or from the
// values the user chose: pass an object of { key: value } overrides).
export function buildCreationPayload(inspection, overrides = {}) {
  const r = inspection.recommendations;
  const v = (key) => (Object.hasOwn(overrides, key) ? overrides[key] : r[key]?.value ?? null);
  const strategy = v("strategy");
  const slug = v("slug");
  const domain = v("domain");
  const port = Number.isInteger(v("port")) ? v("port") : null;
  const processName = strategy === "pm2" ? (v("processName") || slug) : null;
  const generatesUnit = strategy === "systemd" && Boolean(v("systemdGenerate") && v("start"));
  // A generated unit is always juanos-<slug>.service; otherwise the user's choice wins.
  const serviceName = generatesUnit ? `juanos-${slug}.service`
    : strategy === "pm2" ? processName
      : (Object.hasOwn(overrides, "serviceName") && overrides.serviceName) || v("serviceName") || slug;
  const nginxEnabled = Boolean(v("nginxEnabled") && domain);
  const nginxKind = v("nginxKind") || (strategy === "static_nginx" ? "static" : "proxy");
  const usesNode = ["frontend", "backend", "fullstack"].includes(v("applicationType"));
  const strategyConfig = {
    workingDirectory: v("workingDirectory") || ".",
    hasBuild: Boolean(v("hasBuild")),
    ...(usesNode && v("packageManager") ? { packageManager: v("packageManager") } : {}),
    ...(v("buildOutputDir") && v("buildOutputDir") !== ".next" ? { buildOutputDir: v("buildOutputDir") } : {}),
    ...(v("frontendPath") ? { frontendPath: v("frontendPath") } : {}),
    ...(v("frontendPath") && v("backendPath") ? { backendPath: v("backendPath") } : {}),
    ...(v("frontendPath") && v("frontendPackageManager") ? { frontendPackageManager: v("frontendPackageManager") } : {}),
    ...(v("frontendPath") && typeof v("backendBuild") === "boolean" ? { backendBuild: v("backendBuild") } : {}),
    ...(port !== null && strategy !== "static_nginx" ? { port } : {}),
    ...(strategy === "pm2" ? { processName, ...(v("ecosystemFile") ? { ecosystemFile: v("ecosystemFile") } : {}) } : {}),
    ...(strategy === "systemd" ? {
      serviceName,
      systemdUnit: generatesUnit
        ? { generate: true, start: v("start") }
        : { generate: false }
    } : {}),
    nginx: nginxEnabled
      ? { enabled: true, kind: nginxKind, domain, ...(nginxKind === "proxy" && port !== null ? { webPort: port } : {}) }
      : { enabled: false },
    ssl: { activate: Boolean(v("sslActivate") && nginxEnabled), includeWww: false },
    ...(v("applicationType") === "django" ? {
      pythonVenv: v("pythonVenv") || "venv",
      ...(v("requirements") ? { requirements: v("requirements") } : {})
    } : {}),
    ...(v("backupStrategy") ? { backupStrategy: v("backupStrategy") } : {})
  };
  const healthUrl = v("healthUrl");
  return {
    name: v("name"),
    slug,
    localPath: v("localPath"),
    repositoryUrl: inspection.repositoryUrl,
    defaultBranch: v("defaultBranch"),
    deploymentType: ["docker", "docker_compose"].includes(strategy) ? "docker-compose" : "systemd",
    serviceName,
    applicationType: v("applicationType"),
    ...(strategy ? { strategy } : {}),
    strategyConfig,
    ...(domain ? { domain } : {}),
    ...(healthUrl ? { healthCheck: { url: healthUrl, expectedStatus: 200, timeoutMs: 5000, retries: 3 } } : {})
  };
}

// ---------------------------------------------------------------------------
// Git access (no code from the repository is ever executed)
// ---------------------------------------------------------------------------

const GIT_SAFE_CONFIG = [
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "protocol.ssh.allow=always",
  "-c", "protocol.file.allow=never",
  "-c", "protocol.ext.allow=never",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.symlinks=false",
  "-c", "submodule.recurse=false",
  "-c", "core.fsmonitor=false"
];

function processError(code, message, stderr = "") {
  return Object.assign(new Error(message), { code, stderr });
}

// Default runner: git without a shell, no prompts, bounded output and time.
// The process runs in its own group so a timeout, an output limit or an
// abort kills git and every helper it started (remote-https, ssh, index-pack);
// the promise settles only on `close`, once all of them have exited.
// Options: cwd, timeoutMs, maxBytes, input (written to stdin), encoding
// ("utf8" or "buffer") and signal (AbortSignal; its reason is the rejection).
export function runGitCommand(args, {
  cwd = undefined, timeoutMs = COMMAND_TIMEOUT_MS, maxBytes = 2_000_000, input = undefined,
  encoding = "utf8", signal = undefined
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || processError("ABORTED", "aborted"));
      return;
    }
    const child = spawn("git", args, {
      cwd,
      shell: false,
      detached: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME || "/home/webterminal",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/bin/false",
        SSH_ASKPASS: "/bin/false",
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=15",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1",
        LC_ALL: "C",
        // Network settings of the host only (proxy and CA bundle), if any.
        ...Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
          "SSL_CERT_FILE", "GIT_SSL_CAINFO"].filter((key) => process.env[key]).map((key) => [key, process.env[key]]))
      }
    });
    const chunks = [];
    let size = 0;
    let stderr = "";
    let failure = null;
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
      }
    };
    const fail = (error) => {
      if (!failure) failure = error;
      killGroup();
    };
    const onAbort = () => fail(signal.reason || processError("ABORTED", "aborted", stderr));
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => fail(processError("TIMEOUT", "timeout", stderr)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(processError("TOO_LARGE", "output too large", stderr));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("error", (error) => {
      // Without a pid there is no process and no `close` to wait for.
      if (!child.pid) settle(Object.assign(processError("SPAWN", "spawn failed", stderr), { cause: error }));
      else fail(Object.assign(processError("SPAWN", "spawn failed", stderr), { cause: error }));
    });
    child.on("close", (code) => {
      if (failure) return settle(Object.assign(failure, { stderr: failure.stderr || stderr }));
      if (code === 0) {
        const stdout = Buffer.concat(chunks);
        return settle(null, { stdout: encoding === "buffer" ? stdout : stdout.toString("utf8") });
      }
      settle(Object.assign(processError("EXIT", "git failed", stderr), { exitCode: code }));
    });
  });
}

// Maps git failures to Spanish messages; raw stderr is never returned.
export function inspectionFailure(error) {
  if (error?.status && error.code && !["EXIT", "TIMEOUT", "SPAWN", "TOO_LARGE", "ABORTED"].includes(error.code)) return error;
  const stderr = String(error?.stderr || "");
  if (error?.code === "TIMEOUT") {
    return inspectionError("GitHub tardó demasiado en responder. Inténtalo de nuevo en unos minutos.", "REPOSITORY_TIMEOUT", 504);
  }
  if (error?.code === "SPAWN") {
    return inspectionError("Git no está disponible en el servidor de JuanOS.", "GIT_UNAVAILABLE", 500);
  }
  if (/could not resolve host|unable to access|connection timed out|network is unreachable|failed to connect/i.test(stderr) &&
      !/403|401/.test(stderr)) {
    return inspectionError("No se pudo conectar con GitHub. Comprueba la conexión del servidor.", "REPOSITORY_UNREACHABLE", 502);
  }
  if (/not found|authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied|host key verification failed|403|401|does not appear to be a git repository/i.test(stderr)) {
    return inspectionError("No se puede leer el repositorio: no existe o es privado y JuanOS no tiene acceso.", "REPOSITORY_NOT_ACCESSIBLE", 422);
  }
  return inspectionError("No se pudo analizar el repositorio. Revisa la URL e inténtalo de nuevo.", "REPOSITORY_INSPECTION_FAILED", 502);
}

function parseDefaultBranch(stdout) {
  const match = String(stdout).match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m);
  const branch = match?.[1];
  if (!branch || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes("..") || branch.endsWith(".lock") || branch.endsWith("/")) return null;
  return branch;
}

// `git ls-tree -z` → [{ mode, type, object, name }]
function parseTree(stdout) {
  return String(stdout).split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, type, object] = line.slice(0, tab).split(" ");
    return { mode, type, object, name: line.slice(tab + 1) };
  }).filter((entry) => entry.name && /^[0-9a-f]{40,64}$/.test(entry.object || ""));
}

function wantedFile(relativePath) {
  const parts = relativePath.split("/");
  if (parts.length > 2) return false;
  return DETECTION_FILE.test(parts.at(-1)) || ENTRY_CANDIDATES.includes(relativePath);
}

// `git cat-file --batch-check` → Map(object → size) of the blobs present locally.
function parseBatchCheck(stdout) {
  const sizes = new Map();
  for (const line of String(stdout).split("\n")) {
    const [object, type, size] = line.split(" ");
    if (type === "blob" && /^[0-9a-f]{40,64}$/.test(object) && /^\d{1,12}$/.test(size)) sizes.set(object, Number(size));
  }
  return sizes;
}

// `git cat-file --batch` (Buffer) → Map(object → utf8 content).
function parseBatch(buffer) {
  const contents = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline < 0) break;
    const [object, type, size] = buffer.subarray(offset, newline).toString("latin1").split(" ");
    offset = newline + 1;
    if (type !== "blob" || !/^\d{1,12}$/.test(size || "")) continue; // "<object> missing"
    const length = Number(size);
    if (offset + length > buffer.length) break;
    contents.set(object, buffer.subarray(offset, offset + length).toString("utf8"));
    offset += length + 1;
  }
  return contents;
}

function deadlineError() {
  return processError("TIMEOUT", "deadline exceeded");
}

async function collectFiles(run, repoDir, { deadline, signal }) {
  const git = (args, options = {}) => {
    // Hard deadline: no new process once the inspection is out of time.
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(deadlineError());
    return run(["--literal-pathspecs", "-C", repoDir, ...GIT_SAFE_CONFIG, ...args],
      { timeoutMs: Math.min(COMMAND_TIMEOUT_MS, remaining), signal, ...options });
  };
  // Missing (large) blobs must never be fetched: without the remote there is
  // nothing to lazily fetch from (GIT_NO_LAZY_FETCH covers newer git too).
  await git(["config", "--local", "--remove-section", "remote.origin"]);

  const files = Object.create(null);
  const top = parseTree((await git(["ls-tree", "-z", "HEAD"])).stdout).slice(0, 2000);
  const directories = top.filter((entry) => entry.type === "tree" && entry.mode === "040000").slice(0, MAX_SUBDIRECTORIES);
  const blobs = [];
  for (const entry of top) {
    if (entry.type === "tree" && entry.mode === "040000") files[entry.name] = { type: "dir" };
    else if (entry.type === "blob" && ["100644", "100755"].includes(entry.mode)) blobs.push(entry);
    // Symlinks (120000) and submodules (160000) are ignored.
  }
  if (directories.length) {
    const children = parseTree((await git(["ls-tree", "-z", "HEAD", "--", ...directories.map((entry) => `${entry.name}/`)])).stdout)
      .slice(0, 5000);
    for (const entry of children) {
      if (entry.name.split("/").length !== 2) continue;
      if (entry.type === "tree" && entry.mode === "040000") files[entry.name] = { type: "dir" };
      else if (entry.type === "blob" && ["100644", "100755"].includes(entry.mode)) blobs.push(entry);
    }
  }
  for (const entry of blobs) files[entry.name] = { type: "file" };
  const wanted = blobs.filter((entry) => wantedFile(entry.name)).slice(0, MAX_FILES * 2);
  if (!wanted.length) return files;
  const sizes = parseBatchCheck((await git(["cat-file", "--batch-check"], {
    input: wanted.map((entry) => `${entry.object}\n`).join(""), maxBytes: 256 * 1024
  })).stdout);
  // Present blobs (≤ 512 KiB) within the file and byte budgets; the rest stay listed only.
  let total = 0;
  const selected = [];
  for (const entry of wanted) {
    const size = sizes.get(entry.object);
    if (size === undefined || size > MAX_FILE_BYTES || selected.length >= MAX_FILES || total + size > MAX_TOTAL_BYTES) continue;
    if (selected.some((item) => item.object === entry.object)) { selected.push(entry); continue; }
    total += size;
    selected.push(entry);
  }
  if (!selected.length) return files;
  const unique = [...new Set(selected.map((entry) => entry.object))];
  const contents = parseBatch((await git(["cat-file", "--batch"], {
    input: unique.map((object) => `${object}\n`).join(""), encoding: "buffer", maxBytes: MAX_TOTAL_BYTES + 64 * 1024
  })).stdout);
  for (const entry of selected) {
    const content = contents.get(entry.object);
    if (typeof content === "string") files[entry.name] = content;
  }
  return files;
}

// Slugs, paths, ports and domains already used by registered applications.
export async function loadInspectionContext(db, config) {
  const [projects, strategies, domains] = await Promise.all([
    db.query("SELECT slug, local_path AS \"localPath\" FROM projects"),
    db.query("SELECT config FROM deployment_strategies"),
    db.query("SELECT hostname FROM application_domains")
  ]);
  const usedPorts = new Set();
  const usedDomains = new Set(domains.rows.map((row) => String(row.hostname).toLowerCase()));
  const addPort = (value) => {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) usedPorts.add(port);
  };
  for (const row of strategies.rows) {
    const value = row.config && typeof row.config === "object" ? row.config : {};
    addPort(value.port);
    addPort(value.nginx?.webPort);
    addPort(value.nginx?.apiPort);
    if (value.nginx?.domain) usedDomains.add(String(value.nginx.domain).toLowerCase());
    if (value.ssl?.domain) usedDomains.add(String(value.ssl.domain).toLowerCase());
  }
  const projectsRoot = config?.PROJECTS_ROOT || DEFAULT_PROJECTS_ROOT;
  const usedLocalPaths = new Set(projects.rows.map((row) => row.localPath));
  // Folders already on disk (not registered) cannot be cloned into either.
  const existing = await fs.readdir(projectsRoot).catch(() => []);
  for (const name of existing.slice(0, 5000)) usedLocalPaths.add(path.posix.join(projectsRoot, name));
  const reservedPorts = new Set(RESERVED_PORTS);
  if (Number.isInteger(Number(config?.PORT))) reservedPorts.add(Number(config.PORT));
  return {
    usedSlugs: new Set(projects.rows.map((row) => row.slug)),
    usedLocalPaths,
    usedPorts,
    usedDomains,
    reservedPorts,
    projectsRoot,
    baseDomain: baseDomainFromOrigin(config?.APP_ORIGIN)
  };
}

let activeInspections = 0;
const TEMP_PREFIX = "juanos-inspect-";
const STALE_TEMP_MS = 10 * 60_000;
export const DISK_LIMIT_BYTES = 300 * 1024 * 1024;

// Removes temporary clones left behind by a crash (older than 10 minutes).
export async function sweepStaleInspections(tmpRoot = os.tmpdir(), now = Date.now()) {
  const names = await fs.readdir(tmpRoot).catch(() => []);
  for (const name of names) {
    if (!/^juanos-inspect-[A-Za-z0-9]{6}$/.test(name)) continue;
    const target = path.join(tmpRoot, name);
    try {
      const stat = await fs.lstat(target);
      if (stat.isDirectory() && !stat.isSymbolicLink() && now - stat.mtimeMs > STALE_TEMP_MS) {
        await fs.rm(target, { recursive: true, force: true });
      }
    } catch { /* gone or not ours */ }
  }
}

async function directorySize(root, limit) {
  let total = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else {
        const stat = await fs.lstat(target).catch(() => null);
        total += stat ? stat.size : 0;
        if (total > limit) return total;
      }
    }
  }
  return total;
}

// Aborts every running git process when the clone grows beyond the limit.
function watchDiskUsage(directory, controller, limit, intervalMs) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || controller.signal.aborted) return;
    busy = true;
    try {
      if (await directorySize(directory, limit) > limit) {
        controller.abort(inspectionError(
          `El repositorio es demasiado grande para analizarlo (más de ${Math.round(limit / 1024 / 1024)} MB).`,
          "REPOSITORY_TOO_LARGE", 413
        ));
      }
    } finally {
      busy = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

export async function inspectRepository({
  repositoryUrl, config, db, run = runGitCommand, tmpRoot = os.tmpdir(), context: givenContext,
  diskLimitBytes = DISK_LIMIT_BYTES, diskCheckMs = 1000
}) {
  const parsed = parseGitHubRepositoryUrl(repositoryUrl);
  if (activeInspections >= MAX_CONCURRENT_INSPECTIONS) {
    throw inspectionError("Ya hay análisis en curso; espera unos segundos e inténtalo de nuevo.", "INSPECTION_BUSY", 429);
  }
  activeInspections += 1;
  let tempDir = null;
  let stopWatching = () => {};
  try {
    await sweepStaleInspections(tmpRoot);
    const context = givenContext || await loadInspectionContext(db, config);
    const deadline = Date.now() + CLONE_TIMEOUT_MS + 30_000;
    let heads;
    try {
      heads = await run([...GIT_SAFE_CONFIG, "ls-remote", "--symref", parsed.url, "HEAD"],
        { cwd: tmpRoot, timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: 64 * 1024 });
    } catch (error) {
      throw inspectionFailure(error);
    }
    const defaultBranch = parseDefaultBranch(heads.stdout);
    /** @type {Record<string, any>} */
    let files = Object.create(null);
    if (defaultBranch) {
      tempDir = await fs.mkdtemp(path.join(tmpRoot, TEMP_PREFIX));
      await fs.chmod(tempDir, 0o700);
      const repoDir = path.join(tempDir, "repo");
      const controller = new AbortController();
      stopWatching = watchDiskUsage(tempDir, controller, diskLimitBytes, diskCheckMs);
      try {
        if (Date.now() >= deadline) throw deadlineError();
        await run([
          ...GIT_SAFE_CONFIG, "clone", "--depth", "1", "--single-branch", "--no-tags", "--no-checkout",
          "--filter=blob:limit=512k", "--branch", defaultBranch, "--", parsed.url, repoDir
        ], { cwd: tempDir, timeoutMs: Math.min(CLONE_TIMEOUT_MS, deadline - Date.now()), maxBytes: 64 * 1024, signal: controller.signal });
        files = await collectFiles(run, repoDir, { deadline, signal: controller.signal });
      } catch (error) {
        throw inspectionFailure(controller.signal.aborted && controller.signal.reason?.status ? controller.signal.reason : error);
      } finally {
        stopWatching();
      }
    }
    const result = analyzeRepository(files, {
      ...context,
      repositoryUrl: parsed.url,
      repositoryName: parsed.repo,
      defaultBranch: defaultBranch || undefined
    });
    if (!defaultBranch) result.warnings.unshift("El repositorio no tiene commits o no se pudo leer su rama por defecto.");
    // Reference body for POST /api/projects with every recommendation accepted.
    return { ...result, payload: buildCreationPayload(result) };
  } finally {
    stopWatching();
    activeInspections -= 1;
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
