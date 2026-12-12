import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectSchema, strategyConfigSchema } from "@juanos/shared";
import { execFileSync } from "node:child_process";
import {
  analyzeRepository,
  runGitCommand,
  sweepStaleInspections,
  baseDomainFromOrigin,
  buildCreationPayload,
  inspectRepository,
  loadInspectionContext,
  parseGitHubRepositoryUrl,
  RESERVED_PORTS
} from "../src/repository-inspection.js";
import { assertSafeDeploymentPlan, buildDeploymentPlan } from "../src/deployment-plan.js";

const ID = "00000000-0000-4000-8000-000000000042";
const BASE = "juancarloscruz.tech";
const context = (overrides = {}) => ({
  repositoryUrl: "https://github.com/Jcruzb/AgeOfBeasts.git",
  defaultBranch: "main",
  baseDomain: BASE,
  usedSlugs: new Set(["controlants", "juanos"]),
  usedPorts: new Set([8000, 8100]),
  reservedPorts: new Set(RESERVED_PORTS),
  ...overrides
});

const dir = { type: "dir" };
const file = { type: "file" };

const ageOfBeasts = {
  "package.json": JSON.stringify({
    name: "age-of-beasts", type: "module",
    scripts: { dev: "vite", build: "vite build", start: "node server/index.js" },
    dependencies: { express: "^4.19.2", react: "^18.3.1", "react-dom": "^18.3.1", "socket.io": "^4.7.5" },
    devDependencies: { vite: "^5.4.0", "@vitejs/plugin-react": "^4.3.1" }
  }),
  "package-lock.json": "{}",
  "vite.config.js": "import { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [] });\n",
  "index.html": file,
  src: dir,
  "src/main.jsx": file,
  "src/App.jsx": file,
  server: dir,
  "server/index.js": [
    "import express from 'express';",
    "const app = express();",
    "app.get('/api/health', (_req, res) => res.json({ ok: true }));",
    "app.use(express.static('dist'));",
    "const PORT = process.env.PORT || 3001;",
    "app.listen(PORT);"
  ].join("\n")
};

const fixtures = {
  viteStatic: {
    "package.json": JSON.stringify({ scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
    "pnpm-lock.yaml": "lockfileVersion: 9",
    "vite.config.ts": "export default { build: { outDir: 'public-build' } }",
    src: dir
  },
  nodeOnly: {
    "package.json": JSON.stringify({ scripts: { start: "node index.js" }, dependencies: { fastify: "4" } }),
    "yarn.lock": "",
    "index.js": "import Fastify from 'fastify'; const app = Fastify(); app.get('/health', () => 'ok'); app.listen({ port: 8100 });",
    "ecosystem.config.cjs": "module.exports = { apps: [{ name: 'api-tienda', script: 'index.js' }] }"
  },
  clientServer: {
    "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "4" } }),
    "server.js": "const app = require('express')(); app.listen(process.env.PORT ?? 8100);",
    client: dir,
    "client/package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "5" }, dependencies: { react: "18" } }),
    "client/package-lock.json": "{}"
  },
  django: {
    "manage.py": "#!/usr/bin/env python",
    "requirements.txt": "Django==5.0\ngunicorn==22.0\npsycopg[binary]\n",
    tienda: dir,
    "tienda/wsgi.py": "application = None",
    "tienda/settings.py": file
  },
  compose: {
    "docker-compose.yml": "services:\n  web:\n    build: .\n",
    Dockerfile: "FROM node:20"
  },
  empty: {}
};

function assertEveryReason(result) {
  for (const [key, item] of Object.entries(result.recommendations)) {
    assert.ok(item && Object.hasOwn(item, "value"), `${key} sin value`);
    assert.equal(typeof item.reason, "string", `${key} sin reason`);
    assert.ok(item.reason.length > 3, `${key} con reason vacío`);
    for (const alternative of item.alternatives || []) {
      assert.equal(typeof alternative.reason, "string");
      assert.equal(typeof alternative.label, "string");
    }
  }
}

const CONTRACT_KEYS = ["name", "slug", "defaultBranch", "applicationType", "strategy", "localPath", "workingDirectory",
  "frontendPath", "buildOutputDir", "packageManager", "port", "serviceName", "systemdGenerate", "start", "nginxEnabled",
  "nginxKind", "domain", "sslActivate", "healthUrl", "backupStrategy"];

// Fake git: answers ls-remote/clone/ls-tree/cat-file from an in-memory tree.
function fakeGit(tree, { lsRemote, failOn, log = [] } = {}) {
  const blobs = new Map();
  const entries = Object.entries(tree).map(([name, value], index) => {
    const object = String(index + 1).padStart(40, "0");
    if (typeof value === "string") blobs.set(object, value);
    const mode = value?.type === "dir" ? "040000" : value?.type === "symlink" ? "120000" : "100644";
    const type = value?.type === "dir" ? "tree" : "blob";
    return { name, mode, type, object };
  });
  const format = (list) => list.map((entry) => `${entry.mode} ${entry.type} ${entry.object}\t${entry.name}\0`).join("");
  let repoDir = null;
  const read = [];
  const calls = [];
  const run = async (args, options = {}) => {
    log.push(args);
    calls.push({ args, options });
    const command = args.find((arg) => ["ls-remote", "clone", "config", "ls-tree", "cat-file"].includes(arg));
    if (failOn === command) throw Object.assign(new Error("git failed"), { code: "EXIT", stderr: "remote: Repository not found.\nfatal: repository 'https://x' not found" });
    if (failOn === `${command}:timeout`) throw Object.assign(new Error("timeout"), { code: "TIMEOUT", stderr: "" });
    if (command === "ls-remote") return { stdout: lsRemote ?? "ref: refs/heads/main\tHEAD\n" + "a".repeat(40) + "\tHEAD\n" };
    if (command === "clone") {
      repoDir = args.at(-1);
      await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
      return { stdout: "" };
    }
    if (command === "config") return { stdout: "" };
    if (command === "ls-tree") {
      const separator = args.indexOf("--");
      if (separator < 0) return { stdout: format(entries.filter((entry) => !entry.name.includes("/"))) };
      const parents = args.slice(separator + 1).map((value) => value.replace(/\/$/, ""));
      return { stdout: format(entries.filter((entry) => parents.includes(entry.name.split("/")[0]) && entry.name.split("/").length === 2)) };
    }
    if (command === "cat-file") {
      const objects = String(options.input || "").split("\n").filter(Boolean);
      read.push(...objects);
      if (args.includes("--batch-check")) {
        return { stdout: objects.map((object) => blobs.has(object)
          ? `${object} blob ${Buffer.byteLength(blobs.get(object))}` : `${object} missing`).join("\n") + "\n" };
      }
      const parts = objects.map((object) => blobs.has(object)
        ? Buffer.concat([Buffer.from(`${object} blob ${Buffer.byteLength(blobs.get(object))}\n`), Buffer.from(blobs.get(object)), Buffer.from("\n")])
        : Buffer.from(`${object} missing\n`));
      return { stdout: Buffer.concat(parts) };
    }
    throw new Error(`comando inesperado: ${args.join(" ")}`);
  };
  return { run, log, calls, read, get repoDir() { return repoDir; } };
}

async function tempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "juanos-inspect-test-"));
}

// ---------------------------------------------------------------------------
// E1
// ---------------------------------------------------------------------------

test("E1: solo se aceptan URLs de GitHub sin credenciales", async () => {
  for (const url of [
    "file:///etc/passwd", "/srv/juanos/projects/juanos", "../repo", "https://gitlab.com/a/b.git",
    "https://github.com.evil.com/a/b", "https://user:token@github.com/a/b.git", "https://ghp_x@github.com/a/b",
    "ssh://git@github.com/a/b.git", "git@evil.com:a/b.git", "https://github.com/a/b/tree/main",
    "https://github.com/a/..", "https://github.com/a/b.git?x=1", "-uhttps://github.com/a/b", "https://github.com/a/b c",
    "ext::sh -c touch% /tmp/pwned", ""
  ]) {
    assert.throws(() => parseGitHubRepositoryUrl(url), (error) => error.status === 400 && error.code === "INVALID_REPOSITORY_URL", url);
    let ran = false;
    await assert.rejects(inspectRepository({ repositoryUrl: url, context: context(), run: async () => { ran = true; } }),
      (error) => error.status === 400 && /GitHub|URL|token/.test(error.message));
    assert.equal(ran, false, `no debe llamar a git con ${url}`);
  }
  assert.equal(parseGitHubRepositoryUrl(" https://github.com/Jcruzb/AgeOfBeasts/ ").url, "https://github.com/Jcruzb/AgeOfBeasts");
  assert.equal(parseGitHubRepositoryUrl("git@github.com:Jcruzb/AgeOfBeasts.git").url, "git@github.com:Jcruzb/AgeOfBeasts.git");
});

test("E1: el análisis usa git endurecido, no ejecuta nada del repositorio y borra el temporal", async () => {
  const root = await tempRoot();
  const git = fakeGit({ ...ageOfBeasts, "server/link.js": { type: "symlink" } });
  const result = await inspectRepository({ repositoryUrl: "https://github.com/Jcruzb/AgeOfBeasts.git", context: context(), run: git.run, tmpRoot: root });
  assert.equal(result.recommendations.strategy.value, "systemd");
  assert.doesNotThrow(() => projectSchema.parse(result.payload));
  assert.equal(result.payload.strategyConfig.systemdUnit.start, "node server/index.js");
  // Only git is invoked; never npm, node or a shell.
  const clone = git.log.find((args) => args.includes("clone"));
  for (const flag of ["--depth", "--single-branch", "--no-tags", "--no-checkout", "--filter=blob:limit=512k",
    "protocol.file.allow=never", "protocol.ext.allow=never", "core.hooksPath=/dev/null", "core.symlinks=false"]) {
    assert.ok(clone.includes(flag), `falta ${flag}`);
  }
  assert.equal(clone[clone.indexOf("--branch") + 1], "main");
  assert.equal(clone.at(-3), "--");
  for (const flag of ["protocol.allow=never", "protocol.https.allow=always", "protocol.ssh.allow=always"]) assert.ok(clone.includes(flag));
  assert.equal(git.calls.find((call) => call.args.includes("ls-remote")).options.cwd, root);
  // The remote is removed (so nothing is lazily fetched) before any blob is read.
  const removeIndex = git.log.findIndex((args) => args.includes("--remove-section") && args.at(-1) === "remote.origin");
  const firstCat = git.log.findIndex((args) => args.includes("cat-file"));
  assert.ok(removeIndex > 0 && firstCat > removeIndex);
  assert.ok(git.log.filter((args) => args.includes("cat-file")).length <= 2, "una sola pasada --batch-check y --batch");
  assert.ok(git.read.length >= 4 && git.read.length <= 120);
  assert.ok(git.log.every((args) => !args.some((arg) => /\b(?:npm|sh|bash)\b/.test(arg) && !arg.startsWith("protocol."))));
  // Symlinks are never read.
  assert.ok(!git.read.includes(String(Object.keys(ageOfBeasts).length + 1).padStart(40, "0")));
  assert.ok(git.repoDir.startsWith(root));
  await assert.rejects(fs.stat(path.dirname(git.repoDir)), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(root), []);
  await fs.rm(root, { recursive: true, force: true });
});

test("E1: los errores de git se traducen sin stderr y el temporal se borra también al fallar", async () => {
  const root = await tempRoot();
  const cases = [
    ["ls-remote", 422, "REPOSITORY_NOT_ACCESSIBLE"],
    ["clone", 422, "REPOSITORY_NOT_ACCESSIBLE"],
    ["clone:timeout", 504, "REPOSITORY_TIMEOUT"],
    ["ls-tree:timeout", 504, "REPOSITORY_TIMEOUT"]
  ];
  for (const [failOn, status, code] of cases) {
    const git = fakeGit(ageOfBeasts, { failOn });
    await assert.rejects(
      inspectRepository({ repositoryUrl: "https://github.com/Jcruzb/privado", context: context(), run: git.run, tmpRoot: root }),
      (error) => error.status === status && error.code === code && !/fatal|remote:|https:\/\//.test(error.message) && !error.stderr
    );
    assert.deepEqual(await fs.readdir(root), [], `temporal sin borrar tras ${failOn}`);
  }
  await fs.rm(root, { recursive: true, force: true });
});

test("E1: repositorio vacío: sin clon, tipo other y aviso", async () => {
  const git = fakeGit({}, { lsRemote: "" });
  const result = await inspectRepository({ repositoryUrl: "https://github.com/a/vacio", context: context(), run: git.run });
  assert.ok(!git.log.some((args) => args.includes("clone")));
  assert.equal(result.recommendations.applicationType.value, "other");
  assert.ok(result.warnings.length >= 2);
});

// ---------------------------------------------------------------------------
// E2
// ---------------------------------------------------------------------------

test("E2: Age of Beasts (Express + Vite en la raíz) es fullstack con systemd y proxy", () => {
  const result = analyzeRepository(ageOfBeasts, context());
  const r = result.recommendations;
  for (const key of CONTRACT_KEYS) assert.ok(Object.hasOwn(r, key), `falta ${key}`);
  assertEveryReason(result);
  assert.equal(result.repositoryUrl, "https://github.com/Jcruzb/AgeOfBeasts.git");
  assert.equal(result.defaultBranch, "main");
  assert.equal(r.name.value, "Age of Beasts");
  assert.equal(r.slug.value, "age-of-beasts");
  assert.equal(r.localPath.value, "/srv/juanos/projects/age-of-beasts");
  assert.equal(r.applicationType.value, "fullstack");
  assert.equal(r.strategy.value, "systemd");
  assert.equal(r.systemdGenerate.value, true);
  assert.equal(r.start.value, "node server/index.js");
  assert.equal(r.serviceName.value, "juanos-age-of-beasts.service");
  assert.equal(r.nginxEnabled.value, true);
  assert.equal(r.nginxKind.value, "proxy");
  assert.equal(r.domain.value, "age-of-beasts.juancarloscruz.tech");
  assert.equal(r.sslActivate.value, true);
  assert.equal(r.healthUrl.value, "https://age-of-beasts.juancarloscruz.tech/api/health");
  assert.equal(r.port.value, 3001);
  assert.equal(r.packageManager.value, "npm");
  assert.equal(r.buildOutputDir.value, "dist");
  assert.equal(r.frontendPath.value, null);
  assert.equal(r.hasBuild.value, true);
  assert.equal(r.ecosystemFile.value, null);
  assert.ok(result.detected.some((line) => /Vite \+ React/.test(line)));
  assert.ok(result.detected.some((line) => /server\/index\.js/.test(line)));
});

test("E2: Vite estática, Node solo (con PM2 alternativo), cliente separado, Django, Compose y vacío", () => {
  const stat = analyzeRepository(fixtures.viteStatic, context({ repositoryUrl: "https://github.com/a/mi-web" }));
  assertEveryReason(stat);
  assert.equal(stat.recommendations.applicationType.value, "frontend");
  assert.equal(stat.recommendations.strategy.value, "static_nginx");
  assert.equal(stat.recommendations.nginxKind.value, "static");
  assert.equal(stat.recommendations.buildOutputDir.value, "public-build");
  assert.equal(stat.recommendations.packageManager.value, "pnpm");
  assert.equal(stat.recommendations.port.value, null);
  assert.equal(stat.recommendations.start.value, null);

  const node = analyzeRepository(fixtures.nodeOnly, context({ repositoryUrl: "git@github.com:a/api_tienda.git" }));
  assertEveryReason(node);
  assert.equal(node.recommendations.slug.value, "api-tienda");
  assert.equal(node.recommendations.applicationType.value, "backend");
  assert.equal(node.recommendations.strategy.value, "systemd");
  assert.equal(node.recommendations.start.value, "node index.js");
  assert.equal(node.recommendations.hasBuild.value, false);
  assert.equal(node.recommendations.packageManager.value, "yarn");
  assert.deepEqual(node.recommendations.strategy.alternatives.map((item) => item.value), ["pm2"]);
  assert.equal(node.recommendations.processName.value, "api-tienda");
  assert.equal(node.recommendations.ecosystemFile.value, "ecosystem.config.cjs");
  assert.equal(node.recommendations.healthUrl.value, "https://api-tienda.juancarloscruz.tech/health");

  const split = analyzeRepository(fixtures.clientServer, context({ repositoryUrl: "https://github.com/a/tienda" }));
  assertEveryReason(split);
  assert.equal(split.recommendations.applicationType.value, "fullstack");
  assert.equal(split.recommendations.frontendPath.value, "client");
  assert.equal(split.recommendations.backendPath.value, ".");
  assert.equal(split.recommendations.start.value, "node server.js");
  assert.notEqual(split.recommendations.port.value, 8100, "8100 está ocupado");

  const django = analyzeRepository(fixtures.django, context({ repositoryUrl: "https://github.com/a/tienda-django" }));
  assertEveryReason(django);
  assert.equal(django.recommendations.applicationType.value, "django");
  assert.equal(django.recommendations.strategy.value, "systemd");
  assert.equal(django.recommendations.systemdGenerate.value, true);
  assert.equal(django.recommendations.start.value, `venv/bin/gunicorn tienda.wsgi -b 127.0.0.1:${django.recommendations.port.value}`);
  assert.equal(django.recommendations.backupStrategy.value, "none");
  assert.ok(django.warnings.some((line) => /backup/.test(line)));

  const compose = analyzeRepository(fixtures.compose, context({ repositoryUrl: "https://github.com/a/contenedor" }));
  assertEveryReason(compose);
  assert.equal(compose.recommendations.strategy.value, "docker_compose");
  assert.ok(compose.warnings.some((line) => /Docker\/Compose/.test(line)));

  const empty = analyzeRepository(fixtures.empty, context({ repositoryUrl: "https://github.com/a/vacio" }));
  assertEveryReason(empty);
  assert.equal(empty.recommendations.applicationType.value, "other");
  assert.equal(empty.recommendations.strategy.value, null);
  assert.equal(empty.recommendations.nginxEnabled.value, false);
  assert.equal(empty.recommendations.sslActivate.value, false);
  assert.equal(buildCreationPayload(empty).strategyConfig.ssl.activate, false);
  assert.ok(empty.warnings.length >= 1);
});

// ---------------------------------------------------------------------------
// E3
// ---------------------------------------------------------------------------

test("E3: puerto libre (BD y reservados) y slug único", async () => {
  const blocked = new Set([3001, ...Array.from({ length: 20 }, (_, index) => 8100 + index)]);
  const result = analyzeRepository(ageOfBeasts, context({ usedPorts: blocked, usedSlugs: new Set(["age-of-beasts", "age-of-beasts-2"]) }));
  const port = result.recommendations.port.value;
  assert.equal(port, 8120);
  assert.ok(!blocked.has(port) && !RESERVED_PORTS.includes(port));
  assert.ok(result.warnings.some((line) => /3001/.test(line) && /PORT=8120/.test(line)));
  assert.equal(result.recommendations.slug.value, "age-of-beasts-3");
  assert.equal(result.recommendations.domain.value, "age-of-beasts-3.juancarloscruz.tech");
  assert.equal(result.recommendations.serviceName.value, "juanos-age-of-beasts-3.service");
  // A reserved code port (4000) is never recommended.
  const reserved = analyzeRepository({ ...ageOfBeasts, "server/index.js": "app.listen(process.env.PORT || 4000)" }, context());
  assert.equal(reserved.recommendations.port.value, 8101);
  // Reserved slugs are avoided too.
  assert.equal(analyzeRepository({}, context({ repositoryUrl: "https://github.com/a/juanos" })).recommendations.slug.value, "juanos-2");

  // Context from the database: slugs (also archived), local paths, ports and domains.
  const queries = [];
  const db = {
    async query(sql) {
      queries.push(sql);
      if (/FROM projects/.test(sql)) return { rows: [{ slug: "age-of-beasts", localPath: "/srv/juanos/projects/age-of-beasts" }, { slug: "otra", localPath: "/srv/juanos/projects/beasts-manual" }] };
      if (/FROM deployment_strategies/.test(sql)) return { rows: [
        { config: { port: 3001 } }, { config: { nginx: { webPort: "8100", apiPort: 8101, domain: "Otra.Example.com" } } }, { config: {} }, { config: null }
      ] };
      if (/FROM application_domains/.test(sql)) return { rows: [{ hostname: "juancarloscruz.tech" }] };
      throw new Error(sql);
    }
  };
  const loaded = await loadInspectionContext(db, { APP_ORIGIN: "https://juanos.juancarloscruz.tech", PROJECTS_ROOT: "/nonexistent-juanos-root", PORT: 4000 });
  assert.deepEqual([...loaded.usedPorts].sort(), [3001, 8100, 8101]);
  assert.ok(loaded.usedSlugs.has("age-of-beasts"));
  assert.ok(loaded.usedDomains.has("otra.example.com"));
  assert.equal(loaded.baseDomain, "juancarloscruz.tech");
  assert.ok(!queries.some((sql) => /is_active/.test(sql)), "los slugs archivados siguen siendo únicos en la tabla");
  const fromDb = analyzeRepository(ageOfBeasts, { ...loaded, repositoryUrl: "https://github.com/Jcruzb/AgeOfBeasts" });
  assert.equal(fromDb.recommendations.slug.value, "age-of-beasts-2");
  assert.equal(fromDb.recommendations.port.value, 8102);
});

test("E3: dominio base desde APP_ORIGIN", () => {
  assert.equal(baseDomainFromOrigin("https://juanos.juancarloscruz.tech"), "juancarloscruz.tech");
  assert.equal(baseDomainFromOrigin("https://juancarloscruz.tech"), null);
  assert.equal(baseDomainFromOrigin("http://localhost:5173"), null);
  assert.equal(baseDomainFromOrigin("http://127.0.0.1:4000"), null);
  assert.equal(baseDomainFromOrigin("no es url"), null);
  const result = analyzeRepository(ageOfBeasts, context({ baseDomain: null }));
  assert.equal(result.recommendations.domain.value, null);
  assert.equal(result.recommendations.nginxEnabled.value, false);
  assert.equal(result.recommendations.healthUrl.value, null);
  assert.equal(result.recommendations.sslActivate.value, false);
});

// ---------------------------------------------------------------------------
// E4
// ---------------------------------------------------------------------------

function planFor(payload) {
  const parsed = projectSchema.parse(payload);
  const strategyConfig = strategyConfigSchema.parse(parsed.strategyConfig);
  // What POST /api/projects stores, as read back by the planner.
  const generated = parsed.strategy === "systemd" && strategyConfig.systemdUnit?.generate === true;
  const application = {
    id: ID, slug: parsed.slug, localPath: parsed.localPath, repositoryUrl: parsed.repositoryUrl,
    defaultBranch: parsed.defaultBranch, applicationType: parsed.applicationType, strategy: parsed.strategy,
    serviceName: generated ? `juanos-${parsed.slug}.service` : parsed.serviceName,
    strategyConfig, isJuanOS: false, domain: parsed.domain ?? null,
    healthCheck: parsed.healthCheck ?? null, repositoryExists: false, targetCommit: "c".repeat(40)
  };
  const { plan } = buildDeploymentPlan(application, "deploy");
  assert.doesNotThrow(() => assertSafeDeploymentPlan(plan));
  const keys = plan.steps.map((item) => item.stepKey);
  assert.deepEqual(keys.slice(0, 2), ["git-clone", "host-authorize"]);
  assert.ok(keys.includes("health"));
  return { plan, keys, spec: plan.steps[1].input.spec };
}

test("E4: Age of Beasts → payload → schema → plan deploy con host-authorize (systemd)", () => {
  const inspection = analyzeRepository(ageOfBeasts, context());
  const payload = buildCreationPayload(inspection);
  const { keys, spec } = planFor(payload);
  assert.deepEqual(keys, ["git-clone", "host-authorize", "preflight", "port-check", "application-install",
    "application-build", "systemd-restart", "nginx-configure", "nginx-reload", "dns-validate", "http-port",
    "certbot-issue", "deployed-marker", "health"]);
  assert.deepEqual(spec, {
    version: 1, slug: "age-of-beasts", projectPath: "/srv/juanos/projects/age-of-beasts", strategy: "systemd",
    domains: ["age-of-beasts.juancarloscruz.tech"], nginx: { kind: "proxy", webPort: 3001 }, ssl: true,
    static: false, docker: null, compose: null,
    systemd: { service: "juanos-age-of-beasts.service", generate: { start: ["node", "server/index.js"], workingDirectory: "." } },
    port: 3001
  });
});

test("E4: web estática, Node con PM2 (alternativa) y fullstack con cliente separado producen planes válidos", () => {
  const stat = planFor(buildCreationPayload(analyzeRepository(fixtures.viteStatic, context({ repositoryUrl: "https://github.com/a/mi-web" }))));
  assert.ok(stat.keys.includes("publish-static"));
  assert.deepEqual(stat.spec.nginx, { kind: "static" });
  assert.equal(stat.spec.static, true);

  const nodeInspection = analyzeRepository(fixtures.nodeOnly, context({ repositoryUrl: "https://github.com/a/api-tienda" }));
  const pm2 = planFor(buildCreationPayload(nodeInspection, { strategy: nodeInspection.recommendations.strategy.alternatives[0].value }));
  assert.ok(pm2.keys.includes("pm2-reload"));
  assert.ok(!pm2.keys.includes("application-build"));
  assert.equal(pm2.spec.strategy, "pm2");
  assert.equal(pm2.spec.systemd, null);
  assert.equal(pm2.plan.steps.find((item) => item.action === "pm2_reload").input.processName, "api-tienda");

  const systemdNode = planFor(buildCreationPayload(nodeInspection));
  assert.ok(systemdNode.keys.includes("systemd-restart"));

  const split = planFor(buildCreationPayload(analyzeRepository(fixtures.clientServer, context({ repositoryUrl: "https://github.com/a/tienda" }))));
  assert.ok(split.keys.includes("frontend-build") && split.keys.includes("backend-install") && split.keys.includes("publish-static"));
  assert.equal(split.spec.static, true);
});

test("E4: Django y Compose pasan el esquema pero el plan pide configuración (409 conocido)", () => {
  const django = buildCreationPayload(analyzeRepository(fixtures.django, context({ repositoryUrl: "https://github.com/a/tienda-django" })));
  assert.doesNotThrow(() => projectSchema.parse(django));
  const compose = buildCreationPayload(analyzeRepository(fixtures.compose, context({ repositoryUrl: "https://github.com/a/contenedor" })));
  assert.doesNotThrow(() => projectSchema.parse(compose));
  assert.equal(compose.deploymentType, "docker-compose");
});

// ---------------------------------------------------------------------------
// Security hardening
// ---------------------------------------------------------------------------

test("ReDoS: contenidos hostiles de 512 KiB se analizan en menos de 200 ms", () => {
  const size = 512 * 1024;
  const hostile = {
    spaces: " ".repeat(size),
    newlines: "\n".repeat(size),
    mixed: "\n \t".repeat(size / 3),
    name: "name".repeat(size / 4),
    nameColon: "name: ".repeat(size / 6),
    quotes: "name\"'".repeat(size / 6),
    outDir: "outDir: ".repeat(size / 8),
    port: "process.env.PORT || ".repeat(size / 20),
    listen: ".listen(    ".repeat(size / 12),
    health: "'/api/health".repeat(size / 12),
    gunicorn: "\n \t\"gunicor".repeat(size / 12),
    deepJson: "[".repeat(size)
  };
  for (const [label, content] of Object.entries(hostile)) {
    const files = {
      "package.json": content.startsWith("[") ? content : JSON.stringify({ scripts: { start: "node server/index.js", build: content.slice(0, 1000) }, dependencies: { express: "4", vite: "5" } }),
      "vite.config.js": content, "next.config.js": content, "ecosystem.config.js": content,
      "server/index.js": content, "index.js": content, "requirements.txt": content, "pyproject.toml": content,
      "manage.py": "", "app/wsgi.py": content
    };
    const started = process.hrtime.bigint();
    analyzeRepository(files, context());
    const nodeFiles = Object.fromEntries(Object.entries(files).filter(([name]) => name !== "manage.py"));
    analyzeRepository(nodeFiles, context());
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsed < 200, `${label}: ${elapsed.toFixed(1)} ms`);
  }
});

test("Seguridad: nombres de archivo como __proto__ no contaminan el análisis", () => {
  const files = JSON.parse('{"__proto__": "x", "constructor": {"type": "file"}, "package.json": "{}"}');
  assert.doesNotThrow(() => analyzeRepository(files, context()));
  assert.equal({}.polluted, undefined);
});

test("Disco: se aborta el clon por encima del límite y se borra el temporal", async () => {
  const root = await tempRoot();
  const run = async (args, options = {}) => {
    if (args.includes("ls-remote")) return { stdout: "ref: refs/heads/main\tHEAD\n" };
    if (args.includes("clone")) {
      await fs.mkdir(args.at(-1), { recursive: true });
      await fs.writeFile(path.join(args.at(-1), "pack"), Buffer.alloc(4096));
      // Behaves like the real runner: settles when the signal aborts.
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ stdout: "" }), 3000);
        options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
      });
    }
    throw new Error("no debería continuar");
  };
  await assert.rejects(
    inspectRepository({ repositoryUrl: "https://github.com/a/enorme", context: context(), run, tmpRoot: root, diskLimitBytes: 1000, diskCheckMs: 20 }),
    (error) => error.status === 413 && error.code === "REPOSITORY_TOO_LARGE" && /demasiado grande/.test(error.message)
  );
  assert.deepEqual(await fs.readdir(root), []);
  await fs.rm(root, { recursive: true, force: true });
});

test("Temporales: se borran los juanos-inspect-* de más de 10 minutos", async () => {
  const root = await tempRoot();
  await fs.mkdir(path.join(root, "juanos-inspect-OLD123"));
  await fs.mkdir(path.join(root, "juanos-inspect-NEW123"));
  await fs.mkdir(path.join(root, "otra-carpeta"));
  const old = new Date(Date.now() - 11 * 60_000);
  await fs.utimes(path.join(root, "juanos-inspect-OLD123"), old, old);
  await fs.utimes(path.join(root, "otra-carpeta"), old, old);
  await sweepStaleInspections(root);
  assert.deepEqual((await fs.readdir(root)).sort(), ["juanos-inspect-NEW123", "otra-carpeta"]);
  await fs.rm(root, { recursive: true, force: true });
});

test("Runner real: límite de salida mata el grupo y se resuelve al cerrar", async () => {
  await assert.rejects(runGitCommand(["help", "-a"], { maxBytes: 100 }), { code: "TOO_LARGE" });
  await assert.rejects(runGitCommand(["help", "-a"], { timeoutMs: 1 }), (error) => ["TIMEOUT"].includes(error.code));
  const controller = new AbortController();
  controller.abort(Object.assign(new Error("x"), { code: "REPOSITORY_TOO_LARGE", status: 413 }));
  await assert.rejects(runGitCommand(["--version"], { signal: controller.signal }), { code: "REPOSITORY_TOO_LARGE" });
  assert.match((await runGitCommand(["--version"])).stdout, /^git version/);
});

test("Git real: clon local sin remoto, --batch-check y --batch leen solo lo permitido", async () => {
  const work = await tempRoot();
  const source = path.join(work, "source");
  await fs.mkdir(path.join(source, "server"), { recursive: true });
  for (const [name, content] of Object.entries(ageOfBeasts)) {
    if (typeof content !== "string") continue;
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), content);
  }
  await fs.mkdir(path.join(source, "src"), { recursive: true });
  await fs.writeFile(path.join(source, "src/main.jsx"), "export {}");
  await fs.writeFile(path.join(source, "requirements.txt"), "x".repeat(600 * 1024));
  await fs.symlink("/etc/passwd", path.join(source, "server.js"));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
  execFileSync("git", ["init", "-q", "-b", "main", source], { env: gitEnv });
  execFileSync("git", ["-C", source, "add", "-A"], { env: gitEnv });
  execFileSync("git", ["-C", source, "commit", "-q", "-m", "init"], { env: gitEnv });
  const tmp = path.join(work, "tmp");
  await fs.mkdir(tmp);
  const seen = [];
  // Real git for every step; only the network clone is replaced by a local one.
  const run = async (args, options) => {
    seen.push(args);
    if (args.includes("ls-remote")) return { stdout: "ref: refs/heads/main\tHEAD\n" };
    if (args.includes("clone")) {
      const target = args.at(-1);
      await runGitCommand(["clone", "-q", "--no-checkout", source, target], options);
      return { stdout: "" };
    }
    return runGitCommand(args, options);
  };
  const result = await inspectRepository({ repositoryUrl: "https://github.com/Jcruzb/AgeOfBeasts", context: context(), run, tmpRoot: tmp });
  assert.equal(result.recommendations.applicationType.value, "fullstack");
  assert.equal(result.recommendations.start.value, "node server/index.js");
  assert.equal(result.recommendations.healthUrl.value, "https://age-of-beasts.juancarloscruz.tech/api/health");
  assert.ok(seen.some((args) => args.includes("--remove-section")));
  assert.deepEqual(await fs.readdir(tmp), []);
  await fs.rm(work, { recursive: true, force: true });
});

test("Payload: el servicio elegido por el usuario se respeta si JuanOS no crea la unidad", () => {
  const inspection = analyzeRepository(ageOfBeasts, context());
  const manual = buildCreationPayload(inspection, { systemdGenerate: false, serviceName: "beasts.service" });
  assert.equal(manual.serviceName, "beasts.service");
  assert.equal(manual.strategyConfig.serviceName, "beasts.service");
  assert.deepEqual(manual.strategyConfig.systemdUnit, { generate: false });
  assert.doesNotThrow(() => projectSchema.parse(manual));
  // With a generated unit the name stays fixed.
  assert.equal(buildCreationPayload(inspection, { serviceName: "beasts.service" }).serviceName, "juanos-age-of-beasts.service");
  // HTTPS follows Nginx publication.
  assert.equal(buildCreationPayload(inspection, { nginxEnabled: false }).strategyConfig.ssl.activate, false);
});
