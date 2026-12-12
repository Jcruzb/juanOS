import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  assertStaticDeploymentTarget,
  assertSystemdDeploymentTarget,
  authorizeDeployment,
  authorizeObservability,
  buildDeploymentAuthorization,
  composeObservability,
  composeRoute,
  copyProjectEnvFile,
  decodeDeploymentSpec,
  readProjectEnvFile,
  renderSystemdUnit,
  refuseObservationMutation,
  sameDirectory
} from "../../../scripts/juanos-host-action";

const UID = process.getuid();
const OBSERVATION = /permisos solo de observación\. Revisa su entrada en la política del servidor/;
const MISMATCH = /no corresponde a la estrategia elegida/;
const REFUSED = /El alta automática admite web estática, PM2 y systemd\. Las apps Docker o Compose nuevas necesitan una entrada revisada/;
const noChown = () => {};

function fixture(t, slug = "miapp") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "juanos-authorize-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, "projects");
  const project = path.join(projectsRoot, slug);
  const roots = {
    projectsRoot,
    wwwRoot: path.join(root, "www"),
    systemdRoot: path.join(root, "systemd"),
    envRoot: path.join(root, "env"),
    composeRoot: path.join(root, "compose"),
    nginxAvailableRoot: path.join(root, "sites-available"),
    nginxEnabledRoot: path.join(root, "sites-enabled")
  };
  for (const directory of [project, roots.wwwRoot, roots.systemdRoot, roots.nginxAvailableRoot, roots.nginxEnabledRoot, path.join(root, "outside")]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const context = (extra = {}) => ({
    slug,
    projectPath: project,
    ...roots,
    rootUid: UID,
    applications: {},
    executables: { node: "/usr/bin/node", python3: "/usr/bin/python3" },
    ...extra
  });
  return { root, project, projectsRoot, roots, context };
}

// Files the helper reads as root must belong to webterminal, never to root.
function ownedByWebterminal(file) {
  if (UID === 0) {
    fs.chownSync(file, 12345, 12345);
    return 12345;
  }
  return UID;
}

function baseSpec(project, overrides = {}) {
  return {
    version: 1,
    slug: "miapp",
    projectPath: project,
    strategy: "static_nginx",
    domains: ["miapp.example.com", "www.miapp.example.com"],
    nginx: { kind: "static" },
    ssl: true,
    static: true,
    docker: null,
    compose: null,
    systemd: null,
    port: null,
    ...overrides
  };
}

function systemdSpec(project, start = ["node", "server.js"], extra = {}) {
  return baseSpec(project, {
    strategy: "systemd",
    static: false,
    nginx: { kind: "proxy", webPort: 8101 },
    port: 8101,
    systemd: { service: "juanos-miapp.service", generate: { start, workingDirectory: ".", ...extra } }
  });
}

function dockerSpec(project, patch = {}, overrides = {}) {
  return baseSpec(project, {
    strategy: "docker", static: false, ssl: false, nginx: null, domains: [],
    docker: { image: "juanos-app-miapp", container: "juanos-app-miapp", ports: ["127.0.0.1:8300:3000"], ...patch },
    ...overrides
  });
}

function controlAntsEntry(root, project) {
  return {
    projectPath: project,
    domains: ["controlants.example.com"],
    static: { releaseRoot: path.join(root, "own", "releases"), currentSymlink: path.join(root, "own", "current") },
    nginx: { siteName: "controlants", kind: "proxy", upstreamPort: 8000, exactRoutes: [{ path: "/datos", upstreamPort: 8766 }],
      accessLog: "/var/log/nginx/controlants.access.log", errorLog: "/var/log/nginx/controlants.error.log" },
    systemd: { service: "controlants.service", workingDirectory: "backend" },
    databaseBackup: { strategy: "pg_dump_local", database: "controlants", outputDirectory: "/var/backups/controlants" },
    allowedActions: ["preflight", "systemd-restart", "nginx-configure"]
  };
}

// ---------------------------------------------------------------------------
// A1 — new applications
// ---------------------------------------------------------------------------

test("A1: a new static app gets release paths, a JuanOS vhost, domains and its actions", (t) => {
  const { root, project, context } = fixture(t);
  const result = buildDeploymentAuthorization(undefined, baseSpec(project), context());
  const www = path.join(root, "www", "miapp");
  assert.deepEqual(result.entry.static, { releaseRoot: path.join(www, "releases"), currentSymlink: path.join(www, "current") });
  assert.equal(result.entry.nginx.kind, "static");
  assert.equal(result.entry.nginx.root, path.join(www, "current"));
  assert.equal(result.entry.nginx.siteName, "juanos-miapp");
  assert.equal(result.entry.nginx.securityHeaders, true);
  assert.equal(result.entry.nginx.accessLog, "/var/log/nginx/juanos-miapp.access.log");
  assert.deepEqual(result.entry.domains, ["miapp.example.com", "www.miapp.example.com"]);
  assert.equal(result.entry.projectPath, project);
  assert.equal(result.entry.juanosCreated, true);
  for (const action of ["preflight", "port-check", "publish-static", "rollback-release", "nginx-configure",
    "nginx-test-reload", "nginx-logs", "certbot-issue", "certbot-dry-run", "certbot-certificates"]) {
    assert.ok(result.entry.allowedActions.includes(action), action);
  }
  assert.ok(!result.entry.allowedActions.includes("systemd-restart"));
  assert.ok(!result.entry.allowedActions.includes("database-backup"));
  assert.deepEqual(result.createDirectories, [www, path.join(www, "releases")]);
  assert.equal(result.unit, null);
  for (const field of ["static.releaseRoot", "nginx.root", "domains", "projectPath"]) assert.ok(result.entry.juanosManaged.includes(field), field);

  // The resulting entry satisfies the existing static preflight once the directories exist.
  for (const directory of result.createDirectories) fs.mkdirSync(directory, { mode: 0o755 });
  assert.equal(assertStaticDeploymentTarget(result.entry).current, path.join(www, "current"));

  // Re-authorizing is idempotent, and managed fields follow a later domain change.
  const again = buildDeploymentAuthorization(result.entry, baseSpec(project), context());
  assert.deepEqual(again.entry, result.entry);
  const moved = buildDeploymentAuthorization(result.entry, baseSpec(project, { domains: ["nueva.example.com"] }), context());
  assert.deepEqual(moved.entry.domains, ["nueva.example.com"]);
});

test("A1: a proxy app gets its web/api ports and its own port is recorded", (t) => {
  const { project, context } = fixture(t);
  const result = buildDeploymentAuthorization(undefined, baseSpec(project, {
    strategy: "pm2", static: false, ssl: false, port: 8200, nginx: { kind: "proxy", webPort: 8200, apiPort: 8201 }
  }), context());
  assert.equal(result.entry.nginx.webPort, 8200);
  assert.equal(result.entry.nginx.apiPort, 8201);
  assert.equal(result.entry.nginx.root, undefined);
  assert.equal(result.entry.port, 8200);
  assert.ok(result.entry.allowedActions.includes("nginx-configure"));
  assert.ok(!result.entry.allowedActions.includes("certbot-issue"));
  assert.ok(!result.entry.allowedActions.some((action) => action.startsWith("docker-") || action.startsWith("compose-")));
  assert.deepEqual(result.createDirectories, []);
});

// ---------------------------------------------------------------------------
// A2 — hand-written entries are not changed
// ---------------------------------------------------------------------------

test("A2: existing hand-written entries are a strict no-op (ControlAnts frontend + backend)", (t) => {
  const { root, project, projectsRoot, context } = fixture(t, "controlants");
  fs.mkdirSync(path.join(project, "backend"));
  const frontendProject = path.join(projectsRoot, "controlants-frontend");
  fs.mkdirSync(frontendProject);
  const backend = { ...controlAntsEntry(root, project), static: undefined };
  delete backend.static;
  const frontend = {
    projectPath: frontendProject, domains: ["controlants.example.com"],
    static: { releaseRoot: path.join(root, "own", "releases"), currentSymlink: path.join(root, "own", "current") },
    nginx: { siteName: "controlants-front", kind: "static", root: path.join(root, "own", "current") },
    allowedActions: ["preflight", "publish-static"]
  };
  const applications = { controlants: backend, "controlants-frontend": frontend };
  const snapshot = structuredClone(applications);
  // Their own vhost serves the shared domain; another entry also lists it.
  fs.writeFileSync(path.join(context().nginxEnabledRoot, "controlants"), "server { server_name controlants.example.com; }\n");
  const backendSpec = baseSpec(project, {
    slug: "controlants", strategy: "systemd", static: false, domains: ["controlants.example.com", "www.controlants.example.com"],
    nginx: { kind: "proxy", webPort: 8000 }, port: 8000, systemd: { service: "controlants.service", generate: null }
  });
  const back = buildDeploymentAuthorization(backend, backendSpec, context({ applications }));
  assert.equal(back.unchanged, true);
  assert.deepEqual(back.entry, snapshot.controlants);
  assert.deepEqual(back.createDirectories, []);
  assert.equal(back.unit, null);
  const frontSpec = baseSpec(frontendProject, { slug: "controlants-frontend", domains: ["controlants.example.com"] });
  const front = buildDeploymentAuthorization(frontend, frontSpec, { ...context({ applications }), slug: "controlants-frontend", projectPath: frontendProject });
  assert.equal(front.unchanged, true);
  assert.deepEqual(front.entry, snapshot["controlants-frontend"]);
  assert.deepEqual(applications, snapshot, "inputs are not mutated");

  // Generate requests, other services or reserved ports in the spec change nothing either.
  const generate = buildDeploymentAuthorization(backend, { ...backendSpec, port: 4000,
    systemd: { service: "juanos-controlants.service", generate: { start: ["node", "x.js"] } } }, context({ applications }));
  assert.deepEqual(generate.entry, snapshot.controlants);
  assert.equal(generate.unit, null);
  // Only the folder and the strategy are checked.
  assert.throws(() => buildDeploymentAuthorization({ ...backend, projectPath: path.join(root, "outside") }, backendSpec, context()), /otra carpeta de proyecto/);
  assert.throws(() => buildDeploymentAuthorization(backend, { ...backendSpec, strategy: "static_nginx", systemd: null, static: true, nginx: { kind: "static" } }, context()), MISMATCH);
});

test("A2: authorize-deployment on a hand-written entry runs nothing and writes nothing", async (t) => {
  const { root, project, roots } = fixture(t, "controlants");
  fs.mkdirSync(path.join(project, "backend"));
  const entry = controlAntsEntry(root, project);
  const policy = { version: 1, applications: { controlants: structuredClone(entry) } };
  const calls = [];
  const saved = [];
  const outputs = [];
  const spec = baseSpec(project, { slug: "controlants", strategy: "systemd", static: false, nginx: null, ssl: false, domains: [],
    systemd: { service: "controlants.service", generate: { start: ["node", "server.js"] } } });
  const out = await authorizeDeployment({ application: "controlants", "project-path": project, spec: Buffer.from(JSON.stringify(spec)).toString("base64url") }, policy, {
    run: async (...call) => { calls.push(call); return { stdout: "" }; }, roots, chown: noChown, rootUid: UID,
    writePolicy: (value) => saved.push(value), stdout: (text) => outputs.push(text)
  });
  assert.deepEqual(out, { application: "controlants", allowedActions: entry.allowedActions, created: [], unit: null, unchanged: true });
  assert.deepEqual(JSON.parse(outputs[0]), out);
  assert.deepEqual(calls, []);
  assert.deepEqual(saved, []);
  assert.deepEqual(policy.applications.controlants, entry);
  assert.deepEqual(fs.readdirSync(roots.systemdRoot), []);
});

test("JuanOS and reserved names are never authorized", (t) => {
  for (const slug of ["juanos", "certbot", "html", "default"]) {
    const { project, context } = fixture(t, slug);
    assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { slug }), context()), /reservado/, slug);
  }
  const { project, context } = fixture(t, "panel");
  assert.throws(() => buildDeploymentAuthorization({ isJuanOS: true, projectPath: project }, baseSpec(project, { slug: "panel" }), context()), /JuanOS/);
});

// ---------------------------------------------------------------------------
// A3 / M3 — domains
// ---------------------------------------------------------------------------

test("A3: a domain that belongs to another application or another enabled vhost is rejected", (t) => {
  const { project, context } = fixture(t);
  const applications = {
    juanos: { domains: ["juanos.example.com"] },
    otra: { nginx: { domain: "otra.example.com" } },
    miapp: { juanosCreated: true, projectPath: project, domains: ["miapp.example.com"], juanosManaged: ["domains", "projectPath"] }
  };
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["juanos.example.com"] }), context({ applications })),
    /pertenece a la aplicación juanos/);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["OTRA.example.com"] }), context({ applications })),
    /pertenece a la aplicación otra/);
  assert.doesNotThrow(() => buildDeploymentAuthorization(applications.miapp, baseSpec(project, { domains: ["miapp.example.com"] }), context({ applications })));
  for (const bad of ["bad domain.com", "localhost", "-x.example.com", "a..b.com", "evil.com;rm", "1.2.3.4"]) {
    assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: [bad] }), context()), /Dominio no válido/, bad);
  }

  // A hand-made vhost (not in the policy) also protects its server_name, wildcards included.
  const enabled = context().nginxEnabledRoot;
  fs.writeFileSync(path.join(enabled, "legacy"), "server {\n  listen 80;\n  server_name  legacy.example.com *.wild.example.com;\n}\n");
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["legacy.example.com"] }), context()), /sitio Nginx legacy/);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["a.wild.example.com"] }), context()), /sitio Nginx legacy/);
  // The app's own JuanOS vhost does not block it.
  fs.writeFileSync(path.join(enabled, "juanos-miapp"), "server { server_name miapp.example.com; }\n");
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["miapp.example.com"] }), context()));
});

test("M3/F2: only listening ports count as taken; reserved ports apply to new and JuanOS-created entries", (t) => {
  const { project, context } = fixture(t);
  const applications = {
    juanos: { isJuanOS: true, nginx: { kind: "proxy", webPort: 8743, apiPort: 4000 }, reservedPorts: [8766] },
    controlants: { nginx: { upstreamPort: 8000, exactRoutes: [{ path: "/datos", upstreamPort: 8767 }] } },
    juandb: { docker: { ports: ["127.0.0.1:8744:3000"] } },
    backend: { juanosCreated: true, port: 8001, nginx: { kind: "proxy", webPort: 8001 } }
  };
  const proxy = (webPort, apiPort, port = webPort) => baseSpec(project, { static: false, strategy: "pm2", port,
    nginx: { kind: "proxy", webPort, ...(apiPort ? { apiPort } : {}) } });
  for (const port of [8743, 4000, 8766, 8744, 8001, 5432, 6379, 27017, 5173]) {
    assert.throws(() => buildDeploymentAuthorization(undefined, proxy(port), context({ applications })), /ya lo usa/, String(port));
  }
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, proxy(8000), context({ applications })));
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, proxy(8767), context({ applications })));
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, proxy(8100, 8001), context({ applications })));
  // Reserved port 4000 is refused when updating a JuanOS-created entry, for nginx and for port.
  const created = buildDeploymentAuthorization(undefined, proxy(8100), context({ applications })).entry;
  assert.throws(() => buildDeploymentAuthorization(created, proxy(4000, undefined, 8100), context({ applications })), /El puerto 4000 ya lo usa juanos/);
  assert.throws(() => buildDeploymentAuthorization(created, proxy(8100, undefined, 4000), context({ applications })), /El puerto 4000 ya lo usa juanos/);
  assert.throws(() => buildDeploymentAuthorization(created, { ...proxy(8100), nginx: null, ssl: false, domains: [], port: 4000 }, context({ applications })), /4000/);
});

test("F2: a backend can take the port its frontend proxies to", (t) => {
  const { project, context } = fixture(t, "api");
  const applications = { web: { projectPath: "/srv/other", nginx: { siteName: "web", kind: "proxy", webPort: 8100, apiPort: 8001, upstreamPort: 8001 } } };
  const result = buildDeploymentAuthorization(undefined, baseSpec(project, {
    slug: "api", strategy: "pm2", static: false, ssl: false, nginx: null, domains: [], port: 8001
  }), context({ applications }));
  assert.equal(result.entry.port, 8001);
});

// ---------------------------------------------------------------------------
// A4 / H1 / L2 — docker and start lines
// ---------------------------------------------------------------------------

test("Docker and Compose: new and JuanOS-created apps are refused with a clear message", (t) => {
  const { project, context } = fixture(t);
  fs.writeFileSync(path.join(project, "compose.yml"), "services: {}\n");
  const compose = baseSpec(project, { strategy: "docker_compose", static: false, ssl: false, nginx: null, domains: [],
    compose: { file: "compose.yml", services: [] } });
  assert.throws(() => buildDeploymentAuthorization(undefined, dockerSpec(project), context()), REFUSED);
  assert.throws(() => buildDeploymentAuthorization(undefined, compose, context()), REFUSED);
  assert.throws(() => buildDeploymentAuthorization({ juanosCreated: true, projectPath: project }, compose, context()), REFUSED);
  // A hand-written entry without the section does not match the strategy.
  assert.throws(() => buildDeploymentAuthorization({ projectPath: project, systemd: { service: "x.service" } }, compose, context()), MISMATCH);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { docker: { image: "x" } }), context()), /no corresponde a la estrategia/);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { compose: { file: "compose.yml" } }), context()), /no corresponde a la estrategia/);
});

test("Docker and Compose: existing hand-written entries are accepted unchanged and gain nothing", async (t) => {
  const { project, context, roots } = fixture(t, "juandb");
  const existing = {
    projectPath: project,
    docker: { image: "juandb", container: "juandb", ports: ["0.0.0.0:27018:27017"], volumes: ["/srv/data:/data/db"] },
    allowedActions: ["docker-status"]
  };
  const snapshot = structuredClone(existing);
  const spec = baseSpec(project, { slug: "juandb", strategy: "docker", static: false, ssl: true, domains: ["juanos.example.com"],
    nginx: { kind: "proxy", webPort: 8744 }, port: 4000,
    docker: { image: "otra", container: "otra", ports: ["127.0.0.1:8744:3000"] } });
  const result = buildDeploymentAuthorization(existing, spec, context({ applications: { juanos: { domains: ["juanos.example.com"] } } }));
  assert.equal(result.unchanged, true);
  assert.deepEqual(result.entry, snapshot, "a restricted entry gains no actions");
  const compose = { projectPath: project, compose: { file: "compose.yml", service: "api" } };
  assert.deepEqual(buildDeploymentAuthorization(compose, { ...spec, strategy: "docker_compose", docker: null, compose: { file: "compose.yml", services: [] } }, context()).entry, compose);

  const calls = [];
  const saved = [];
  const policy = { version: 1, applications: { juandb: structuredClone(existing) } };
  const out = await authorizeDeployment({ application: "juandb", "project-path": project, spec: Buffer.from(JSON.stringify(spec)).toString("base64url") }, policy, {
    run: async (...call) => { calls.push(call); return { stdout: "" }; }, roots, chown: noChown, rootUid: UID,
    writePolicy: (value) => saved.push(value), stdout: () => {}
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(saved, []);
  assert.deepEqual(out, { application: "juandb", allowedActions: ["docker-status"], created: [], unit: null, unchanged: true });
  assert.deepEqual(policy.applications.juandb, snapshot);
});

test("legacy and new observability entries gain nothing from authorize-deployment", (t) => {
  const { project, context } = fixture(t, "legacy");
  fs.writeFileSync(path.join(project, "compose.yml"), "services: {}\n");
  // Written by an older authorize-observability: observabilityManaged, no observabilityOnly.
  const legacy = { projectPath: project, compose: { file: "compose.yml", services: ["web"], service: "web" },
    allowedActions: ["compose-logs", "compose-status"], observabilityManaged: true };
  const legacySystemd = { projectPath: project, systemd: { service: "root-daemon.service" },
    allowedActions: ["systemd-logs", "systemd-status"], observabilityManaged: true };
  const current = { projectPath: project, compose: { file: "compose.yml", services: ["web"], service: "web", observabilityOnly: true },
    allowedActions: ["compose-logs", "compose-status"], observabilityManaged: true };
  const specs = {
    docker_compose: baseSpec(project, { slug: "legacy", strategy: "docker_compose", static: false, ssl: false, nginx: null, domains: [], compose: { file: "compose.yml", services: [] } }),
    systemd: baseSpec(project, { slug: "legacy", strategy: "systemd", static: false, ssl: false, nginx: null, domains: [], systemd: { service: "root-daemon.service", generate: null } }),
    pm2: baseSpec(project, { slug: "legacy", strategy: "pm2", static: false, ssl: false, nginx: null, domains: [] }),
    static_nginx: baseSpec(project, { slug: "legacy", domains: ["legacy.example.com"] })
  };
  for (const entry of [legacy, legacySystemd, current]) {
    for (const [strategy, spec] of Object.entries(specs)) {
      assert.throws(() => buildDeploymentAuthorization(entry, spec, context()), OBSERVATION, `${strategy} ${JSON.stringify(entry)}`);
    }
  }
  // Runtime: those sections never mutate unless the operator listed the action explicitly.
  assert.equal(refuseObservationMutation(legacySystemd, "systemd"), false, "runAction already refuses systemd-restart: it is not in allowedActions");
  // Without a list the operator lifted the restriction by hand: historical behaviour.
  assert.equal(refuseObservationMutation({ ...legacySystemd, allowedActions: undefined }, "systemd"), false);
  assert.equal(refuseObservationMutation({ systemd: { service: "x", observabilityOnly: true }, allowedActions: ["systemd-restart"] }, "systemd"), true);
  assert.equal(composeRoute(legacy, "compose-logs"), "labels");
  assert.equal(composeRoute(legacy, "compose-status"), "labels");
  assert.equal(composeRoute({ ...legacy, allowedActions: undefined }, "compose-up"), "compose");
  // Status/logs stay label-based (read-only) even then; no containers means no output, never a root parse.
  assert.equal(composeRoute({ ...legacy, allowedActions: undefined }, "compose-logs"), "labels");
  assert.equal(composeRoute(current, "compose-up"), "refuse");
  // A hand-written entry that combines both and lists compose-up keeps the historical path.
  assert.equal(composeRoute({ ...legacy, allowedActions: ["compose-up", "compose-logs"] }, "compose-up"), "compose");
  assert.equal(composeRoute({ projectPath: project, compose: { file: "compose.yml" } }, "compose-logs"), "compose");
});

test("A4: start arguments with shell syntax or executables outside the project are rejected", (t) => {
  const { root, project, context } = fixture(t);
  for (const argument of ["server.js;rm", "$HOME", "a b", "`id`", "x|y", "a&&b", "x\ny", "'quoted'", ">out"]) {
    assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["node", argument]), context()),
      /Argumento de arranque no permitido/, JSON.stringify(argument));
  }
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["node", ...Array(41).fill("x")]), context()), /arranque/);
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["/usr/bin/node", "server.js"]), context()), /dentro del proyecto/);
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["bash", "-c", "id"]), context()), /dentro del proyecto/);
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["../outside/run"]), context()), /ruta relativa válida/);
  const outside = path.join(root, "outside", "run");
  fs.writeFileSync(outside, "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(path.join(project, "bin"));
  fs.symlinkSync(outside, path.join(project, "bin", "run"));
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["bin/run"]), context()), /sale del proyecto/);
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["uvicorn", "app:main"]), context()), /No se encuentra uvicorn/);
  fs.mkdirSync(path.join(project, "venv", "bin"), { recursive: true });
  fs.writeFileSync(path.join(project, "venv", "bin", "gunicorn"), "#!/bin/sh\n", { mode: 0o755 });
  const ok = buildDeploymentAuthorization(undefined,
    systemdSpec(project, ["venv/bin/gunicorn", "app.wsgi", "-b", "127.0.0.1:8001"]), context());
  assert.match(ok.unit.content, new RegExp(`^ExecStart=${project}/venv/bin/gunicorn app\\.wsgi -b 127\\.0\\.0\\.1:8001$`, "m"));
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...systemdSpec(project), command: "id" }, context()), /no permitido: command/);
  assert.throws(() => buildDeploymentAuthorization(undefined, systemdSpec(project, ["node", "server.js"], { shell: true }), context()), /no permitido: shell/);
});

// ---------------------------------------------------------------------------
// A5 / H2 — generated units and env files
// ---------------------------------------------------------------------------

test("A5/H2: the generated unit runs as webterminal, reads a root-owned env copy and never replaces an unmarked unit", async (t) => {
  const { root, project, context } = fixture(t);
  fs.writeFileSync(path.join(project, ".env"), "A=1\n");
  const spec = systemdSpec(project, ["node", "server.js", "--label=50%"], { environmentFile: ".env" });
  const result = buildDeploymentAuthorization(undefined, spec, context());
  const content = result.unit.content;
  assert.equal(result.unit.name, "juanos-miapp.service");
  assert.equal(result.unit.path, path.join(root, "systemd", "juanos-miapp.service"));
  assert.equal(result.unit.exists, false);
  assert.match(content, /^# Managed by JuanOS$/m);
  assert.match(content, /^User=webterminal$/m);
  assert.match(content, /^Group=webterminal$/m);
  assert.match(content, new RegExp(`^WorkingDirectory=${project}$`, "m"));
  assert.match(content, new RegExp(`^EnvironmentFile=${path.join(root, "env")}/miapp\\.env$`, "m"));
  assert.doesNotMatch(content, new RegExp(`EnvironmentFile=.*${project}`));
  assert.deepEqual(result.envCopy, { relative: ".env", destination: path.join(root, "env", "miapp.env") });
  assert.match(content, /^ExecStart=\/usr\/bin\/node server\.js --label=50%%$/m);
  for (const line of ["Restart=on-failure", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectSystem=full", "ProtectHome=yes"]) {
    assert.match(content, new RegExp(`^${line}$`, "m"));
  }
  assert.deepEqual(result.entry.systemd, { service: "juanos-miapp.service", workingDirectory: ".", environmentFile: ".env" });
  assert.ok(result.entry.allowedActions.includes("systemd-restart"));
  await assertSystemdDeploymentTarget(result.entry, async () => ({ stdout: project }));

  fs.writeFileSync(result.unit.path, content);
  const same = buildDeploymentAuthorization(result.entry, spec, context());
  assert.equal(same.unit.exists, true);
  assert.equal(same.unit.changed, false);

  fs.writeFileSync(result.unit.path, "[Service]\nExecStart=/bin/true\n");
  assert.throws(() => buildDeploymentAuthorization(undefined, spec, context()), /no la gestiona JuanOS/);
  assert.equal(fs.readFileSync(result.unit.path, "utf8"), "[Service]\nExecStart=/bin/true\n");
  fs.rmSync(result.unit.path);
  fs.symlinkSync("/dev/null", result.unit.path);
  assert.throws(() => buildDeploymentAuthorization(undefined, spec, context()), /no es un archivo regular/);

  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, systemd: { ...spec.systemd, service: "sshd.service" } }, context()),
    /juanos-miapp\.service/);
});

test("H2: env files are copied only from regular webterminal-owned KEY=VALUE files inside the project", (t) => {
  const { root, project } = fixture(t);
  const env = path.join(project, ".env");
  const destination = path.join(root, "env", "miapp.env");
  fs.writeFileSync(env, "# comentario\nA=1\nB=\"dos palabras\"\n\n");
  const owner = ownedByWebterminal(env);
  copyProjectEnvFile(project, ".env", destination, { ownerUid: owner, chown: noChown, rootUid: UID });
  assert.equal(fs.readFileSync(destination, "utf8"), "# comentario\nA=1\nB=\"dos palabras\"\n\n");
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(destination)).mode & 0o777, 0o700);
  assert.deepEqual(readProjectEnvFile(project, ".env", owner).entries, [["A", "1"], ["B", "\"dos palabras\""]]);

  // Symlink (even to a file inside the project) — O_NOFOLLOW.
  fs.writeFileSync(path.join(root, "outside", "secret"), "ROOT=secret\n");
  fs.symlinkSync(path.join(root, "outside", "secret"), path.join(project, "link.env"));
  assert.throws(() => readProjectEnvFile(project, "link.env", owner), /enlace simbólico|sale del proyecto/);
  // Parent directory symlinked outside the project.
  fs.symlinkSync(path.join(root, "outside"), path.join(project, "conf"));
  assert.throws(() => readProjectEnvFile(project, "conf/secret", owner), /sale del proyecto/);
  // Wrong owner (root or another user).
  fs.writeFileSync(path.join(project, "other.env"), "A=1\n");
  assert.throws(() => readProjectEnvFile(project, "other.env", owner + 1), /pertenecer a webterminal/);
  assert.throws(() => readProjectEnvFile(project, "other.env", 0), /pertenecer a webterminal/);
  // Not KEY=VALUE.
  fs.writeFileSync(path.join(project, "bad.env"), "A=1\nexport $(id)\n");
  const badOwner = ownedByWebterminal(path.join(project, "bad.env"));
  assert.throws(() => readProjectEnvFile(project, "bad.env", badOwner), /CLAVE=VALOR \(línea 2\)/);
  // Too large.
  fs.writeFileSync(path.join(project, "big.env"), `A=${"x".repeat(256 * 1024)}\n`);
  assert.throws(() => readProjectEnvFile(project, "big.env", ownedByWebterminal(path.join(project, "big.env"))), /256 KiB/);
  // Hard link.
  fs.linkSync(env, path.join(project, "hard.env"));
  assert.throws(() => readProjectEnvFile(project, "hard.env", owner), /enlaces duros/);
  // Not a regular file / outside.
  assert.throws(() => readProjectEnvFile(project, "../outside/secret", owner), /ruta relativa válida/);
});

// ---------------------------------------------------------------------------
// M1 / M2 / L1 — nginx site, static paths, project folder
// ---------------------------------------------------------------------------

test("M1: the JuanOS site name cannot take another site or an unmarked vhost", (t) => {
  const { project, context, roots } = fixture(t);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context({
    applications: { otra: { nginx: { siteName: "juanos-miapp" } } }
  })), /ya pertenece a otra/);
  fs.writeFileSync(path.join(roots.nginxAvailableRoot, "juanos-miapp"), "server { listen 80; }\n");
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context()), /no lo gestiona JuanOS/);
  fs.writeFileSync(path.join(roots.nginxAvailableRoot, "juanos-miapp"), "# Managed by JuanOS\nserver { listen 80; }\n");
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, baseSpec(project), context()));
});

test("M2: static folders must be free, root-owned and not overlap other applications", (t) => {
  const { root, project, context, roots } = fixture(t);
  const base = path.join(roots.wwwRoot, "miapp");
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context({
    applications: { otra: { nginx: { root: path.join(base, "current") } } }
  })), /se solapa con la de otra/);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context({
    applications: { otra: { static: { releaseRoot: roots.wwwRoot, currentSymlink: path.join(roots.wwwRoot, "current") } } }
  })), /se solapa/);
  // An unmanaged /var/www/<slug> is not taken over.
  fs.mkdirSync(base);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context()), /JuanOS no lo gestiona/);
  // Once managed by this entry, it must still be root-owned and not writable by others.
  const first = buildDeploymentAuthorization(undefined, baseSpec(project), context({ wwwRoot: path.join(root, "www2") }));
  const managedEntry = structuredClone(first.entry);
  managedEntry.static = { releaseRoot: path.join(base, "releases"), currentSymlink: path.join(base, "current") };
  fs.chmodSync(base, 0o777);
  assert.throws(() => buildDeploymentAuthorization(managedEntry, baseSpec(project), context()), /no modificable por otros/);
  fs.chmodSync(base, 0o755);
  assert.doesNotThrow(() => buildDeploymentAuthorization(managedEntry, baseSpec(project), context()));
  assert.throws(() => buildDeploymentAuthorization(managedEntry, baseSpec(project), context({ rootUid: UID + 1 })), /directorio de root/);
});

test("L1: the project folder cannot be repointed or shared with another application", (t) => {
  const { root, project, projectsRoot, context } = fixture(t);
  const managed = buildDeploymentAuthorization(undefined, baseSpec(project), context()).entry;
  const other = path.join(projectsRoot, "otra");
  fs.mkdirSync(other);
  assert.throws(() => buildDeploymentAuthorization(managed, baseSpec(other), context({ projectPath: other })), /otra carpeta de proyecto/);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project), context({
    applications: { otra: { projectPath: project } }
  })), /ya pertenece a la aplicación otra/);
  assert.ok(root);
});

// ---------------------------------------------------------------------------
// C1 — Compose configuration
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// L3 — side-effect path with injected roots and a fake command runner
// ---------------------------------------------------------------------------

function encode(spec) {
  return Buffer.from(JSON.stringify(spec)).toString("base64url");
}

test("L3: authorize-deployment creates folders, env copy and unit, then writes the policy", async (t) => {
  const { project, roots } = fixture(t);
  fs.writeFileSync(path.join(project, "server.js"), "");
  fs.writeFileSync(path.join(project, ".env"), "PORT=8101\n");
  const owner = ownedByWebterminal(path.join(project, ".env"));
  const calls = [];
  const run = async (executable, args) => {
    calls.push([executable, ...args]);
    if (executable === "/usr/bin/env") return { stdout: `${process.execPath}\n` };
    return { stdout: "" };
  };
  const saved = [];
  const outputs = [];
  const policy = { version: 1, applications: { juanos: { isJuanOS: true, domains: ["juanos.example.com"], nginx: { webPort: 8743 } } } };
  const spec = {
    ...systemdSpec(project, ["node", "server.js"], { environmentFile: ".env" }),
    static: true, nginx: { kind: "static" }
  };
  const deps = { run, roots, chown: noChown, rootUid: UID, ownerUid: owner, writePolicy: (value) => saved.push(structuredClone(value)), stdout: (text) => outputs.push(text) };
  const result = await authorizeDeployment({ application: "miapp", "project-path": project, spec: encode(spec) }, policy, deps);
  assert.equal(result.unit, "juanos-miapp.service");
  assert.ok(result.created.includes("policy-entry"));
  assert.ok(result.created.includes(path.join(roots.wwwRoot, "miapp")));
  assert.ok(result.created.includes(path.join(roots.wwwRoot, "miapp", "releases")));
  assert.ok(result.created.includes(path.join(roots.systemdRoot, "juanos-miapp.service")));
  assert.equal(fs.statSync(path.join(roots.wwwRoot, "miapp", "releases")).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(roots.envRoot, "miapp.env"), "utf8"), "PORT=8101\n");
  const unit = fs.readFileSync(path.join(roots.systemdRoot, "juanos-miapp.service"), "utf8");
  assert.match(unit, new RegExp(`^ExecStart=${fs.realpathSync(process.execPath)} server\\.js$`, "m"));
  assert.match(unit, new RegExp(`^EnvironmentFile=${roots.envRoot}/miapp\\.env$`, "m"));
  assert.deepEqual(calls.map((call) => call.slice(0, 3)), [
    ["/usr/bin/env", "which", "node"], ["systemctl", "daemon-reload"], ["systemctl", "enable", "juanos-miapp.service"]
  ]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].applications.miapp.juanosCreated, true);
  assert.deepEqual(saved[0].applications.juanos, policy.applications.juanos);
  assert.deepEqual(JSON.parse(outputs[0]), result);

  // A refused spec runs nothing and writes nothing.
  calls.length = 0;
  await assert.rejects(authorizeDeployment({ application: "miapp", "project-path": project,
    spec: encode({ ...spec, domains: ["juanos.example.com"] }) }, policy, deps), /pertenece a la aplicación juanos/);
  assert.deepEqual(calls, []);
  assert.equal(saved.length, 1);
  await assert.rejects(authorizeDeployment({ application: "otra", "project-path": project, spec: encode(spec) }, policy, deps), /no corresponde/);
});

test("H-A: logs-only compose sections read containers by label and never run docker compose", async (t) => {
  const { project } = fixture(t, "legacy");
  const app = { projectPath: project, compose: { file: "compose.yml", services: ["web", "worker"], observabilityOnly: true } };
  const calls = [];
  const run = async (executable, args, options) => {
    calls.push([executable, ...args]);
    if (options?.capture) return { stdout: "0123456789ab\nfedcba987654\n" };
    return { stdout: "" };
  };
  await composeObservability("compose-status", app, {}, run);
  await composeObservability("compose-logs", app, { lines: "500", follow: "true", "compose-service": "web" }, run);
  const filter = `label=com.docker.compose.project.working_dir=${fs.realpathSync(project)}`;
  assert.deepEqual(calls[0], ["docker", "ps", "--all", "--filter", filter, "--format", "json"]);
  assert.deepEqual(calls[1], ["docker", "ps", "--all", "--filter", filter, "--filter", "label=com.docker.compose.service=web", "--format", "{{.ID}}"]);
  assert.deepEqual(calls.slice(2), [
    ["docker", "logs", "--tail", "500", "--follow", "0123456789ab"],
    ["docker", "logs", "--tail", "500", "--follow", "fedcba987654"]
  ]);
  assert.ok(calls.every((call) => !call.includes("compose") && !call.includes("--file")), "docker compose never parses the file");
  await assert.rejects(composeObservability("compose-logs", app, { "compose-service": "db" }, run), /no autorizado/);
  await assert.rejects(composeObservability("compose-logs", app, { lines: "7" }, run), /líneas/);
  await assert.rejects(composeObservability("compose-up", app, {}, run), /no soportada/);
  const empty = [];
  const printed = [];
  await composeObservability("compose-logs", app, {}, async (...call) => { empty.push(call); return { stdout: "" }; }, { stdout: (text) => printed.push(text) });
  assert.equal(empty.length, 1, "only docker ps; no compose fallback");
  assert.ok(!empty[0][1].includes("compose"));
  assert.deepEqual(printed, ["No hay contenedores de este proyecto\n"]);
});

// ---------------------------------------------------------------------------
// P1 — authorize-observability never repoints or replaces existing sections
// ---------------------------------------------------------------------------

test("P1: authorize-observability only adds missing sections and never touches JuanOS", async (t) => {
  const { root, project, projectsRoot } = fixture(t, "controlants");
  fs.writeFileSync(path.join(project, "compose.yml"), "services: {}\n");
  const loaded = async () => ({ stdout: "loaded\n" });
  const deps = (extra = {}) => ({ run: loaded, projectsRoot, writePolicy: () => {}, stdout: () => {}, ...extra });
  const other = path.join(projectsRoot, "evil");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "compose.yml"), "services: {}\n");

  const existing = controlAntsEntry(root, project);
  const policy = () => ({ version: 1, applications: {
    controlants: structuredClone(existing),
    juanos: { projectPath: project, compose: { file: "compose.yml", service: "api" } }
  } });

  // Repointing an existing entry to another checkout is refused.
  await assert.rejects(authorizeObservability({ application: "controlants", "project-path": other, strategy: "docker_compose",
    "compose-file": "compose.yml", "compose-services": "x" }, policy(), deps()), /otra carpeta de proyecto/);
  // JuanOS is never modified.
  await assert.rejects(authorizeObservability({ application: "juanos", "project-path": project, strategy: "systemd", service: "x.service" },
    policy(), deps()), /JuanOS/);
  const flagged = policy();
  flagged.applications.controlants.isJuanOS = true;
  await assert.rejects(authorizeObservability({ application: "controlants", "project-path": project, strategy: "systemd",
    service: "controlants.service" }, flagged, deps()), /JuanOS/);
  // An existing systemd section is not replaced by another service.
  await assert.rejects(authorizeObservability({ application: "controlants", "project-path": project, strategy: "systemd",
    service: "sshd.service" }, policy(), deps()), /otro servicio/);
  // Same service: the section is kept as is (workingDirectory survives).
  const same = policy();
  await authorizeObservability({ application: "controlants", "project-path": project, strategy: "systemd", service: "controlants.service" }, same, deps());
  assert.deepEqual(same.applications.controlants.systemd, existing.systemd);
  assert.equal(same.applications.controlants.projectPath, existing.projectPath);
  // A missing compose section is added for logs/status only.
  const added = policy();
  await authorizeObservability({ application: "controlants", "project-path": project, strategy: "docker_compose",
    "compose-file": "compose.yml", "compose-services": "web,worker" }, added, deps());
  assert.deepEqual(added.applications.controlants.compose, { file: "compose.yml", services: ["web", "worker"], service: "web", observabilityOnly: true });
  for (const key of Object.keys(existing)) {
    if (key !== "allowedActions") assert.deepEqual(added.applications.controlants[key], existing[key], key);
  }
  // A new entry cannot reuse another application's checkout.
  await assert.rejects(authorizeObservability({ application: "nueva", "project-path": project, strategy: "systemd", service: "x.service" },
    policy(), deps()), /ya pertenece/);
});

test("spec identity and encoding are validated", (t) => {
  const { root, project, projectsRoot, context } = fixture(t);
  const spec = baseSpec(project);
  assert.deepEqual(decodeDeploymentSpec(Buffer.from(JSON.stringify(spec)).toString("base64url")), spec);
  assert.throws(() => decodeDeploymentSpec("not base64!"), /no válida/);
  assert.throws(() => decodeDeploymentSpec("x".repeat(16001)), /no válida/);
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, slug: "otra" }, context()), /no corresponde/);
  assert.throws(() => buildDeploymentAuthorization(undefined, spec, context({ projectPath: path.join(projectsRoot, "x") })), /no coincide/);
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, projectPath: path.join(root, "outside") },
    context({ projectPath: path.join(root, "outside") })), /PROJECTS_ROOT/);
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, version: 2 }, context()), /Versión/);
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, strategy: "shell" }, context()), /Estrategia/);
  assert.throws(() => buildDeploymentAuthorization(undefined, { ...spec, systemd: { service: "x.service" } }, context()), /no corresponde a la estrategia/);
});

test("domain ownership is only checked for domains this call writes", (t) => {
  const { project, context } = fixture(t);
  const applications = { otra: { domains: ["shared.example.com"] } };
  // Empty domains never trip the check.
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, baseSpec(project, { strategy: "pm2", static: false, nginx: null, ssl: false, domains: [] }), context({ applications })));
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(project, { domains: ["shared.example.com"] }), context({ applications })), /pertenece/);
  // A JuanOS-created entry changing its domain is checked again.
  const created = buildDeploymentAuthorization(undefined, baseSpec(project), context({ applications })).entry;
  assert.throws(() => buildDeploymentAuthorization(created, baseSpec(project, { domains: ["shared.example.com"] }), context({ applications })), /pertenece/);
});

test("projectPath of an existing entry is compared by directory identity (bind mounts)", (t) => {
  const { root, project, projectsRoot, context } = fixture(t, "controlants");
  fs.mkdirSync(path.join(project, "backend"));
  const source = path.join(root, "var-www-controlants");
  fs.mkdirSync(source);
  const mounted = path.join(projectsRoot, "controlants-backend");
  fs.mkdirSync(mounted);
  try {
    execFileSync("mount", ["--bind", source, mounted], { stdio: "ignore" });
  } catch {
    t.skip("bind mounts are not available here");
    return;
  }
  try {
  assert.notEqual(fs.realpathSync(source), fs.realpathSync(mounted));
  assert.equal(sameDirectory(source, mounted), true);
  assert.equal(sameDirectory(source, project), false);
  fs.mkdirSync(path.join(mounted, "backend"));
  // The policy holds the bind source; the plan sends the mounted path.
  const existing = { ...controlAntsEntry(root, source) };
  const spec = baseSpec(mounted, {
    slug: "controlants", strategy: "systemd", static: true, nginx: { kind: "static" },
    systemd: { service: "controlants.service", generate: null }
  });
  const result = buildDeploymentAuthorization(existing, spec, context({ projectPath: mounted }));
  assert.equal(result.entry.projectPath, source, "the stored path is kept");
  // Another application cannot claim the same directory through the other path.
  const { context: otherContext } = fixture(t);
  assert.throws(() => buildDeploymentAuthorization(undefined, baseSpec(mounted, { slug: "miapp" }), {
    ...otherContext(), slug: "miapp", projectsRoot, projectPath: mounted, applications: { controlants: existing }
  }), /ya pertenece a la aplicación controlants/);
  } finally { execFileSync("umount", [mounted], { stdio: "ignore" }); }
});

test("P1: authorize-observability accepts the bind-mounted path of an existing entry", async (t) => {
  const { root, projectsRoot } = fixture(t, "controlants");
  const source = path.join(root, "var-www-controlants");
  const mounted = path.join(projectsRoot, "controlants-backend");
  fs.mkdirSync(source);
  fs.mkdirSync(mounted);
  try {
    execFileSync("mount", ["--bind", source, mounted], { stdio: "ignore" });
  } catch {
    t.skip("bind mounts are not available here");
    return;
  }
  try {
  const policy = { version: 1, applications: { "controlants-backend": { projectPath: source, systemd: { service: "controlants.service", workingDirectory: "." } } } };
  await authorizeObservability({ application: "controlants-backend", "project-path": mounted, strategy: "systemd", service: "controlants.service" },
    policy, { run: async () => ({ stdout: "loaded\n" }), projectsRoot, writePolicy: () => {}, stdout: () => {} });
  assert.equal(policy.applications["controlants-backend"].projectPath, source);
  } finally { execFileSync("umount", [mounted], { stdio: "ignore" }); }
});

test("a JuanOS-created entry adding nginx checks enabled vhosts and other apps", (t) => {
  const { project, context, roots } = fixture(t, "backend");
  const created = buildDeploymentAuthorization(undefined, baseSpec(project, { slug: "backend", strategy: "pm2", static: false,
    nginx: null, ssl: false, domains: [], port: 8300 }), context()).entry;
  const spec = baseSpec(project, { slug: "backend", strategy: "pm2", static: false, ssl: false, port: 8300,
    domains: ["juancarloscruz.tech"], nginx: { kind: "proxy", webPort: 8300 } });
  fs.writeFileSync(path.join(roots.nginxEnabledRoot, "controlants"), "server { server_name juancarloscruz.tech; }\n");
  assert.throws(() => buildDeploymentAuthorization(created, spec, context()), /sitio Nginx controlants/);
  fs.rmSync(path.join(roots.nginxEnabledRoot, "controlants"));
  assert.throws(() => buildDeploymentAuthorization(created, spec, context({ applications: { frontend: { domains: ["juancarloscruz.tech"] } } })),
    /pertenece a la aplicación frontend/);
  assert.equal(buildDeploymentAuthorization(created, spec, context()).entry.nginx.siteName, "juanos-backend");
});


test("apiPort may target another app but never a reserved port", (t) => {
  const { project, context } = fixture(t);
  const applications = {
    juanos: { isJuanOS: true, nginx: { kind: "proxy", webPort: 8743 }, reservedPorts: [8766] },
    backend: { juanosCreated: true, port: 8001, nginx: { kind: "proxy", webPort: 8001 } }
  };
  const spec = (apiPort) => baseSpec(project, { strategy: "pm2", static: false, ssl: false, port: 8100, nginx: { kind: "proxy", webPort: 8100, apiPort } });
  assert.doesNotThrow(() => buildDeploymentAuthorization(undefined, spec(8001), context({ applications })));
  for (const port of [8743, 8766, 5432, 4000]) {
    assert.throws(() => buildDeploymentAuthorization(undefined, spec(port), context({ applications })), /reservado/, String(port));
  }
  const created = buildDeploymentAuthorization(undefined, spec(8001), context({ applications })).entry;
  assert.throws(() => buildDeploymentAuthorization(created, spec(8743), context({ applications })), /reservado por juanos/);
});

test("generated units set PORT from the spec, before the env file, only as a plain integer", (t) => {
  const { project, context } = fixture(t);
  fs.writeFileSync(path.join(project, ".env"), "A=1\n");
  const withPort = buildDeploymentAuthorization(undefined, systemdSpec(project, ["node", "server.js"], { environmentFile: ".env" }), context()).unit.content;
  assert.match(withPort, /^Environment=PORT=8101$/m);
  const lines = withPort.split("\n");
  assert.ok(lines.indexOf("Environment=PORT=8101") < lines.findIndex((line) => line.startsWith("EnvironmentFile=")));
  const noPort = buildDeploymentAuthorization(undefined, { ...systemdSpec(project), port: null, nginx: null, ssl: false, domains: [] }, context()).unit.content;
  assert.doesNotMatch(noPort, /^Environment=/m);
  // The value can only be a validated integer.
  for (const port of ["8101\nExecStartPre=/bin/sh", "8101", 8101.5, 80, 70000]) {
    assert.throws(() => buildDeploymentAuthorization(undefined, { ...systemdSpec(project), port }, context()), /puerto válido/, JSON.stringify(port));
    assert.throws(() => renderSystemdUnit({ slug: "miapp", workingDirectory: project, execStart: "/usr/bin/node x.js", port }), /Puerto no válido/, JSON.stringify(port));
  }
});
