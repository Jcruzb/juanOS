import test from "node:test";
import assert from "node:assert/strict";
import {
  configurationForm, configurationChanges, configurationPayload, configurationReview, configurationErrors,
  formatConfigurationValue, hostAuthorizationSummary, deploymentAuthorizationState, effectiveServiceName, applyFormEdit, isValidDomain
} from "../src/projectConfiguration.js";
const application = { id: "app", updatedAt: "2026-11-13T12:00:00.000Z", defaultBranch: "main", applicationType: "django", strategy: "systemd", serviceName: "controlants", localPath: "/srv/managed", strategyConfig: { nginx: { enabled: true }, pythonVenv: ".venv", backupStrategy: "none", legacy: { serviceName: "old" }, importedFrom: "/var/www/legacy", serviceName: "controlants" } };
test("branch change preserves nested configuration and never sends host paths or permissions", () => {
  const form = { ...configurationForm(application), defaultBranch: "codex/integration" };
  const payload = configurationPayload(application, form);
  assert.deepEqual(payload.strategyConfig, { nginx: { enabled: true }, pythonVenv: ".venv", backupStrategy: "none", serviceName: "controlants" });
  assert.equal(payload.strategyConfig.legacy, undefined);
  assert.equal(payload.strategyConfig.importedFrom, undefined);
  assert.equal(payload.expectedUpdatedAt, application.updatedAt);
  assert.equal(payload.confirm, true);
  assert.equal(payload.localPath, undefined);
  assert.equal(payload.repositoryUrl, undefined);
  assert.equal(payload.hostPolicy, undefined);
  assert.deepEqual(configurationChanges(application, form).map((change) => change.key), ["defaultBranch"]);
});
test("Django and service edits survive the complete replacement without erasing unrelated config", () => {
  const form = { ...configurationForm(application), pythonVenv: "venv", collectstatic: false, backupStrategy: "pg_dump_local", serviceName: "controlants-gunicorn" };
  const payload = configurationPayload(application, form);
  assert.equal(payload.strategyConfig.serviceName, "controlants-gunicorn");
  assert.equal(payload.strategyConfig.collectstatic, false);
  assert.equal(payload.strategyConfig.backupStrategy, "pg_dump_local");
  assert.equal(payload.strategyConfig.legacy, undefined);
  assert.deepEqual(application.strategyConfig.nginx, { enabled: true });
  assert.equal(application.strategyConfig.pythonVenv, ".venv");
});
test("review reflects actual changed frontend output and does not insert unused defaults", () => {
  const app = { ...application, applicationType: "frontend", strategy: "static_nginx", strategyConfig: {} };
  const form = configurationForm(app);
  assert.deepEqual(configurationChanges(app, form), []);
  assert.deepEqual(configurationPayload(app, form).strategyConfig, {});
  form.buildOutputDir = "build";
  assert.deepEqual(configurationPayload(app, form).strategyConfig, { buildOutputDir: "build" });
  assert.equal(configurationChanges(app, form)[0].before, "dist");
});

test("health URL update preserves timeouts and does not invent a readiness URL", () => {
  assert.equal(configurationPayload(application, configurationForm(application)).healthCheck, undefined);
  const app = { ...application, healthCheck: { id: "health-row", status: "healthy", url: "https://old.example/health", expectedStatus: 204, timeoutMs: 7000, retries: 4 } };
  const form = { ...configurationForm(app), healthUrl: "https://app.example/health", healthExpectedStatus: 200 };
  const payload = configurationPayload(app, form);
  assert.deepEqual(payload.healthCheck, { url: "https://app.example/health", expectedStatus: 200, timeoutMs: 7000, retries: 4 });
  assert.deepEqual(configurationChanges(app, form).map((change) => change.key), ["healthUrl", "healthExpectedStatus"]);
});

test("unchanged imported settings can be explicitly reviewed in full without promoting legacy metadata", () => {
  const form = configurationForm(application);
  const review = configurationReview(application, form);
  assert.equal(review.fullReview, true);
  assert.deepEqual(review.changes, []);
  assert.ok(review.settings.some((setting) => setting.key === "strategyConfig"));
  assert.ok(review.settings.some((setting) => setting.key === "defaultBranch" && setting.value === "main"));
  assert.equal(review.payload.confirm, true);
  assert.equal(review.payload.strategyConfig.legacy, undefined);
  assert.equal(review.payload.strategyConfig.configurationReviewedAt, undefined);
  const reviewed = { ...application, strategyConfig: { ...application.strategyConfig, configurationReviewedAt: "2026-11-13T13:00:00Z" } };
  assert.equal(configurationReview(reviewed, configurationForm(reviewed)), null);
});

test("an inconsistent systemd service override is explicitly reviewed and reconciled", () => {
  const app = { ...application, strategyConfig: { ...application.strategyConfig, serviceName: "legacy-unit" } };
  const form = configurationForm(app);
  const review = configurationReview(app, form);
  assert.ok(review.changes.some((change) => change.key === "strategyServiceName" && change.before === "legacy-unit" && change.after === "controlants"));
  assert.equal(review.payload.strategyConfig.serviceName, review.payload.serviceName);
});

test("publication fields are stored in the contract fields and keep every other key", () => {
  const app = { ...application, slug: "tienda", strategy: "pm2", applicationType: "backend", domain: undefined, strategyConfig: { workingDirectory: "api", processName: "tienda", nginx: { enabled: false } } };
  const form = { ...configurationForm(app), domain: "tienda.example.com", nginxEnabled: true, nginxKind: "proxy", port: "3000", nginxWebPort: "3000", nginxApiPort: "8001", sslActivate: true, sslIncludeWww: true };
  assert.deepEqual(configurationErrors(app, form), {});
  const config = configurationPayload(app, form).strategyConfig;
  assert.equal(config.workingDirectory, "api");
  assert.equal(config.processName, "tienda");
  assert.equal(config.port, 3000);
  assert.deepEqual(config.nginx, { enabled: true, kind: "proxy", domain: "tienda.example.com", webPort: 3000, apiPort: 8001 });
  assert.deepEqual(config.ssl, { activate: true, includeWww: true, domain: "tienda.example.com" });
  const labels = Object.fromEntries(configurationChanges(app, form).map((change) => [change.key, change.label]));
  assert.deepEqual(labels, { domain: "Dominio", nginxEnabled: "Publicar con Nginx", port: "Puerto de la app", nginxWebPort: "Puerto web", nginxApiPort: "Puerto API", sslActivate: "Activar HTTPS", sslIncludeWww: "Incluir también www" });
});

test("editing one publication field keeps unrelated nested nginx and ssl values", () => {
  const app = { ...application, strategy: "static_nginx", applicationType: "frontend", strategyConfig: { nginx: { enabled: true, kind: "static", domain: "web.example.com", webPort: 4000 }, ssl: { activate: true, domain: "web.example.com", includeWww: false }, buildOutputDir: "build" } };
  const form = configurationForm(app);
  assert.equal(form.domain, "web.example.com");
  assert.equal(form.nginxKind, "static");
  assert.deepEqual(configurationPayload(app, form).strategyConfig, app.strategyConfig);
  form.sslIncludeWww = true;
  const config = configurationPayload(app, form).strategyConfig;
  assert.deepEqual(config.nginx, app.strategyConfig.nginx);
  assert.deepEqual(config.ssl, { activate: true, domain: "web.example.com", includeWww: true });
  assert.equal(config.buildOutputDir, "build");
  assert.equal(formatConfigurationValue("nginxKind", "static"), "Web estática");
  assert.equal(formatConfigurationValue("nginxKind", "proxy"), "App con puerto");
  assert.equal(formatConfigurationValue("port", ""), "Sin configurar");
});

test("domain falls back to the application domain and defaults kind by strategy", () => {
  const app = { ...application, strategy: "static_nginx", domain: "legacy.example.com", strategyConfig: {} };
  const form = configurationForm(app);
  assert.equal(form.domain, "legacy.example.com");
  assert.equal(form.nginxKind, "static");
  assert.equal(configurationForm({ ...app, strategy: "docker" }).nginxKind, "proxy");
});

test("systemd service generation uses systemdUnit and names the effective service", () => {
  const app = { ...application, slug: "controlants", strategyConfig: { ...application.strategyConfig } };
  const form = { ...configurationForm(app), systemdGenerate: true, systemdStart: "  venv/bin/gunicorn  app.wsgi -b 127.0.0.1:8001 ", systemdEnvironmentFile: ".env" };
  assert.deepEqual(configurationErrors(app, form), {});
  const config = configurationPayload(app, form).strategyConfig;
  assert.deepEqual(config.systemdUnit, { generate: true, start: "venv/bin/gunicorn app.wsgi -b 127.0.0.1:8001", environmentFile: ".env" });
  assert.deepEqual(config.nginx, { enabled: true });
  assert.equal(config.pythonVenv, ".venv");
  assert.equal(effectiveServiceName(app, form), "juanos-controlants.service");
  assert.ok(configurationChanges(app, form).some((change) => change.key === "systemdStart" && change.label === "Comando de arranque"));
});

test("client validation explains invalid ports, domains and start commands in Spanish", () => {
  const app = { ...application, strategyConfig: {} };
  const base = configurationForm(app);
  const errors = configurationErrors(app, { ...base, domain: "https://mal/", port: "80", nginxEnabled: true, nginxKind: "proxy", nginxApiPort: "70000", sslActivate: true, systemdGenerate: true, systemdStart: "node server.js; rm -rf /", systemdEnvironmentFile: "../secret" });
  assert.match(errors.domain, /dominio válido/);
  assert.match(errors.port, /1024 y 65535/);
  assert.match(errors.nginxApiPort, /1024 y 65535/);
  assert.match(errors.systemdStart, /sin ;/);
  assert.match(errors.systemdEnvironmentFile, /dentro del proyecto/);
  assert.match(configurationErrors(app, { ...base, systemdGenerate: true })[`systemdStart`], /comando/);
  assert.match(configurationErrors(app, { ...base, sslActivate: true }).domain, /HTTPS necesita un dominio/);
  assert.match(configurationErrors(app, { ...base, domain: "a.example.com", sslActivate: true }).sslActivate, /Nginx/);
  assert.deepEqual(configurationErrors({ ...app, strategyConfig: { port: 80 } }, configurationForm({ ...app, strategyConfig: { port: 80 } })), {});
});

test("host authorization step is summarised in plain Spanish without raw JSON", () => {
  const rows = hostAuthorizationSummary({
    version: 1, slug: "tienda", projectPath: "/srv/juanos/projects/tienda", strategy: "systemd",
    domains: ["tienda.example.com", "www.tienda.example.com"], nginx: { kind: "proxy", webPort: 3000, apiPort: 8001 }, ssl: true, static: true,
    docker: null, compose: null, systemd: { service: "juanos-tienda.service", generate: { start: ["node", "server.js"], workingDirectory: "." } }, port: 3000
  });
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.equal(byKey.domains.value, "tienda.example.com, www.tienda.example.com");
  assert.equal(byKey.project.value, "/srv/juanos/projects/tienda");
  assert.equal(byKey.publish.value, "/var/www/tienda/current");
  assert.equal(byKey.ports.value, "App 3000 · API 8001");
  assert.equal(byKey.service.value, "juanos-tienda.service");
  assert.match(byKey.service.note, /Se creará y arrancará con: node server\.js/);
  assert.ok(rows.every((row) => typeof row.value === "string" && !row.value.includes("{")));
  const compose = Object.fromEntries(hostAuthorizationSummary({ slug: "x", strategy: "docker_compose", domains: [], nginx: null, ssl: false, compose: { file: "compose.yml", services: [] } }).map((row) => [row.key, row.value]));
  assert.equal(compose.compose, "Se detectarán automáticamente");
  assert.equal(compose.domains, "Sin dominio público");
  assert.deepEqual(hostAuthorizationSummary(undefined), []);
});

test("authorization state covers authorized, pending, stale, failed and old API", () => {
  assert.equal(deploymentAuthorizationState(undefined), null);
  assert.equal(deploymentAuthorizationState(null).title, "Se autorizará en el próximo despliegue");
  assert.equal(deploymentAuthorizationState({ status: "authorized", current: true, authorizedAt: "2026-12-01T10:00:00Z" }).title, "Autorizada para desplegar");
  assert.equal(deploymentAuthorizationState({ status: "authorized", current: false }).title, "Se autorizará en el próximo despliegue");
  const failed = deploymentAuthorizationState({ status: "failed", error: "El dominio ya pertenece a otra aplicación" });
  assert.equal(failed.tone, "error");
  assert.equal(failed.detail, "El dominio ya pertenece a otra aplicación");
});

test("automatic service creation fills and saves juanos-<slug>.service, and restores the old name when turned off", () => {
  const app = { ...application, slug: "tienda", serviceName: "", strategy: "systemd", strategyConfig: {} };
  let form = configurationForm(app);
  assert.equal(form.serviceName, "");
  form = applyFormEdit(app, form, "systemdGenerate", true);
  assert.equal(form.serviceName, "juanos-tienda.service");
  form = applyFormEdit(app, form, "systemdStart", "node server.js");
  assert.deepEqual(configurationErrors(app, form), {});
  const payload = configurationPayload(app, form);
  assert.equal(payload.serviceName, "juanos-tienda.service");
  assert.equal(payload.strategyConfig.serviceName, "juanos-tienda.service");
  assert.deepEqual(payload.strategyConfig.systemdUnit, { generate: true, start: "node server.js" });
  assert.ok(configurationChanges(app, form).some((change) => change.key === "serviceName" && change.after === "juanos-tienda.service"));
  const named = { ...app, serviceName: "tienda-api" };
  const on = applyFormEdit(named, configurationForm(named), "systemdGenerate", true);
  assert.equal(on.serviceName, "juanos-tienda.service");
  assert.equal(applyFormEdit(named, on, "systemdGenerate", false).serviceName, "tienda-api");
  // A stale name typed before enabling never reaches the payload while generation is on.
  assert.equal(configurationPayload(named, { ...on, serviceName: "otro" }).serviceName, "juanos-tienda.service");
});

test("publication type follows the strategy when no kind was saved, and an explicit choice is written", () => {
  const app = { ...application, strategy: "systemd", applicationType: "frontend", strategyConfig: { nginx: { enabled: true } } };
  let form = configurationForm(app);
  assert.equal(form.nginxKind, "proxy");
  form = applyFormEdit(app, form, "strategy", "static_nginx");
  assert.equal(form.nginxKind, "static");
  assert.equal(configurationPayload(app, form).strategyConfig.nginx.kind, "static");
  // The user keeps "App con puerto" after switching to static_nginx: it differs from the derived kind, so it is saved.
  const kept = { ...applyFormEdit(app, configurationForm(app), "strategy", "static_nginx"), nginxKind: "proxy" };
  assert.deepEqual(configurationPayload(app, kept).strategyConfig.nginx, { enabled: true, kind: "proxy" });
  // An explicit user choice is not overwritten by later strategy changes.
  const chosen = applyFormEdit(app, applyFormEdit(app, configurationForm(app), "nginxKind", "static"), "strategy", "docker");
  assert.equal(chosen.nginxKind, "static");
  // A saved kind is never recomputed.
  const saved = { ...app, strategyConfig: { nginx: { enabled: true, kind: "proxy" } } };
  assert.equal(applyFormEdit(saved, configurationForm(saved), "strategy", "static_nginx").nginxKind, "proxy");
  assert.deepEqual(configurationPayload(saved, applyFormEdit(saved, configurationForm(saved), "strategy", "static_nginx")).strategyConfig.nginx, { enabled: true, kind: "proxy" });
});

test("domain texts only use a valid domain", () => {
  assert.equal(isValidDomain("app.example.com"), true);
  assert.equal(isValidDomain("https://foo/"), false);
  assert.equal(isValidDomain(""), false);
});
test("repository URL is editable, labelled for review and only sent when it changes", () => {
  const juanos = { ...application, isJuanOS: true, repositoryUrl: "https://github.com/owner/juanos.git", strategyConfig: { configurationReviewedAt: "2026-11-13T12:00:00.000Z" } };
  const untouched = configurationPayload(juanos, configurationForm(juanos));
  assert.equal(untouched.repositoryUrl, undefined);
  const form = { ...configurationForm(juanos), repositoryUrl: "https://github.com/Jcruzb/juanos.git" };
  assert.deepEqual(configurationErrors(juanos, form), {});
  const review = configurationReview(juanos, form);
  assert.equal(review.payload.repositoryUrl, "https://github.com/Jcruzb/juanos.git");
  assert.deepEqual(review.changes.map((change) => [change.key, change.label]), [["repositoryUrl", "Repositorio Git"]]);
  assert.equal(review.settings.find((setting) => setting.key === "repositoryUrl").label, "Repositorio Git");
  assert.ok(configurationErrors(juanos, { ...form, repositoryUrl: "/srv/juanos" }).repositoryUrl);
  assert.ok(configurationErrors(juanos, { ...form, repositoryUrl: "https://u:p@github.com/Jcruzb/juanos.git" }).repositoryUrl);
});
