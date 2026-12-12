import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertSafeDeploymentPlan, buildDeploymentPlan, deploymentPlanHash } from "../src/deployment-plan.js";
import {
  deploymentAuthorizationSpec,
  deploymentAuthorizationView,
  encodeAuthorizationSpec
} from "../src/deployment-authorization.js";
import { runHostAction } from "../src/host-operations.js";

const ID = "00000000-0000-4000-8000-000000000001";

function newStaticApplication(overrides = {}) {
  return {
    id: ID,
    slug: "nueva-web",
    localPath: "/srv/juanos/projects/nueva-web",
    repositoryUrl: "https://github.com/example/nueva-web.git",
    defaultBranch: "main",
    strategy: "static_nginx",
    applicationType: "frontend",
    serviceName: "nueva-web",
    isJuanOS: false,
    repositoryExists: false,
    targetCommit: "b".repeat(40),
    strategyConfig: {
      nginx: { enabled: true },
      ssl: { activate: true, domain: "web.example.com", includeWww: true }
    },
    healthCheck: { url: "https://web.example.com/", expectedStatus: 200, timeoutMs: 5000, retries: 3 },
    ...overrides
  };
}

function existingApplication(overrides = {}) {
  return newStaticApplication({
    repositoryExists: true,
    currentCommit: "a".repeat(40),
    currentBranch: "main",
    ...overrides
  });
}

const keys = (plan) => plan.steps.map((item) => item.stepKey);

test("B1: una app estática nueva se clona, se autoriza y después se comprueba", () => {
  const { plan } = buildDeploymentPlan(newStaticApplication(), "deploy");
  assert.deepEqual(keys(plan), [
    "git-clone", "host-authorize", "preflight",
    "application-install", "application-build", "publish-static",
    "nginx-configure", "nginx-reload", "dns-validate", "http-port", "certbot-issue",
    "deployed-marker", "health"
  ]);
  assert.doesNotThrow(() => assertSafeDeploymentPlan(plan));
  const authorize = plan.steps.find((item) => item.action === "host_authorize");
  assert.equal(authorize.requiresSudo, true);
  assert.deepEqual(authorize.input.spec, {
    version: 1,
    slug: "nueva-web",
    projectPath: "/srv/juanos/projects/nueva-web",
    strategy: "static_nginx",
    domains: ["web.example.com", "www.web.example.com"],
    nginx: { kind: "static" },
    ssl: true,
    static: true,
    docker: null,
    compose: null,
    systemd: null,
    port: null
  });
  assert.equal(authorize.input.specHash, deploymentPlanHash(authorize.input.spec));
  assert.match(authorize.input.specHash, /^[a-f0-9]{64}$/);
});

test("B1: en una app nueva con puerto, la comprobación del puerto va después de autorizar", () => {
  const application = newStaticApplication({
    strategy: "pm2", applicationType: "backend",
    strategyConfig: { port: 4300, nginx: { enabled: true, domain: "api.example.com", apiPort: 4301 } }
  });
  const { plan } = buildDeploymentPlan(application, "deploy");
  assert.deepEqual(keys(plan).slice(0, 4), ["git-clone", "host-authorize", "preflight", "port-check"]);
  const spec = plan.steps[1].input.spec;
  assert.deepEqual(spec.nginx, { kind: "proxy", webPort: 4300, apiPort: 4301 });
  assert.deepEqual(spec.domains, ["api.example.com"]);
  assert.equal(spec.port, 4300);
  assert.equal(spec.static, false);
});

test("B2: una app ya autorizada con el mismo spec no repite la autorización", () => {
  const application = existingApplication();
  const { hash } = deploymentAuthorizationSpec(application);
  const first = buildDeploymentPlan(application, "update").plan;
  assert.deepEqual(keys(first).slice(0, 3), ["host-authorize", "preflight", "git-status"]);

  const authorized = { ...application, deploymentAuthorization: { status: "authorized", specHash: hash } };
  for (const operation of ["deploy", "update", "repair"]) {
    const { plan } = buildDeploymentPlan(authorized, operation);
    assert.equal(plan.steps.some((item) => item.action === "host_authorize"), false, operation);
    assert.equal(plan.steps[0].action, "preflight_system", operation);
  }
  // A failed authorization for the same spec is retried.
  assert.equal(buildDeploymentPlan({ ...authorized, deploymentAuthorization: { status: "failed", specHash: hash } }, "update")
    .plan.steps[0].action, "host_authorize");

  const changes = [
    { ssl: { activate: true, domain: "otra.example.com", includeWww: true } },
    { nginx: { enabled: true, domain: "nginx.example.com" } },
    { nginx: { enabled: true, kind: "proxy", webPort: 4400 } },
    { nginx: { enabled: true, kind: "proxy", webPort: 4401 } },
    { port: 4500 },
    { ssl: { activate: true, domain: "web.example.com", includeWww: false } }
  ];
  for (const change of changes) {
    const changed = { ...authorized, strategyConfig: { ...authorized.strategyConfig, ...change } };
    assert.notEqual(deploymentAuthorizationSpec(changed).hash, hash, JSON.stringify(change));
    assert.equal(buildDeploymentPlan(changed, "update").plan.steps[0].action, "host_authorize", JSON.stringify(change));
  }
  assert.equal(buildDeploymentPlan({ ...authorized, domain: "registrado.example.com", strategyConfig: { nginx: { enabled: true } } }, "update")
    .plan.steps[0].action, "host_authorize");
  // restart, rollback and the maintenance operations never authorize.
  for (const operation of ["restart", "rollback", "ssl_test", "recovery"]) {
    assert.equal(buildDeploymentPlan(application, operation).plan.steps.some((item) => item.action === "host_authorize"), false, operation);
  }
});

test("B3: JuanOS nunca recibe host-authorize y su plan de self-update no cambia", () => {
  const juanos = {
    id: ID, slug: "juanos", localPath: "/srv/juanos/projects/juanos", defaultBranch: "main",
    currentCommit: "a".repeat(40), currentBranch: "main", targetCommit: "b".repeat(40),
    repositoryExists: true, strategy: "docker_compose", applicationType: "fullstack", isJuanOS: true,
    strategyConfig: { serviceName: "api", composeFile: "docker-compose.yml", nginx: { enabled: true }, ssl: { activate: true, domain: "juanos.example.com" } },
    healthCheck: { url: "https://juanos.example.com/api/health", expectedStatus: 200, timeoutMs: 5000, retries: 3 }
  };
  assert.equal(deploymentAuthorizationSpec(juanos), null);
  for (const operation of ["deploy", "update", "repair"]) {
    const { plan, hash } = buildDeploymentPlan(juanos, operation);
    assert.deepEqual(keys(plan), [
      "recovery", "preflight",
      ...(operation === "deploy" ? [] : []),
      "git-status", "git-fetch", "git-compare", "git-advance",
      "self-update", "deployed-marker", "health"
    ], operation);
    assert.equal(buildDeploymentPlan({ ...juanos, deploymentAuthorization: { status: "failed", specHash: "c".repeat(64) } }, operation).hash, hash);
  }
  // A JuanOS checkout that is missing keeps the original order (preflight before clone).
  assert.deepEqual(keys(buildDeploymentPlan({ ...juanos, repositoryExists: false }, "deploy").plan).slice(0, 3), ["recovery", "preflight", "git-clone"]);
  // A forged host-authorize step in a JuanOS plan is rejected.
  const { plan } = buildDeploymentPlan(juanos, "update");
  const forgedSpec = deploymentAuthorizationSpec({ ...juanos, isJuanOS: false }).spec;
  const forged = { ...plan, steps: [plan.steps[0], { stepKey: "host-authorize", name: "x", action: "host_authorize", input: { spec: forgedSpec, specHash: deploymentPlanHash(forgedSpec) }, requiresSudo: true }, ...plan.steps.slice(1)] };
  assert.throws(() => assertSafeDeploymentPlan(forged), { code: "UNSAFE_PLAN_INPUT" });
});

test("el plan rechaza un spec alterado o de otra aplicación", () => {
  const { plan } = buildDeploymentPlan(newStaticApplication(), "deploy");
  const index = plan.steps.findIndex((item) => item.action === "host_authorize");
  const replace = (input) => ({ ...plan, steps: plan.steps.map((item, position) => position === index ? { ...item, input } : item) });
  const spec = plan.steps[index].input.spec;
  assert.throws(() => assertSafeDeploymentPlan(replace({ spec: { ...spec, domains: ["juanos.example.com"] }, specHash: plan.steps[index].input.specHash })), { code: "UNSAFE_PLAN_INPUT" });
  const other = { ...spec, slug: "otra" };
  assert.throws(() => assertSafeDeploymentPlan(replace({ spec: other, specHash: deploymentPlanHash(other) })), { code: "UNSAFE_PLAN_INPUT" });
  const command = { ...spec, systemd: { service: "x.service", generate: { command: "sh -c id" } } };
  assert.throws(() => assertSafeDeploymentPlan(replace({ spec: command, specHash: deploymentPlanHash(command) })), { code: "UNSAFE_PLAN_INPUT" });
});

test("B5: systemdUnit.generate usa juanos-<slug>.service en el plan y en el spec", () => {
  const application = newStaticApplication({
    slug: "api-nueva", localPath: "/srv/juanos/projects/api-nueva",
    strategy: "systemd", applicationType: "backend", serviceName: "otro.service",
    strategyConfig: {
      serviceName: "otro.service", workingDirectory: "server", hasBuild: false, port: 8001,
      systemdUnit: { generate: true, start: "  venv/bin/gunicorn app.wsgi -b 127.0.0.1:8001 ", environmentFile: ".env" },
      nginx: { enabled: true, domain: "api.example.com" }
    }
  });
  const { plan } = buildDeploymentPlan(application, "deploy");
  assert.equal(plan.steps.find((item) => item.action === "systemd_restart").input.serviceName, "juanos-api-nueva.service");
  assert.equal(buildDeploymentPlan(application, "restart").plan.steps[0].input.serviceName, "juanos-api-nueva.service");
  const spec = plan.steps.find((item) => item.action === "host_authorize").input.spec;
  assert.deepEqual(spec.systemd, {
    service: "juanos-api-nueva.service",
    generate: {
      start: ["venv/bin/gunicorn", "app.wsgi", "-b", "127.0.0.1:8001"],
      workingDirectory: "server",
      environmentFile: ".env"
    }
  });
  assert.deepEqual(spec.nginx, { kind: "proxy", webPort: 8001 });
  assert.doesNotThrow(() => assertSafeDeploymentPlan(plan));

  const configured = { ...application, strategyConfig: { ...application.strategyConfig, systemdUnit: { generate: false } } };
  const configuredPlan = buildDeploymentPlan(configured, "deploy").plan;
  assert.equal(configuredPlan.steps.find((item) => item.action === "systemd_restart").input.serviceName, "otro.service");
  assert.deepEqual(configuredPlan.steps.find((item) => item.action === "host_authorize").input.spec.systemd, { service: "otro.service", generate: null });
  assert.equal(buildDeploymentPlan(configured, "restart").plan.steps[0].input.serviceName, "otro.service");
});

test("spec Docker y Compose: puertos solo en 127.0.0.1 y servicios declarados", () => {
  const docker = deploymentAuthorizationSpec(newStaticApplication({
    strategy: "docker", applicationType: "backend",
    strategyConfig: { port: 8743, containerPort: 3000, imageName: "img", containerName: "ctr" }
  })).spec;
  assert.deepEqual(docker.docker, { image: "juanos-app-nueva-web", container: "juanos-app-nueva-web", dockerfile: "Dockerfile", ports: ["127.0.0.1:8743:3000"] });
  // Existing Docker apps keep the configured names or the historical default (slug), authorized or not.
  for (const deploymentAuthorization of [null, { status: "authorized", specHash: "c".repeat(64) }]) {
    const steps = buildDeploymentPlan(existingApplication({ strategy: "docker", applicationType: "backend", strategyConfig: {}, deploymentAuthorization }), "update").plan.steps;
    assert.equal(steps.find((item) => item.action === "docker_build").input.imageName, "nueva-web");
    assert.equal(steps.find((item) => item.action === "docker_recreate").input.containerName, "nueva-web");
  }
  assert.equal(buildDeploymentPlan(existingApplication({ strategy: "docker", applicationType: "backend", strategyConfig: { imageName: "img", containerName: "ctr" } }), "update")
    .plan.steps.find((item) => item.action === "docker_recreate").input.containerName, "ctr");
  assert.equal(docker.static, false);
  assert.deepEqual(docker.domains, []);
  const compose = deploymentAuthorizationSpec(newStaticApplication({
    strategy: "docker_compose", applicationType: "fullstack",
    strategyConfig: { composeFile: "docker-compose.yml", composeServices: ["api", "web"], frontendPath: "web" }
  })).spec;
  assert.deepEqual(compose.compose, { file: "docker-compose.yml", services: ["api", "web"] });
  assert.equal(compose.static, false);
  const fullstack = deploymentAuthorizationSpec(newStaticApplication({
    strategy: "pm2", applicationType: "fullstack", strategyConfig: { frontendPath: "web" }
  })).spec;
  assert.equal(fullstack.static, true);
});

test("la vista indica si la autorización cubre la configuración actual", () => {
  const application = existingApplication();
  const { hash } = deploymentAuthorizationSpec(application);
  assert.deepEqual(deploymentAuthorizationView(application, null), { status: null, specHash: null, authorizedAt: null, error: null, current: false });
  const authorizedAt = "2026-12-12T10:00:00.000Z";
  assert.equal(deploymentAuthorizationView(application, { status: "authorized", specHash: hash, authorizedAt }).current, true);
  assert.equal(deploymentAuthorizationView(application, { status: "failed", specHash: hash, error: "x" }).current, false);
  assert.equal(deploymentAuthorizationView({ ...application, strategyConfig: { port: 4000 } }, { status: "authorized", specHash: hash }).current, false);
  assert.equal(deploymentAuthorizationView({ ...application, isJuanOS: true }, null).current, true);
});

test("el helper recibe authorize-deployment con spec base64url limitado a 16000 caracteres", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "juanos-authorize-params-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const helper = path.join(root, "host-action");
  await fs.writeFile(helper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const config = { JUANOS_HOST_HELPER: helper, JUANOS_HOST_HELPER_USE_SUDO: "1", NODE_ENV: "test" };
  const spec = deploymentAuthorizationSpec(newStaticApplication()).spec;
  const encoded = encodeAuthorizationSpec(spec);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")), spec);
  let invocation;
  const run = (executable, args) => { invocation = { executable, args }; return Promise.resolve({ exitCode: 0 }); };
  await runHostAction({ config, deployment: { slug: "nueva-web" }, action: "authorize-deployment", parameters: { "project-path": spec.projectPath, spec: encoded }, run });
  assert.deepEqual(invocation.args, ["-n", helper, "authorize-deployment", "--application", "nueva-web", "--project-path", spec.projectPath, "--spec", encoded]);
  await assert.doesNotReject(runHostAction({ config, deployment: { slug: "nueva-web" }, action: "authorize-deployment", parameters: { spec: "e".repeat(16_000) }, run }));
  for (const value of ["e".repeat(16_001), "eyJ+bad/", "eyJ bad"]) {
    await assert.rejects(runHostAction({ config, deployment: { slug: "nueva-web" }, action: "authorize-deployment", parameters: { spec: value }, run }), { code: "INVALID_HOST_PARAMETER" });
  }
  await assert.rejects(runHostAction({ config, deployment: { slug: "nueva-web" }, action: "preflight", parameters: { strategy: "x".repeat(501) }, run }), { code: "INVALID_HOST_PARAMETER" });
});

test("B5: el esquema acepta los campos nuevos y rechaza valores fuera de rango", async () => {
  const { strategyConfigSchema, strategyConfigurationKeys } = await import("@juanos/shared");
  const parsed = strategyConfigSchema.parse({
    port: 8001,
    containerPort: 80,
    composeServices: ["api", "web.static"],
    nginx: { enabled: true, kind: "proxy", domain: "api.example.com", webPort: 8001, apiPort: 8002 },
    systemdUnit: { generate: true, start: "venv/bin/gunicorn app.wsgi -b 127.0.0.1:8001", environmentFile: ".env" }
  });
  assert.equal(parsed.nginx.kind, "proxy");
  assert.equal(parsed.systemdUnit.generate, true);
  assert.equal(strategyConfigSchema.parse({ systemdUnit: { start: "node server.js" } }).systemdUnit.generate, false);
  for (const key of ["containerPort", "composeServices", "systemdUnit"]) assert.ok(strategyConfigurationKeys.includes(key), key);
  const invalid = [
    { nginx: { enabled: true, kind: "redirect" } },
    { nginx: { enabled: true, webPort: 80 } },
    { nginx: { enabled: true, apiPort: 65536 } },
    { nginx: { enabled: true, webPort: 8000.5 } },
    { nginx: { enabled: true, domain: "no es un dominio" } },
    { nginx: { enabled: true, root: "/etc" } },
    { nginx: { enabled: true, kind: "static", apiPort: 4301 } },
    { containerPort: 0 },
    { containerPort: 70000 },
    { composeServices: ["-bad"] },
    { composeServices: ["a;b"] },
    { composeServices: Array.from({ length: 51 }, (_, index) => `s${index}`) },
    { systemdUnit: { generate: true } },
    { systemdUnit: { generate: true, start: "   " } },
    { systemdUnit: { generate: true, start: "node server.js; rm -rf /" } },
    { systemdUnit: { generate: true, start: "node $HOME/x" } },
    { systemdUnit: { generate: true, start: "node `id`" } },
    { systemdUnit: { generate: true, start: "x".repeat(501) } },
    { systemdUnit: { generate: true, start: Array.from({ length: 41 }, () => "a").join(" ") } },
    { systemdUnit: { generate: true, start: "node server.js", environmentFile: "../secret" } },
    { systemdUnit: { generate: true, start: "node server.js", user: "root" } }
  ];
  for (const value of invalid) assert.throws(() => strategyConfigSchema.parse(value), JSON.stringify(value).slice(0, 80));
});

async function workerFixture(context, script) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "juanos-authorize-worker-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, "nueva-web");
  await fs.mkdir(project);
  const argsFile = path.join(root, "args.txt");
  const helper = path.join(root, "host-action");
  await fs.writeFile(helper, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n${script}\n`, { mode: 0o700 });
  const { plan } = buildDeploymentPlan(newStaticApplication({ localPath: project }), "deploy");
  const step = plan.steps.find((item) => item.action === "host_authorize");
  const queries = [];
  const db = { query: async (sql, values) => { queries.push({ sql, values }); return { rows: [] }; } };
  const deployment = { id: "deployment", applicationId: ID, slug: "nueva-web", localPath: project, plan };
  const config = { JUANOS_HOST_HELPER: helper, JUANOS_HOST_HELPER_USE_SUDO: "0", NODE_ENV: "test" };
  return { argsFile, helper, step, db, queries, deployment, config, project };
}

test("B4: el worker autoriza con authorize-deployment y guarda el estado", async (context) => {
  const { executePlanStep } = await import("../src/deployment-worker.js");
  const f = await workerFixture(context, `echo '{"application":"nueva-web","allowedActions":["preflight"],"created":[],"unit":null}'`);
  const output = [];
  await executePlanStep({ db: f.db, config: f.config, deployment: f.deployment, step: f.step, publish: async (chunk) => { output.push(String(chunk)); } });
  const args = (await fs.readFile(f.argsFile, "utf8")).trim().split("\n");
  assert.deepEqual(args.slice(0, 5), ["authorize-deployment", "--application", "nueva-web", "--project-path", f.project]);
  assert.equal(args[5], "--spec");
  assert.deepEqual(JSON.parse(Buffer.from(args[6], "base64url").toString("utf8")), f.step.input.spec);
  const upsert = f.queries.find((item) => item.sql.includes("INSERT INTO host_deployment_authorizations"));
  assert.match(upsert.sql, /'authorized'/);
  assert.deepEqual(upsert.values, [ID, JSON.stringify(f.step.input.spec), f.step.input.specHash]);
  assert.ok(output.join("").includes("autorizada"));
  // Modifications are recorded only after the helper accepted the authorization.
  const marked = f.queries.findIndex((item) => item.sql.includes("modifications_started = true"));
  assert.ok(marked >= 0 && marked < f.queries.indexOf(upsert));
});

test("B4: si el helper rechaza, el paso falla con su mensaje y queda registrado", async (context) => {
  const { executePlanStep } = await import("../src/deployment-worker.js");
  const message = "El dominio web.example.com ya pertenece a otra aplicación";
  const f = await workerFixture(context, `echo '${message}' >&2\nexit 1`);
  await assert.rejects(
    executePlanStep({ db: f.db, config: f.config, deployment: f.deployment, step: f.step, publish: async () => {} }),
    (error) => error.message === message && error.code === "HOST_AUTHORIZATION_FAILED"
  );
  const upsert = f.queries.find((item) => item.sql.includes("INSERT INTO host_deployment_authorizations"));
  assert.match(upsert.sql, /'failed'/);
  assert.equal(upsert.values[3], message);
  assert.equal(f.queries.some((item) => /VALUES \(\$1,\$2::jsonb,\$3,'authorized'/.test(item.sql)), false);
  // A rejected authorization changed nothing: the deployment can end as 'failed'.
  assert.equal(f.queries.some((item) => item.sql.includes("modifications_started = true")), false);
  // A previously authorized row keeps its spec, hash and status; only the error is recorded.
  assert.match(upsert.sql, /status = 'authorized'\s+THEN host_deployment_authorizations\.spec_hash/);
  assert.doesNotMatch(upsert.sql, /DO UPDATE SET[\s\S]*status = 'failed'/);
});

test("B4: el worker no llama al helper si el spec no coincide con su hash o con la aplicación", async (context) => {
  const { executePlanStep } = await import("../src/deployment-worker.js");
  const f = await workerFixture(context, "exit 0");
  const tampered = { ...f.step, input: { ...f.step.input, spec: { ...f.step.input.spec, domains: ["juanos.example.com"] } } };
  await assert.rejects(executePlanStep({ db: f.db, config: f.config, deployment: f.deployment, step: tampered, publish: async () => {} }), { code: "STALE_DEPLOYMENT_PLAN" });
  await assert.rejects(executePlanStep({ db: f.db, config: f.config, deployment: { ...f.deployment, slug: "otra" }, step: f.step, publish: async () => {} }), { code: "STALE_DEPLOYMENT_PLAN" });
  await assert.rejects(fs.stat(f.argsFile), { code: "ENOENT" });
  assert.equal(f.queries.some((item) => item.sql.includes("host_deployment_authorizations")), false);
});

// Contract 2 ↔ Contract 3: the spec built by the API is accepted by the root
// helper's pure merge (scripts/juanos-host-action, node built-ins only).
async function helperContext(context, slug) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "juanos-contract-")));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, "projects");
  const project = path.join(projectsRoot, slug);
  for (const directory of [project, path.join(root, "www"), path.join(root, "systemd")]) await fs.mkdir(directory, { recursive: true });
  return {
    project,
    context: (extra = {}) => ({
      slug, projectPath: project, projectsRoot, wwwRoot: path.join(root, "www"),
      systemdRoot: path.join(root, "systemd"), applications: {},
      executables: { node: "/usr/bin/node", python3: "/usr/bin/python3", gunicorn: "/usr/bin/gunicorn" }, ...extra
    })
  };
}

test("contrato: el helper acepta el spec de una web estática nueva con dominio y HTTPS", async (context) => {
  const { buildDeploymentAuthorization, decodeDeploymentSpec } = await import("../../../scripts/juanos-host-action");
  const h = await helperContext(context, "nueva-web");
  const application = newStaticApplication({
    localPath: h.project,
    strategyConfig: { nginx: { enabled: true }, ssl: { activate: true, domain: "Web.Example.com", includeWww: true } }
  });
  const { plan } = buildDeploymentPlan(application, "deploy");
  const step = plan.steps.find((item) => item.action === "host_authorize");
  const spec = decodeDeploymentSpec(encodeAuthorizationSpec(step.input.spec));
  assert.deepEqual(spec.domains, ["web.example.com", "www.web.example.com"]);
  const { entry } = buildDeploymentAuthorization(undefined, spec, h.context());
  assert.equal(entry.nginx.kind, "static");
  assert.equal(entry.nginx.root, entry.static.currentSymlink);
  for (const action of ["preflight", "publish-static", "rollback-release", "nginx-configure", "nginx-test-reload", "certbot-issue"]) {
    assert.ok(entry.allowedActions.includes(action), action);
  }
  // A domain owned by another application is refused by the helper.
  assert.throws(() => buildDeploymentAuthorization(undefined, spec, h.context({ applications: { otra: { domains: ["web.example.com"] } } })), /ya pertenece/);
});

test("contrato: el helper acepta los specs de systemd generado y PM2 con proxy", async (context) => {
  const { buildDeploymentAuthorization } = await import("../../../scripts/juanos-host-action");
  const h = await helperContext(context, "api-nueva");
  await fs.writeFile(path.join(h.project, "compose.yml"), "services:\n  api:\n    image: x\n");
  const base = { slug: "api-nueva", localPath: h.project, applicationType: "backend", serviceName: "api" };
  const cases = [
    { strategy: "systemd", strategyConfig: { port: 8001, systemdUnit: { generate: true, start: "node server.js" }, nginx: { enabled: true, domain: "api.example.com" }, ssl: { activate: true } } },
    { strategy: "pm2", strategyConfig: { port: 4300, nginx: { enabled: true, domain: "pm2.example.com", apiPort: 4301 } } },
  ];
  for (const item of cases) {
    const application = newStaticApplication({ ...base, ...item });
    const step = buildDeploymentPlan(application, "deploy").plan.steps.find((current) => current.action === "host_authorize");
    const result = buildDeploymentAuthorization(undefined, step.input.spec, h.context());
    assert.ok(result.entry.allowedActions.includes("preflight"), item.strategy);
    if (item.strategy === "systemd") {
      assert.equal(result.unit.name, "juanos-api-nueva.service");
      assert.match(result.unit.content, /User=webterminal/);
    }
  }
});

test("una app existente sin dominio, puerto o servicio no recibe 409 nuevos", () => {
  const cases = [
    { strategy: "static_nginx", applicationType: "frontend", strategyConfig: { nginx: { enabled: true } } },
    { strategy: "pm2", applicationType: "backend", strategyConfig: { ssl: { activate: true } } },
    { strategy: "pm2", applicationType: "backend", domain: "api.example.com", strategyConfig: { nginx: { enabled: true, kind: "proxy" } } },
    { strategy: "pm2", applicationType: "backend", domain: "api.example.com", strategyConfig: { nginx: { enabled: true, kind: "static" } } }
  ];
  for (const item of cases) {
    const { plan } = buildDeploymentPlan(existingApplication({ domain: null, ...item }), "update");
    const spec = plan.steps.find((step) => step.action === "host_authorize").input.spec;
    assert.equal(spec.nginx, null, JSON.stringify(item));
    if (!item.domain) assert.deepEqual([spec.domains, spec.ssl], [[], false], JSON.stringify(item));
  }
  // An existing systemd app without a service keeps its policy: no step, a warning instead.
  const { plan } = buildDeploymentPlan(existingApplication({ strategy: "systemd", applicationType: "backend", serviceName: null, strategyConfig: {} }), "update");
  assert.equal(plan.steps.some((step) => step.action === "host_authorize"), false);
  assert.ok(plan.warnings.some((warning) => warning.code === "HOST_AUTHORIZATION_SKIPPED"));
  // apiPort with a static site is refused for every application.
  assert.throws(() => buildDeploymentPlan(existingApplication({ strategyConfig: { nginx: { enabled: true, apiPort: 4301 } } }), "update"),
    (error) => error.status === 409 && /puerto API/.test(error.message));
});

test("C1: ControlAnts backend y frontend comparten dominio y ambos se autorizan conservando su política", async (context) => {
  const { buildDeploymentAuthorization } = await import("../../../scripts/juanos-host-action");
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "juanos-controlants-")));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, "projects");
  for (const slug of ["controlants-backend", "controlants-frontend", "juanos"]) await fs.mkdir(path.join(projectsRoot, slug), { recursive: true });
  const domain = "juancarloscruz.tech";
  const backendEntry = {
    projectPath: path.join(projectsRoot, "controlants-backend"), domains: [domain],
    systemd: { service: "controlants-gunicorn.service", workingDirectory: "." },
    databaseBackup: { strategy: "pg_dump_local", database: "controlants" },
    allowedActions: ["preflight", "systemd-restart", "systemd-status", "systemd-logs", "database-backup"]
  };
  const frontendEntry = {
    projectPath: path.join(projectsRoot, "controlants-frontend"), domains: [domain],
    static: { releaseRoot: "/var/www/controlants/frontend-releases", currentSymlink: "/var/www/controlants/frontend" },
    nginx: { siteName: "controlants", kind: "static", root: "/var/www/controlants/frontend", exactRoutes: [] },
    allowedActions: ["preflight", "publish-static", "rollback-release"]
  };
  const applications = {
    juanos: { projectPath: path.join(projectsRoot, "juanos"), domains: [`juanos.${domain}`] },
    "controlants-backend": structuredClone(backendEntry),
    "controlants-frontend": structuredClone(frontendEntry)
  };
  const common = { repositoryExists: true, currentCommit: "a".repeat(40), currentBranch: "main", targetCommit: "b".repeat(40), defaultBranch: "main", isJuanOS: false, domain, healthCheck: null };
  const backend = { ...common, id: ID, slug: "controlants-backend", localPath: backendEntry.projectPath, strategy: "systemd", applicationType: "django", serviceName: "controlants-gunicorn.service",
    strategyConfig: { serviceName: "controlants-gunicorn.service", backupStrategy: "pg_dump_local", importedFrom: "jc-deploy", configurationReviewedAt: "2026-11-13T00:00:00Z" } };
  const frontend = { ...common, id: ID, slug: "controlants-frontend", localPath: frontendEntry.projectPath, strategy: "static_nginx", applicationType: "frontend", serviceName: "controlants-frontend",
    strategyConfig: { buildOutputDir: "dist", importedFrom: "jc-deploy", configurationReviewedAt: "2026-11-13T00:00:00Z" } };
  for (const [application, original] of [[backend, backendEntry], [frontend, frontendEntry]]) {
    const step = buildDeploymentPlan(application, "update").plan.steps.find((item) => item.action === "host_authorize");
    assert.deepEqual(step.input.spec.domains, [], application.slug);
    const { entry } = buildDeploymentAuthorization(applications[application.slug], step.input.spec, {
      slug: application.slug, projectPath: application.localPath, applications, projectsRoot,
      wwwRoot: path.join(root, "www"), systemdRoot: path.join(root, "systemd")
    });
    for (const [key, value] of Object.entries(original)) {
      if (key === "allowedActions") for (const action of value) assert.ok(entry.allowedActions.includes(action), `${application.slug}:${action}`);
      else assert.deepEqual(entry[key], value, `${application.slug}.${key}`);
    }
    applications[application.slug] = entry;
  }
});

test("las apps Docker o Compose nuevas no se dan de alta automáticamente", () => {
  const message = "El alta automática admite web estática, PM2 y systemd. Las apps Docker o Compose nuevas necesitan una entrada revisada en la política del servidor.";
  for (const strategy of ["docker", "docker_compose"]) {
    for (const operation of ["deploy", "update", "repair"]) {
      assert.throws(
        () => buildDeploymentPlan(newStaticApplication({ strategy, applicationType: "backend", strategyConfig: { port: 8743 } }), operation),
        (error) => error.code === "APPLICATION_CONFIGURATION_REQUIRED" && error.status === 409 && error.message === message,
        `${strategy}:${operation}`
      );
    }
    // Existing hand-written entries still get the step (the helper only adds actions).
    const { plan } = buildDeploymentPlan(existingApplication({ strategy, applicationType: "backend", strategyConfig: { port: 8743 } }), "update");
    assert.equal(plan.steps[0].action, "host_authorize", strategy);
  }
});

test("el plan explica en español la configuración que el helper rechazaría", () => {
  const refused = [
    { nginx: { enabled: true } },
    { ssl: { activate: true } },
    { nginx: { enabled: true, domain: "api.example.com", kind: "proxy" } }
  ];
  for (const strategyConfig of refused) {
    assert.throws(
      () => buildDeploymentPlan(newStaticApplication({ strategy: "pm2", applicationType: "backend", strategyConfig }), "deploy"),
      (error) => error.code === "APPLICATION_CONFIGURATION_REQUIRED" && error.status === 409 && /dominio|puerto/.test(error.message),
      JSON.stringify(strategyConfig)
    );
  }
  assert.throws(() => buildDeploymentPlan(newStaticApplication({ strategy: "pm2", applicationType: "backend", strategyConfig: { nginx: { enabled: true, kind: "static", domain: "a.example.com" } } }), "deploy"), { code: "APPLICATION_CONFIGURATION_REQUIRED" });
  assert.throws(() => buildDeploymentPlan(newStaticApplication({ strategy: "systemd", applicationType: "backend", serviceName: null, strategyConfig: {} }), "deploy"), { code: "APPLICATION_CONFIGURATION_REQUIRED" });
  assert.throws(() => buildDeploymentPlan(newStaticApplication({ strategyConfig: { nginx: { enabled: true, domain: "web.example.com", apiPort: 4301 } } }), "deploy"),
    (error) => error.status === 409 && /puerto API/.test(error.message));
});
