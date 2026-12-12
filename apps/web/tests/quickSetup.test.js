import test from "node:test";
import assert from "node:assert/strict";
import { projectSchema, strategyConfigSchema } from "@juanos/shared";
import { analyzeRepository, buildCreationPayload, RESERVED_PORTS } from "../../api/src/repository-inspection.js";
import {
  advancedSummary, applyQuickEdit, compactDetected, emptyForm, firstInvalidField, formFromInspection, isGitHubRepositoryUrl,
  planHandoffNotice, portNote, quickSetupErrors, quickSetupPayload, recommendationFor, restoreRecommended, runtimeOf, slugify,
  CONFIRM_PLAN_LABEL, DOCKER_WARNING, RUNTIME_OPTIONS, RUNTIME_REQUIRED
} from "../src/quickSetup.js";

// Mismos repositorios de ejemplo que apps/api/test/repository-inspection.test.js.
const context = (overrides = {}) => ({
  repositoryUrl: "https://github.com/Jcruzb/AgeOfBeasts.git", defaultBranch: "main", baseDomain: "juancarloscruz.tech",
  usedSlugs: new Set(["controlants", "juanos"]), usedPorts: new Set([8000, 8100]), reservedPorts: new Set(RESERVED_PORTS),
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
  "index.html": file, src: dir, "src/main.jsx": file, "src/App.jsx": file, server: dir,
  "server/index.js": [
    "import express from 'express';", "const app = express();",
    "app.get('/api/health', (_req, res) => res.json({ ok: true }));", "app.use(express.static('dist'));",
    "const PORT = process.env.PORT || 3001;", "app.listen(PORT);"
  ].join("\n")
};
const fixtures = {
  ageOfBeasts: [ageOfBeasts, {}],
  viteStatic: [{
    "package.json": JSON.stringify({ scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
    "pnpm-lock.yaml": "lockfileVersion: 9", "vite.config.ts": "export default { build: { outDir: 'public-build' } }", src: dir
  }, { repositoryUrl: "https://github.com/a/mi-web" }],
  nodeOnly: [{
    "package.json": JSON.stringify({ scripts: { start: "node index.js" }, dependencies: { fastify: "4" } }),
    "yarn.lock": "",
    "index.js": "import Fastify from 'fastify'; const app = Fastify(); app.get('/health', () => 'ok'); app.listen({ port: 8100 });",
    "ecosystem.config.cjs": "module.exports = { apps: [{ name: 'api-tienda', script: 'index.js' }] }"
  }, { repositoryUrl: "git@github.com:a/api_tienda.git" }],
  clientServer: [{
    "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "4" } }),
    "server.js": "const app = require('express')(); app.listen(process.env.PORT ?? 8100);",
    client: dir,
    "client/package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "5" }, dependencies: { react: "18" } }),
    "client/package-lock.json": "{}"
  }, { repositoryUrl: "https://github.com/a/tienda" }],
  django: [{
    "manage.py": "#!/usr/bin/env python", "requirements.txt": "Django==5.0\ngunicorn==22.0\npsycopg[binary]\n",
    tienda: dir, "tienda/wsgi.py": "application = None", "tienda/settings.py": file
  }, { repositoryUrl: "https://github.com/a/tienda-django" }],
  compose: [{ "docker-compose.yml": "services:\n  web:\n    build: .\n", Dockerfile: "FROM node:20" }, { repositoryUrl: "https://github.com/a/contenedor" }],
  empty: [{}, { repositoryUrl: "https://github.com/a/vacio" }]
};
const inspect = (name) => {
  const [files, overrides] = fixtures[name];
  const inspection = analyzeRepository(files, context(overrides));
  return { ...inspection, payload: buildCreationPayload(inspection) };
};

/** Lo que la comparación ignora: ssl.domain, isJuanOS, strategyConfig.serviceName y buildOutputDir no usado. */
function normalize(payload, reference) {
  const copy = structuredClone(payload);
  delete copy.isJuanOS;
  delete copy.strategyConfig.serviceName;
  if (copy.strategyConfig.ssl) delete copy.strategyConfig.ssl.domain;
  if (reference && !Object.hasOwn(reference.strategyConfig, "buildOutputDir")) delete copy.strategyConfig.buildOutputDir;
  return copy;
}

function assertValidPayload(payload) {
  assert.doesNotThrow(() => strategyConfigSchema.parse(payload.strategyConfig));
  assert.doesNotThrow(() => projectSchema.parse(payload));
}

test("recommended values produce the same body as the API's buildCreationPayload for every fixture", () => {
  for (const name of Object.keys(fixtures)) {
    const inspection = inspect(name);
    const mine = quickSetupPayload(formFromInspection(inspection).form);
    const theirs = structuredClone(inspection.payload);
    if (name === "empty") {
      // Diferencia deliberada: sin estrategia no se publica, y HTTPS sigue a Nginx + dominio.
      assert.equal(theirs.strategyConfig.nginx.enabled, false);
      assert.equal(mine.strategyConfig.ssl.activate, false);
      theirs.strategyConfig.ssl.activate = false;
    }
    assert.deepEqual(normalize(mine, theirs), normalize(theirs), name);
    if (name !== "empty") assertValidPayload(mine);
  }
});

test("PM2 alternative: same body as buildCreationPayload with strategy pm2 (recommended processName and ecosystem)", () => {
  const inspection = inspect("nodeOnly");
  const { form } = formFromInspection(inspection);
  assert.equal(runtimeOf(form), "systemd");
  const pm2 = applyQuickEdit(form, "runtime", "pm2");
  assert.equal(pm2.processName, "api-tienda");
  assert.equal(pm2.ecosystemFile, "ecosystem.config.cjs");
  const mine = quickSetupPayload(pm2);
  const theirs = buildCreationPayload(inspection, { strategy: "pm2" });
  assert.deepEqual(normalize(mine, theirs), normalize(theirs));
  assert.equal(mine.serviceName, "api-tienda");
  assert.equal(mine.strategyConfig.processName, "api-tienda");
  assertValidPayload(mine);
  assert.deepEqual(quickSetupErrors(pm2), {});
});

test("split fullstack and Django carry hidden keys (backendPath, frontendPackageManager, backendBuild, pythonVenv, requirements)", () => {
  const split = quickSetupPayload(formFromInspection(inspect("clientServer")).form).strategyConfig;
  assert.equal(split.frontendPath, "client");
  assert.equal(split.backendPath, ".");
  assert.equal(split.frontendPackageManager, "npm");
  assert.equal(split.backendBuild, false);
  const django = quickSetupPayload(formFromInspection(inspect("django")).form).strategyConfig;
  assert.equal(django.pythonVenv, "venv");
  assert.equal(django.requirements, "requirements.txt");
  assert.equal(django.backupStrategy, "none");
  assert.equal(django.hasBuild, false);
});

test("empty repository: no runtime preselected, clear error, HTTPS off while Nginx is off", () => {
  const inspection = inspect("empty");
  const { form, recommended } = formFromInspection(inspection);
  assert.equal(runtimeOf(form), "");
  assert.equal(form.nginxEnabled, false);
  assert.equal(form.sslActivate, false);
  assert.equal(quickSetupErrors(form).runtime, RUNTIME_REQUIRED);
  assert.equal(recommendationFor(inspection, form, recommended, "runtime").value, "");
  const chosen = applyQuickEdit(form, "runtime", "systemd");
  assert.equal(chosen.nginxEnabled, true);
  assert.equal(chosen.sslActivate, true);
  assert.equal(quickSetupErrors(chosen).runtime, undefined);
  assert.ok(quickSetupErrors(chosen).port);
  assert.ok(quickSetupErrors(chosen).start);
  assertValidPayload(quickSetupPayload(applyQuickEdit(applyQuickEdit(chosen, "port", "8300"), "start", "node index.js")));
});

test("Docker/Compose: not offered as a card, blocks registration with the warning; another runtime unblocks", () => {
  assert.deepEqual(RUNTIME_OPTIONS.map((option) => option.key), ["static", "systemd", "pm2", "django"]);
  const inspection = inspect("compose");
  const { form, recommended } = formFromInspection(inspection);
  assert.equal(runtimeOf(form), "docker_compose");
  assert.equal(quickSetupErrors(form).runtime, DOCKER_WARNING);
  assert.equal(applyQuickEdit(form, "runtime", "docker").strategy, "docker_compose");
  assert.ok(!RUNTIME_OPTIONS.some((option) => option.key === recommendationFor(inspection, form, recommended, "runtime").value));
  const asService = applyQuickEdit(applyQuickEdit(applyQuickEdit(form, "runtime", "systemd"), "start", "node index.js"), "port", "8150");
  assert.deepEqual(quickSetupErrors(asService), {});
});

test("static without frontendPath becomes a frontend; with frontendPath stays fullstack", () => {
  const beasts = formFromInspection(inspect("ageOfBeasts")).form;
  assert.equal(beasts.frontendPath, "");
  assert.equal(applyQuickEdit(beasts, "runtime", "static").applicationType, "frontend");
  const split = formFromInspection(inspect("clientServer")).form;
  assert.equal(applyQuickEdit(split, "runtime", "static").applicationType, "fullstack");
});

test("domain is required when Nginx is on; clearing it clears a health URL on that domain", () => {
  const { form } = formFromInspection(inspect("ageOfBeasts"));
  assert.equal(form.healthUrl, "https://age-of-beasts.juancarloscruz.tech/api/health");
  const cleared = applyQuickEdit(form, "domain", "");
  assert.equal(cleared.healthUrl, "");
  assert.equal(cleared.sslActivate, false);
  assert.match(quickSetupErrors(cleared).domain, /dominio/);
  const typed = ["o", "ot", "otra.", "otra.juancarloscruz.tech"].reduce((current, value) => applyQuickEdit(current, "domain", value), form);
  assert.equal(typed.healthUrl, "https://otra.juancarloscruz.tech/api/health");
  assert.equal(quickSetupErrors(applyQuickEdit(cleared, "nginxEnabled", false)).domain, undefined);
});

test("port edits regenerate the gunicorn bind and show the PORT note for Node services", () => {
  const django = formFromInspection(inspect("django")).form;
  assert.equal(django.start, "venv/bin/gunicorn tienda.wsgi -b 127.0.0.1:8101");
  const typed = ["8", "82", "820", "8200"].reduce((current, value) => applyQuickEdit(current, "port", value), applyQuickEdit(django, "port", ""));
  assert.equal(typed.start, "venv/bin/gunicorn tienda.wsgi -b 127.0.0.1:8200");
  assert.equal(portNote(typed), "");
  const custom = applyQuickEdit(applyQuickEdit(django, "start", "venv/bin/gunicorn tienda.wsgi --workers 3"), "port", "8300");
  assert.equal(custom.start, "venv/bin/gunicorn tienda.wsgi --workers 3");
  const node = formFromInspection(inspect("ageOfBeasts")).form;
  assert.equal(portNote(node), "JuanOS define PORT=3001 para el servicio; tu app debe leer process.env.PORT.");
  assert.equal(applyQuickEdit(node, "port", "8200").start, "node server/index.js");
});

test("unchanged fields are not marked changed; edit + «Usar recomendado» restores, also for the runtime group", () => {
  const inspection = inspect("ageOfBeasts");
  const { form, recommended } = formFromInspection(inspection);
  for (const field of ["name", "domain", "sslActivate", "start", "port"]) {
    const rec = recommendationFor(inspection, form, recommended, field);
    assert.ok(rec && rec.reason.length > 3, field);
    assert.equal(rec.changed, false, field);
  }
  const edited = applyQuickEdit(form, "domain", "otra.juancarloscruz.tech");
  assert.equal(recommendationFor(inspection, edited, recommended, "domain").changed, true);
  const restored = restoreRecommended(edited, recommended, "domain");
  assert.equal(restored.domain, recommended.domain);
  assert.equal(restored.healthUrl, recommended.healthUrl);
  const cleared = restoreRecommended(applyQuickEdit(form, "domain", ""), recommended, "domain");
  assert.equal(cleared.healthUrl, recommended.healthUrl);
  const noTls = restoreRecommended(applyQuickEdit(form, "domain", ""), recommended, "sslActivate");
  assert.equal(noTls.sslActivate, true);
  assert.equal(noTls.domain, recommended.domain);
  const pm2 = applyQuickEdit(form, "runtime", "static");
  assert.deepEqual(quickSetupPayload(restoreRecommended(pm2, recommended, "runtime")), quickSetupPayload(form));
  const portRec = recommendationFor(inspection, form, recommended, "port");
  assert.equal(portRec.alternatives[0].value, "8101");
});

test("changing the slug keeps folder, generated service, subdomain and health URL coherent", () => {
  const { form } = formFromInspection(inspect("ageOfBeasts"));
  const next = applyQuickEdit(form, "slug", "beasts");
  assert.equal(next.localPath, "/srv/juanos/projects/beasts");
  assert.equal(next.serviceName, "juanos-beasts.service");
  assert.equal(next.domain, "beasts.juancarloscruz.tech");
  assert.equal(next.healthUrl, "https://beasts.juancarloscruz.tech/api/health");
  assertValidPayload(quickSetupPayload(next));
});

test("clear Spanish errors for unsafe or incomplete values", () => {
  const { form } = formFromInspection(inspect("ageOfBeasts"));
  const errors = quickSetupErrors({
    ...form, start: "node server.js; rm -rf /", domain: "https://x", port: "80", healthUrl: "ftp://x", workingDirectory: "../fuera", slug: "Mi App"
  });
  assert.match(errors.start, /sin ; \$ \| &/);
  assert.match(errors.domain, /dominio válido/);
  assert.match(errors.port, /1024 y 65535/);
  assert.match(errors.healthUrl, /http\(s\)/);
  assert.match(errors.workingDirectory, /relativa/);
  assert.match(errors.slug, /minúsculas/);
  assert.match(quickSetupErrors({ ...form, start: "" }).start, /comando/);
  assert.match(quickSetupErrors({ ...form, sslActivate: true, nginxEnabled: false }).sslActivate, /Nginx/);
  assert.match(quickSetupErrors({ ...form, repositoryUrl: "file:///etc/passwd" }).repositoryUrl, /URL del repositorio/);
});

test("manual setup: empty repository field, no runtime, slug errors focus Nombre, name fills slug and folder", () => {
  let form = emptyForm("");
  assert.equal(form.repositoryUrl, "");
  assert.equal(runtimeOf(form), "");
  assert.equal(recommendationFor(null, form, null, "name"), null);
  const errors = quickSetupErrors(form);
  assert.equal(firstInvalidField(form, errors), "repositoryUrl");
  form = { ...form, repositoryUrl: "https://github.com/Jcruzb/mi-web" };
  assert.equal(firstInvalidField(form, quickSetupErrors(form)), "name");
  form = applyQuickEdit(form, "name", "Mi Web Ñandú");
  assert.equal(form.slug, "mi-web-nandu");
  assert.equal(form.localPath, "/srv/juanos/projects/mi-web-nandu");
  assert.equal(firstInvalidField(form, quickSetupErrors(form)), "runtime");
  form = applyQuickEdit(applyQuickEdit(form, "runtime", "static"), "domain", "web.juancarloscruz.tech");
  assert.deepEqual(quickSetupErrors(form), {});
  assertValidPayload(quickSetupPayload(form));
  form = applyQuickEdit(applyQuickEdit(applyQuickEdit(form, "runtime", "systemd"), "start", "node server.js"), "port", "8200");
  assert.equal(form.serviceName, "juanos-mi-web-nandu.service");
  assert.deepEqual(quickSetupErrors(form), {});
  assertValidPayload(quickSetupPayload(form));
});

test("Analizar accepts only github.com/<owner>/<repo>", () => {
  for (const url of ["https://github.com/Jcruzb/age-of-beasts", "https://github.com/a/b.git", "https://github.com/a/b/", "git@github.com:a/b.git"]) assert.ok(isGitHubRepositoryUrl(url), url);
  for (const url of ["", "https://github.com/", "https://github.com/a", "https://gitlab.com/a/b", "https://github.com/a/b/tree/main", "file:///x", "https://user@github.com/a/b"]) assert.ok(!isGitHubRepositoryUrl(url), url);
});

test("summaries and the message shown with the plan", () => {
  assert.equal(slugify("  Age of Beasts!! "), "age-of-beasts");
  const inspection = inspect("ageOfBeasts");
  assert.equal(compactDetected(inspection.detected), "Servidor Node + Vite + React");
  assert.equal(advancedSummary(formFromInspection(inspection).form), "Puerto 3001 · juanos-age-of-beasts.service · Nginx proxy · salud /api/health");
  const ok = planHandoffNotice("");
  assert.equal(ok.tone, "ok");
  assert.ok(ok.text.includes(`«${CONFIRM_PLAN_LABEL}»`));
  assert.match(ok.text, /todavía no se ha desplegado nada/);
  const failed = planHandoffNotice("Las migraciones Django requieren configurar un backup verificable antes de generar el plan.");
  assert.equal(failed.tone, "error");
  assert.match(failed.text, /se registró/);
  assert.match(failed.detail, /backup verificable/);
  assert.match(failed.hint, /Generar plan/);
});
