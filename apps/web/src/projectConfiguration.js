import { healthCheckSchema, repositoryUrlSchema, strategyConfigurationKeys } from "@juanos/shared";

const CONFIG_FIELDS = ["workingDirectory", "pythonVenv", "requirements", "collectstatic", "backupStrategy", "buildOutputDir"];
const NGINX_FIELDS = ["nginxEnabled", "nginxKind", "domain", "nginxWebPort", "nginxApiPort"];
const SSL_FIELDS = ["sslActivate", "sslIncludeWww"];
const SYSTEMD_UNIT_FIELDS = ["systemdGenerate", "systemdStart", "systemdEnvironmentFile"];
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const START_TOKEN = /^[A-Za-z0-9_./:=,@+%-]+$/;

export const CONFIGURATION_LABELS = {
  healthUrl: "URL de comprobación de salud", healthExpectedStatus: "Estado HTTP esperado",
  repositoryUrl: "Repositorio Git", defaultBranch: "Rama de despliegue", applicationType: "Tipo de aplicación", strategy: "Estrategia", serviceName: "Servicio principal",
  workingDirectory: "Directorio de trabajo", pythonVenv: "Entorno Python", requirements: "Archivo de dependencias", collectstatic: "Recopilar estáticos Django",
  backupStrategy: "Respaldo previo a migraciones", buildOutputDir: "Carpeta generada del frontend",
  domain: "Dominio", nginxEnabled: "Publicar con Nginx", nginxKind: "Tipo de publicación", port: "Puerto de la app",
  nginxWebPort: "Puerto web", nginxApiPort: "Puerto API", sslActivate: "Activar HTTPS", sslIncludeWww: "Incluir también www",
  systemdGenerate: "Crear el servicio automáticamente", systemdStart: "Comando de arranque", systemdEnvironmentFile: "Archivo de variables del servicio"
};

export const PUBLICATION_KIND_LABELS = { static: "Web estática", proxy: "App con puerto" };

const portText = (value) => (value === undefined || value === null || value === "" ? "" : String(value));
const toPort = (value) => (String(value ?? "").trim() === "" ? undefined : Number(String(value).trim()));
const cleanStart = (value) => String(value || "").trim().split(/\s+/).filter(Boolean).join(" ");
function setOptional(target, key, value) {
  if (value === undefined || value === "") delete target[key];
  else target[key] = value;
}

export function defaultPublicationKind(strategy) {
  return strategy === "static_nginx" ? "static" : "proxy";
}

export function isValidDomain(value) {
  return HOSTNAME.test(String(value || "").trim());
}

export function generatedServiceName(application) {
  return application.slug ? `juanos-${application.slug}.service` : "";
}

export function effectiveServiceName(application, form) {
  if (form.strategy === "systemd" && form.systemdGenerate && application.slug) return generatedServiceName(application);
  return form.serviceName;
}

/**
 * Applies one edit to the form and keeps dependent fields coherent:
 * - with "Crear el servicio automáticamente" the main service is juanos-<slug>.service (and is restored when turned off);
 * - without a saved nginx.kind, the shown publication type follows the strategy unless the user picked another one.
 */
export function applyFormEdit(application, form, key, value) {
  const next = { ...form, [key]: value };
  const original = configurationForm(application);
  const generated = generatedServiceName(application);
  if (key === "strategy" && !application.strategyConfig?.nginx?.kind && form.nginxKind === defaultPublicationKind(form.strategy)) {
    next.nginxKind = defaultPublicationKind(value);
  }
  if (["strategy", "systemdGenerate"].includes(key) && generated) {
    const generating = next.strategy === "systemd" && next.systemdGenerate;
    const wasGenerating = form.strategy === "systemd" && form.systemdGenerate;
    if (generating) next.serviceName = generated;
    else if (wasGenerating && form.serviceName === generated) next.serviceName = original.serviceName === generated ? "" : original.serviceName;
  }
  return next;
}

export function configurationForm(application) {
  const config = application.strategyConfig || {};
  const nginx = config.nginx || {};
  const ssl = config.ssl || {};
  const unit = config.systemdUnit || {};
  return {
    healthUrl: application.healthCheck?.url || "", healthExpectedStatus: application.healthCheck?.expectedStatus || 200,
    repositoryUrl: application.repositoryUrl || "",
    defaultBranch: application.defaultBranch || "main", applicationType: application.applicationType || "other",
    strategy: application.strategy || "systemd", serviceName: application.serviceName || "",
    workingDirectory: config.workingDirectory || ".", pythonVenv: config.pythonVenv || "venv",
    requirements: config.requirements || "requirements.txt", collectstatic: config.collectstatic !== false,
    backupStrategy: config.backupStrategy || "none", buildOutputDir: config.buildOutputDir || "dist",
    domain: nginx.domain || ssl.domain || application.domain || "",
    nginxEnabled: nginx.enabled === true,
    nginxKind: nginx.kind || defaultPublicationKind(application.strategy || "systemd"),
    port: portText(config.port), nginxWebPort: portText(nginx.webPort), nginxApiPort: portText(nginx.apiPort),
    sslActivate: ssl.activate === true, sslIncludeWww: ssl.includeWww === true,
    systemdGenerate: unit.generate === true, systemdStart: unit.start || "", systemdEnvironmentFile: unit.environmentFile || ""
  };
}

export function formatConfigurationValue(key, value) {
  if (key === "nginxKind" && PUBLICATION_KIND_LABELS[value]) return PUBLICATION_KIND_LABELS[value];
  if (typeof value === "boolean") return value ? "Sí" : "No";
  return value === "" || value === null || value === undefined ? "Sin configurar" : value;
}

const withEffectiveService = (application, form) => ({ ...form, serviceName: effectiveServiceName(application, form) });

export function configurationChanges(application, edited) {
  const form = withEffectiveService(application, edited);
  const current = configurationForm(application);
  const changes = Object.keys(current).filter((key) => current[key] !== form[key]).map((key) => ({ key, label: CONFIGURATION_LABELS[key], before: current[key], after: form[key] }));
  const serviceOverride = application.strategyConfig?.serviceName;
  if (form.strategy === "systemd" && serviceOverride && serviceOverride !== form.serviceName) {
    changes.push({ key: "strategyServiceName", label: "Servicio efectivo de la estrategia", before: serviceOverride, after: form.serviceName });
  }
  return changes;
}

/** Client-side checks with Spanish messages, keyed by form field. Only edited values are checked so untouched legacy settings never block a save. */
export function configurationErrors(application, form) {
  const current = configurationForm(application);
  const changed = (key) => current[key] !== form[key];
  const errors = {};
  const repositoryUrl = String(form.repositoryUrl || "").trim();
  if (changed("repositoryUrl") && !repositoryUrlSchema.safeParse(repositoryUrl).success) {
    errors.repositoryUrl = "Escribe la URL del repositorio, por ejemplo https://github.com/usuario/app.git o git@github.com:usuario/app.git.";
  } else if (changed("repositoryUrl") && /^[a-z]+:\/\/[^/]*@/i.test(repositoryUrl)) {
    errors.repositoryUrl = "No incluyas usuario ni contraseña en la URL; JuanOS usa las credenciales del servidor.";
  }
  const domain = String(form.domain || "").trim();
  if (changed("domain") && domain && !HOSTNAME.test(domain)) {
    errors.domain = "Escribe un dominio válido, por ejemplo app.midominio.com (sin https:// ni barras).";
  }
  for (const key of ["port", "nginxWebPort", "nginxApiPort"]) {
    const raw = String(form[key] ?? "").trim();
    if (!changed(key) || !raw) continue;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1024 || value > 65535) errors[key] = "Usa un número entre 1024 y 65535.";
  }
  if (form.nginxEnabled && form.nginxKind === "proxy" && [...NGINX_FIELDS, "port"].some(changed) &&
    !String(form.nginxWebPort || "").trim() && !String(form.port || "").trim() && !errors.nginxWebPort) {
    errors.nginxWebPort = "Indica el puerto web o el puerto de la app para que Nginx sepa adónde enviar las visitas.";
  }
  if (form.sslActivate && [...SSL_FIELDS, "domain", "nginxEnabled"].some(changed)) {
    if (!domain && !errors.domain) errors.domain = "HTTPS necesita un dominio.";
    if (!form.nginxEnabled) errors.sslActivate = "HTTPS necesita publicar con Nginx.";
  }
  if (form.strategy === "systemd" && form.systemdGenerate && [...SYSTEMD_UNIT_FIELDS, "strategy"].some(changed)) {
    const start = cleanStart(form.systemdStart);
    const tokens = start ? start.split(" ") : [];
    if (!tokens.length) errors.systemdStart = "Escribe el comando que arranca la app, por ejemplo node server.js.";
    else if (start.length > 500) errors.systemdStart = "El comando es demasiado largo (máximo 500 caracteres).";
    else if (tokens.length > 40) errors.systemdStart = "El comando admite como máximo 40 partes separadas por espacios.";
    else if (!tokens.every((token) => START_TOKEN.test(token))) {
      errors.systemdStart = "Usa solo letras, números y . / : = , @ + % - _ separados por espacios; sin ; $ | & comillas ni redirecciones.";
    }
  }
  const envFile = String(form.systemdEnvironmentFile || "").trim();
  if (changed("systemdEnvironmentFile") && envFile &&
    (envFile.startsWith("/") || envFile.includes("\\") || envFile.split("/").includes("..") || envFile.length > 300 || /[\u0000-\u001f\u007f]/.test(envFile))) {
    errors.systemdEnvironmentFile = "Usa una ruta dentro del proyecto, por ejemplo .env (sin / inicial ni ..).";
  }
  return errors;
}

function applyPublication(application, strategyConfig, current, form) {
  const original = application.strategyConfig || {};
  const changed = (key) => current[key] !== form[key];
  const domain = String(form.domain || "").trim();
  if (changed("port")) setOptional(strategyConfig, "port", toPort(form.port));
  // The kind the server would use without an explicit choice (it follows the strategy being saved).
  const effectiveKind = original.nginx?.kind || defaultPublicationKind(form.strategy);
  const kindDiffers = Boolean(original.nginx) && form.nginxKind !== effectiveKind;
  if (NGINX_FIELDS.some(changed) || kindDiffers) {
    const nginx = { ...(original.nginx || {}) };
    nginx.enabled = form.nginxEnabled;
    if (changed("nginxKind") || kindDiffers || (form.nginxEnabled && !nginx.kind)) nginx.kind = form.nginxKind;
    if (changed("domain")) setOptional(nginx, "domain", domain || undefined);
    if (changed("nginxWebPort")) setOptional(nginx, "webPort", toPort(form.nginxWebPort));
    if (changed("nginxApiPort")) setOptional(nginx, "apiPort", toPort(form.nginxApiPort));
    strategyConfig.nginx = nginx;
  }
  if (SSL_FIELDS.some(changed) || (changed("domain") && original.ssl)) {
    const ssl = { ...(original.ssl || {}) };
    ssl.activate = form.sslActivate;
    ssl.includeWww = form.sslIncludeWww;
    // HTTPS always certifies the same domain the app is published on.
    if (changed("domain") || !ssl.domain) setOptional(ssl, "domain", domain || undefined);
    strategyConfig.ssl = ssl;
  }
  if (SYSTEMD_UNIT_FIELDS.some(changed)) {
    const unit = { ...(original.systemdUnit || {}) };
    unit.generate = form.systemdGenerate;
    setOptional(unit, "start", cleanStart(form.systemdStart) || undefined);
    setOptional(unit, "environmentFile", String(form.systemdEnvironmentFile || "").trim() || undefined);
    if (!unit.generate && !unit.start) delete strategyConfig.systemdUnit;
    else strategyConfig.systemdUnit = unit;
  }
}

export function configurationPayload(application, edited) {
  const form = withEffectiveService(application, edited);
  const current = configurationForm(application);
  const strategyConfig = Object.fromEntries(Object.entries(application.strategyConfig || {}).filter(([key]) => strategyConfigurationKeys.includes(key)));
  for (const key of CONFIG_FIELDS) {
    if (current[key] !== form[key]) strategyConfig[key] = form[key];
  }
  applyPublication(application, strategyConfig, current, form);
  // A configured override must not keep restarting the old service after edit.
  if (form.serviceName !== current.serviceName || (form.strategy === "systemd" && strategyConfig.serviceName && strategyConfig.serviceName !== form.serviceName)) strategyConfig.serviceName = form.serviceName;
  const healthCheck = Object.fromEntries(Object.entries(application.healthCheck || {}).filter(([key]) => Object.hasOwn(healthCheckSchema.shape, key)));
  return {
    confirm: true, expectedUpdatedAt: application.updatedAt,
    ...(current.repositoryUrl !== form.repositoryUrl ? { repositoryUrl: String(form.repositoryUrl).trim() } : {}),
    defaultBranch: form.defaultBranch, applicationType: form.applicationType,
    strategy: form.strategy, serviceName: form.serviceName, strategyConfig,
    ...(form.healthUrl ? { healthCheck: { ...healthCheck, url: form.healthUrl, expectedStatus: Number(form.healthExpectedStatus) } } : {})
  };
}

export function needsImportedConfigurationReview(application) {
  const config = application.strategyConfig || {};
  return Boolean((config.importedFrom || config.legacy) && !config.configurationReviewedAt);
}

export function configurationReview(application, form) {
  const changes = configurationChanges(application, form);
  const fullReview = needsImportedConfigurationReview(application);
  if (!changes.length && !fullReview) return null;
  const payload = configurationPayload(application, form);
  const settings = Object.entries(payload).filter(([key]) => !["confirm", "expectedUpdatedAt"].includes(key)).map(([key, value]) => ({
    key,
    label: CONFIGURATION_LABELS[key] || ({ strategyConfig: "Ajustes operativos de estrategia", healthCheck: "Comprobación de salud" })[key] || key,
    value: typeof value === "object" ? JSON.stringify(value, null, 2) : value
  }));
  return { changes, payload, fullReview, settings };
}

const STRATEGY_LABELS = {
  static_nginx: "Web estática", pm2: "App Node con PM2", systemd: "Servicio del sistema",
  docker: "Contenedor Docker", docker_compose: "Docker Compose"
};

/** Readable rows for the `host_authorize` plan step; never exposes raw JSON. */
export function hostAuthorizationSummary(spec) {
  if (!spec || typeof spec !== "object") return [];
  const rows = [];
  const domains = Array.isArray(spec.domains) ? spec.domains.filter(Boolean) : [];
  const nginx = spec.nginx || null;
  rows.push({ key: "app", label: "Aplicación", value: [spec.slug, STRATEGY_LABELS[spec.strategy] || spec.strategy].filter(Boolean).join(" · ") });
  rows.push({ key: "domains", label: domains.length > 1 ? "Dominios" : "Dominio", value: domains.length ? domains.join(", ") : "Sin dominio público" });
  if (spec.projectPath) rows.push({ key: "project", label: "Carpeta del proyecto", value: spec.projectPath });
  if (spec.static && spec.slug) rows.push({ key: "publish", label: "Carpeta de publicación", value: `/var/www/${spec.slug}/current` });
  const webPort = nginx?.webPort ?? spec.port;
  rows.push({
    key: "nginx", label: "Publicación web",
    value: !nginx ? "Sin Nginx" : nginx.kind === "static" ? "Nginx sirve la web estática" : webPort ? `Nginx envía las visitas al puerto ${webPort}` : "Nginx envía las visitas a la app"
  });
  rows.push({ key: "ssl", label: "HTTPS", value: spec.ssl ? (domains.length ? `Certificado para ${domains.join(", ")}` : "Sí") : "No" });
  const ports = [];
  if (spec.port) ports.push(`App ${spec.port}`);
  if (nginx?.webPort && nginx.webPort !== spec.port) ports.push(`Web ${nginx.webPort}`);
  if (nginx?.apiPort) ports.push(`API ${nginx.apiPort}`);
  for (const mapping of spec.docker?.ports || []) ports.push(`Contenedor ${mapping}`);
  if (ports.length) rows.push({ key: "ports", label: "Puertos", value: ports.join(" · "), note: "Solo accesibles desde el propio servidor." });
  if (spec.systemd?.service) {
    const generate = spec.systemd.generate;
    const start = Array.isArray(generate?.start) ? generate.start.join(" ") : generate?.start;
    rows.push({
      key: "service", label: "Servicio", value: spec.systemd.service,
      note: generate ? `Se creará y arrancará con: ${start || "comando configurado"}${generate.environmentFile ? ` · variables de ${generate.environmentFile}` : ""}` : "Ya existe en el servidor; no se modifica."
    });
  }
  if (spec.docker) {
    rows.push({ key: "docker", label: "Contenedor", value: spec.docker.container || spec.slug, note: spec.docker.image ? `Imagen ${spec.docker.image}` : undefined });
  }
  if (spec.compose) {
    const services = spec.compose.services || [];
    rows.push({ key: "compose", label: "Servicios Compose", value: services.length ? services.join(", ") : "Se detectarán automáticamente", note: spec.compose.file ? `Archivo ${spec.compose.file}` : undefined });
  }
  return rows;
}

/** State of the server authorization shown in the application detail. `undefined` means the API does not report it. */
export function deploymentAuthorizationState(authorization) {
  if (authorization === undefined) return null;
  const next = { tone: "pending", title: "Se autorizará en el próximo despliegue" };
  if (!authorization || !authorization.status) return { ...next, detail: "El próximo plan incluirá un paso para registrar los permisos en el servidor." };
  if (authorization.status === "failed") {
    return { tone: "error", title: "No se pudo autorizar", detail: authorization.error || "El servidor rechazó la autorización.", hint: "Revisa la configuración y genera un plan nuevo para reintentarlo." };
  }
  if (authorization.status === "authorized" && authorization.current === false) {
    return { ...next, detail: "La configuración cambió desde la última autorización; el próximo plan la registrará de nuevo." };
  }
  if (authorization.status === "authorized") {
    const date = authorization.authorizedAt ? new Date(authorization.authorizedAt) : null;
    const when = date && Number.isFinite(date.getTime()) ? date.toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" }) : "";
    return { tone: "ok", title: "Autorizada para desplegar", detail: when ? `Permisos registrados en el servidor el ${when}.` : "Permisos registrados en el servidor." };
  }
  return { ...next, detail: "El próximo plan incluirá un paso para registrar los permisos en el servidor." };
}
