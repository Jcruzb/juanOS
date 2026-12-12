// Alta rápida: lógica pura (sin React) para convertir el análisis del repositorio
// (POST /api/projects/inspect) en un formulario, validarlo y generar el payload de POST /api/projects.
// El payload replica `buildCreationPayload` de apps/api/src/repository-inspection.js.

export const PROJECTS_ROOT = "/srv/juanos/projects";

export const DOCKER_WARNING = "Las apps Docker/Compose nuevas necesitan una entrada revisada en el servidor: el alta rápida no puede desplegarlas.";
export const DOCKER_NOTE = "Docker y Docker Compose no están disponibles en el alta rápida.";
export const RUNTIME_REQUIRED = "Elige cómo se ejecuta la app.";

/** Cómo se ejecuta la app, en lenguaje claro (Docker y Compose no se ofrecen). */
export const RUNTIME_OPTIONS = [
  { key: "static", label: "Web estática", hint: "Nginx sirve los archivos del build." },
  { key: "systemd", label: "Servidor con servicio systemd", hint: "JuanOS crea un servicio que mantiene la app en marcha." },
  { key: "pm2", label: "Servidor con PM2", hint: "La app arranca con su ecosystem.config de PM2." },
  { key: "django", label: "Django con systemd", hint: "Gunicorn en un servicio creado por JuanOS." }
];
const DISABLED_RUNTIMES = {
  docker: { key: "docker", label: "Contenedor Docker", disabled: true },
  docker_compose: { key: "docker_compose", label: "Docker Compose", disabled: true }
};

export const APPLICATION_TYPE_LABELS = {
  frontend: "Web (frontend)", backend: "Servidor (backend)", fullstack: "Web + servidor",
  django: "Django", other: "Otro"
};

export const PUBLICATION_LABELS = { static: "Web estática", proxy: "App con puerto" };

export const FIELD_LABELS = {
  repositoryUrl: "Repositorio de GitHub", name: "Nombre", slug: "Identificador (slug)", defaultBranch: "Rama",
  applicationType: "Tipo de aplicación", runtime: "Cómo se ejecuta", localPath: "Carpeta en el servidor",
  workingDirectory: "Directorio de trabajo", frontendPath: "Carpeta del frontend", buildOutputDir: "Carpeta del build",
  packageManager: "Gestor de paquetes", port: "Puerto de la app", serviceName: "Servicio existente",
  systemdGenerate: "Crear el servicio automáticamente", start: "Comando de arranque", nginxEnabled: "Publicar con Nginx",
  nginxKind: "Tipo de publicación", domain: "Dominio", sslActivate: "HTTPS", healthUrl: "Comprobación de salud",
  backupStrategy: "Respaldo antes de migrar", hasBuild: "Ejecutar el build", processName: "Nombre del proceso PM2"
};

/** Campos del formulario que vienen de `recommendations[campo].value` (los últimos van ocultos). */
export const RECOMMENDATION_FIELDS = [
  "name", "slug", "defaultBranch", "applicationType", "strategy", "localPath", "workingDirectory", "frontendPath",
  "buildOutputDir", "packageManager", "port", "serviceName", "systemdGenerate", "start", "nginxEnabled", "nginxKind",
  "domain", "sslActivate", "healthUrl", "backupStrategy", "hasBuild",
  "backendPath", "backendBuild", "frontendPackageManager", "ecosystemFile", "processName", "pythonVenv", "requirements"
];

const RUNTIME_KEYS = ["strategy", "applicationType", "systemdGenerate", "nginxKind", "serviceName", "nginxEnabled", "sslActivate", "hasBuild", "backupStrategy"];
const BOOLEAN_FIELDS = new Set(["systemdGenerate", "nginxEnabled", "sslActivate", "hasBuild", "backendBuild"]);
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@-]*$/;
const START_TOKEN = /^[A-Za-z0-9_./:=,@+%-]+$/;
const GIT_SSH = /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+(?:\.git)?$/;
const GITHUB_URL = /^(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+?(?:\.git)?\/?|git@github\.com:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+?(?:\.git)?)$/;

export function slugify(value) {
  return String(value || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/g, "");
}

/** Forma github.com/<owner>/<repo> que admite el análisis (la API vuelve a validarla). */
export function isGitHubRepositoryUrl(value) {
  const text = String(value || "").trim();
  return GITHUB_URL.test(text) && !text.endsWith("/..") && !/\/\.\.?(?:\.git)?\/?$/.test(text);
}

export function generatedServiceName(slug) {
  return slug ? `juanos-${slug}.service` : "";
}

/** "" mientras no se ha elegido cómo se ejecuta. */
export function runtimeOf(form) {
  if (!form.strategy) return "";
  if (form.strategy === "static_nginx") return "static";
  if (form.strategy === "systemd") return form.applicationType === "django" ? "django" : "systemd";
  return form.strategy;
}

export function runtimeOption(key) {
  return RUNTIME_OPTIONS.find((option) => option.key === key) || DISABLED_RUNTIMES[key] || null;
}

export function isDockerRuntime(form) {
  return form.strategy === "docker" || form.strategy === "docker_compose";
}

export function emptyForm(repositoryUrl = "") {
  return {
    repositoryUrl: String(repositoryUrl || "").trim(), name: "", slug: "", defaultBranch: "main",
    applicationType: "other", strategy: "", localPath: `${PROJECTS_ROOT}/`,
    workingDirectory: ".", frontendPath: "", buildOutputDir: "dist", packageManager: "",
    port: "", serviceName: "", systemdGenerate: false, start: "", nginxEnabled: true, nginxKind: "proxy",
    domain: "", sslActivate: false, healthUrl: "", backupStrategy: "", hasBuild: true,
    backendPath: "", backendBuild: false, frontendPackageManager: "", ecosystemFile: "", processName: "",
    pythonVenv: "", requirements: ""
  };
}

function toFormValue(key, value) {
  if (BOOLEAN_FIELDS.has(key)) return value === true;
  if (value === null || value === undefined) return "";
  return String(value);
}

/**
 * Convierte la respuesta de inspect en { form, recommended }. `recommended` es el formulario tal y como
 * lo propone JuanOS; `form` empieza siendo una copia y es lo que el usuario edita.
 */
export function formFromInspection(inspection) {
  const recs = inspection?.recommendations || {};
  const form = emptyForm(inspection?.repositoryUrl || "");
  if (inspection?.defaultBranch) form.defaultBranch = String(inspection.defaultBranch);
  for (const key of RECOMMENDATION_FIELDS) {
    if (recs[key] && Object.hasOwn(recs[key], "value")) form[key] = toFormValue(key, recs[key].value);
  }
  if (!recs.nginxKind) form.nginxKind = form.strategy === "static_nginx" ? "static" : "proxy";
  if (!recs.hasBuild) form.hasBuild = !["backend", "django", "other"].includes(form.applicationType);
  if (!recs.localPath && form.slug) form.localPath = `${PROJECTS_ROOT}/${form.slug}`;
  if (form.strategy === "systemd" && form.systemdGenerate) form.serviceName = generatedServiceName(form.slug);
  // HTTPS sigue a Nginx + dominio: nunca empieza activado si no se publica.
  form.sslActivate = Boolean(form.sslActivate && form.nginxEnabled && form.domain);
  return { form, recommended: { ...form } };
}

/** Cambia el host de la URL de salud solo si apuntaba al dominio anterior (comparación de texto). */
function followDomain(url, previousDomain, nextDomain) {
  if (!url || !previousDomain) return url;
  const match = /^(https?:\/\/)([^/:?#]+)(.*)$/.exec(url);
  if (!match || match[2] !== previousDomain) return url;
  return nextDomain ? `${match[1]}${nextDomain}${match[3]}` : "";
}

function applyRuntime(form, runtime) {
  const option = RUNTIME_OPTIONS.find((item) => item.key === runtime);
  if (!option) return form;
  const next = { ...form };
  const generated = generatedServiceName(form.slug);
  const serverType = form.frontendPath ? "fullstack" : "backend";
  const wasDjango = form.applicationType === "django";
  if (runtime === "static") {
    next.strategy = "static_nginx";
    next.systemdGenerate = false;
    next.nginxKind = "static";
    next.applicationType = form.frontendPath ? "fullstack" : "frontend";
    if (form.serviceName === generated) next.serviceName = "";
  } else if (runtime === "pm2") {
    // processName y ecosystemFile recomendados se conservan en el formulario.
    next.strategy = "pm2";
    next.systemdGenerate = false;
    next.nginxKind = "proxy";
    if (["django", "frontend", "other"].includes(form.applicationType)) next.applicationType = serverType;
    if (form.serviceName === generated) next.serviceName = "";
  } else {
    next.strategy = "systemd";
    next.systemdGenerate = true;
    next.nginxKind = "proxy";
    next.serviceName = generated;
    if (runtime === "django") next.applicationType = "django";
    else if (["django", "frontend", "other"].includes(form.applicationType)) next.applicationType = serverType;
  }
  if (next.applicationType === "django") {
    next.hasBuild = false;
    if (!next.backupStrategy) next.backupStrategy = "none";
  } else if (wasDjango) {
    next.backupStrategy = "";
    next.hasBuild = true;
  }
  // Primera elección en un repositorio sin estrategia: con dominio se publica con Nginx y HTTPS.
  if (!form.strategy && form.domain) {
    next.nginxEnabled = true;
    next.sslActivate = true;
  }
  return next;
}

/** Aplica un cambio del usuario manteniendo coherentes los campos que dependen de él. */
export function applyQuickEdit(form, key, value) {
  if (key === "runtime") return applyRuntime(form, value);
  const next = { ...form, [key]: value };
  if (key === "name" && (!form.slug || form.slug === slugify(form.name))) {
    return applyQuickEdit(next, "slug", slugify(value));
  }
  if (key === "slug") {
    if (!form.localPath || form.localPath === `${PROJECTS_ROOT}/` || form.localPath === `${PROJECTS_ROOT}/${form.slug}`) {
      next.localPath = `${PROJECTS_ROOT}/${value}`;
    }
    if (next.strategy === "systemd" && next.systemdGenerate) next.serviceName = generatedServiceName(value);
    if (form.slug && form.domain.startsWith(`${form.slug}.`)) {
      next.domain = `${value}${form.domain.slice(form.slug.length)}`;
      next.healthUrl = followDomain(form.healthUrl, form.domain, next.domain);
    }
  }
  if (key === "domain") {
    next.healthUrl = followDomain(form.healthUrl, form.domain, value);
    if (!value) next.sslActivate = false;
  }
  if (key === "port" && /^\d+$/.test(String(value)) && form.strategy === "systemd" && form.systemdGenerate) {
    // gunicorn -b 127.0.0.1:<puerto> y next start -p <puerto> siguen al puerto mientras conserven ese patrón.
    const bind = /^(.*\s(?:-b|--bind)\s+127\.0\.0\.1:)(\d+)$/.exec(form.start);
    const nextPort = /^(.*\s-p\s+)(\d+)$/.exec(form.start);
    if (bind) next.start = `${bind[1]}${value}`;
    else if (nextPort) next.start = `${nextPort[1]}${value}`;
  }
  if (key === "systemdGenerate" && next.strategy === "systemd") {
    const generated = generatedServiceName(next.slug);
    if (value) next.serviceName = generated;
    else if (form.serviceName === generated) next.serviceName = "";
  }
  if (key === "sslActivate" && value) next.nginxEnabled = true;
  if (key === "nginxEnabled" && !value) next.sslActivate = false;
  return next;
}

/** Vuelve a poner el valor recomendado de un campo (o del grupo «Cómo se ejecuta»). */
export function restoreRecommended(form, recommended, field) {
  if (!recommended) return form;
  if (field === "runtime") {
    const next = { ...form };
    for (const key of RUNTIME_KEYS) next[key] = recommended[key];
    if (next.strategy === "systemd" && next.systemdGenerate) next.serviceName = generatedServiceName(next.slug);
    return next;
  }
  const next = applyQuickEdit(form, field, recommended[field]);
  // Recuperar HTTPS recomendado sin dominio dejaría el formulario en error: se recupera también el dominio.
  if (field === "sslActivate" && next.sslActivate && !next.domain && recommended.domain) {
    return applyQuickEdit({ ...next, domain: recommended.domain, healthUrl: next.healthUrl || recommended.healthUrl }, "sslActivate", true);
  }
  if (field === "domain" && !next.healthUrl && recommended.healthUrl && next.domain === recommended.domain) {
    next.healthUrl = recommended.healthUrl;
  }
  return next;
}

export function formatQuickValue(field, value) {
  if (field === "runtime") return runtimeOption(value)?.label || "Sin elegir";
  if (field === "applicationType") return APPLICATION_TYPE_LABELS[value] || value;
  if (field === "nginxKind") return PUBLICATION_LABELS[value] || value;
  if (field === "sslActivate") return value ? "Activado" : "Desactivado";
  if (typeof value === "boolean") return value ? "Sí" : "No";
  if (field === "domain" && !value) return "Sin dominio";
  if (field === "backupStrategy" && value === "none") return "Sin respaldo configurado";
  return value === "" || value === null || value === undefined ? "Sin valor" : String(value);
}

/**
 * Estado de la recomendación de un campo: null si no hay recomendación (modo manual o campo que el
 * análisis no rellenó). `changed` indica si el valor actual difiere del recomendado.
 */
export function recommendationFor(inspection, form, recommended, field) {
  if (!inspection || !recommended) return null;
  const recs = inspection.recommendations || {};
  const sourceKey = field === "runtime" ? "strategy" : field;
  const source = recs[sourceKey];
  if (!source) return null;
  const current = field === "runtime" ? runtimeOf(form) : form[field];
  const value = field === "runtime" ? runtimeOf(recommended) : recommended[field];
  const alternatives = (Array.isArray(source.alternatives) ? source.alternatives : [])
    .map((alternative) => {
      const raw = alternative?.value;
      const formValue = field === "runtime"
        ? (raw === "static_nginx" ? "static" : raw === "systemd" && recommended.applicationType === "django" ? "django" : raw)
        : toFormValue(field, raw);
      return {
        value: formValue,
        label: alternative?.label || formatQuickValue(field, formValue),
        reason: alternative?.reason || "",
        disabled: field === "runtime" ? !RUNTIME_OPTIONS.some((option) => option.key === formValue) : false
      };
    })
    .filter((alternative) => alternative.value !== value && alternative.value !== undefined);
  return {
    value,
    label: formatQuickValue(field, value),
    reason: source.reason || "",
    changed: current !== value,
    alternatives
  };
}

function relativePathError(value, required) {
  const text = String(value || "").trim();
  if (!text) return required ? "Indica una ruta dentro del repositorio (usa . para la raíz)." : "";
  if (text.startsWith("/") || text.includes("\\") || /^[A-Za-z]:/.test(text) || text.split("/").includes("..") || text.length > 300 || /[\u0000-\u001f\u007f]/.test(text)) {
    return "Usa una ruta relativa al repositorio, sin / inicial ni ..";
  }
  return "";
}

export function isValidRepositoryUrl(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 500) return false;
  if (GIT_SSH.test(text)) return true;
  try {
    const url = new URL(text);
    return ["https:", "ssh:"].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function usesAppPort(form) {
  return form.strategy !== "static_nginx";
}

/** Nota del puerto para servicios Node generados (el helper define Environment=PORT=<n>). */
export function portNote(form) {
  const port = String(form.port || "").trim();
  if (form.strategy !== "systemd" || !form.systemdGenerate || form.applicationType === "django" || !/^\d+$/.test(port)) return "";
  return `JuanOS define PORT=${port} para el servicio; tu app debe leer process.env.PORT.`;
}

/** Errores por campo, en español. Vacío = se puede registrar. */
export function quickSetupErrors(form) {
  const errors = {};
  if (!isValidRepositoryUrl(form.repositoryUrl)) errors.repositoryUrl = "Pega la URL del repositorio, por ejemplo https://github.com/usuario/app.";
  const name = String(form.name || "").trim();
  if (name.length < 2 || name.length > 80) errors.name = "Escribe un nombre de 2 a 80 caracteres.";
  if (!SLUG.test(form.slug || "") || form.slug.length > 63) errors.slug = "Usa minúsculas, números y guiones (máximo 63), por ejemplo mi-app.";
  if (!String(form.localPath || "").startsWith("/") || form.localPath.length > 500 || form.localPath.endsWith("/")) {
    errors.localPath = `Indica la carpeta completa, por ejemplo ${PROJECTS_ROOT}/${form.slug || "mi-app"}.`;
  }
  const branch = String(form.defaultBranch || "");
  if (!BRANCH.test(branch) || branch === "HEAD" || branch.includes("..") || branch.includes("//") || branch.endsWith("/") || branch.endsWith(".") ||
    branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    errors.defaultBranch = "Escribe un nombre de rama válido, por ejemplo main.";
  }
  if (!form.strategy) errors.runtime = RUNTIME_REQUIRED;
  else if (isDockerRuntime(form)) errors.runtime = DOCKER_WARNING;
  const domain = String(form.domain || "").trim();
  if (domain && !HOSTNAME.test(domain)) errors.domain = "Escribe un dominio válido, por ejemplo app.midominio.com (sin https:// ni barras).";
  else if (!domain && form.nginxEnabled) errors.domain = "Indica el dominio en el que se publicará (o desactiva «Publicar con Nginx» en Ajustes avanzados).";
  else if (!domain && form.sslActivate) errors.domain = "HTTPS necesita un dominio.";
  if (form.sslActivate && !form.nginxEnabled) errors.sslActivate = "HTTPS necesita publicar con Nginx.";
  const port = String(form.port || "").trim();
  if (usesAppPort(form) && form.strategy) {
    if (port && (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)) errors.port = "Usa un número entre 1024 y 65535.";
    else if (!port && form.nginxEnabled && form.nginxKind === "proxy") errors.port = "Indica el puerto en el que escucha la app para que Nginx le envíe las visitas.";
  }
  if (form.strategy === "systemd" && form.systemdGenerate) {
    const tokens = String(form.start || "").trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) errors.start = "Escribe el comando que arranca la app, por ejemplo node server/index.js.";
    else if (String(form.start).trim().length > 500) errors.start = "El comando es demasiado largo (máximo 500 caracteres).";
    else if (tokens.length > 40) errors.start = "El comando admite como máximo 40 partes separadas por espacios.";
    else if (!tokens.every((token) => START_TOKEN.test(token))) errors.start = "Usa solo letras, números y . / : = , @ + % - _ separados por espacios; sin ; $ | & comillas ni redirecciones.";
  } else if (form.strategy === "systemd") {
    const service = String(form.serviceName || "").trim();
    if (!service) errors.serviceName = "Indica el nombre del servicio que ya existe en el servidor.";
    else if (!UNIT_NAME.test(service) || service.length > 200) errors.serviceName = "Usa letras, números y . _ @ - sin espacios.";
  }
  const processName = String(form.processName || "").trim();
  if (form.strategy === "pm2" && processName && (!UNIT_NAME.test(processName) || processName.length > 200)) errors.processName = "Usa letras, números y . _ @ - sin espacios.";
  for (const [key, required] of [["workingDirectory", true], ["buildOutputDir", false], ["frontendPath", false]]) {
    const message = relativePathError(form[key], required);
    if (message) errors[key] = message;
  }
  if (form.healthUrl) {
    let valid = false;
    try {
      const url = new URL(form.healthUrl);
      valid = ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && form.healthUrl.length <= 2000;
    } catch { valid = false; }
    if (!valid) errors.healthUrl = "Usa una URL http(s) completa, por ejemplo https://app.midominio.com/api/health.";
  }
  return errors;
}

/** Orden en que se enfoca el primer campo con error al registrar. */
export const FIELD_ORDER = [
  "repositoryUrl", "name", "runtime", "start", "domain", "sslActivate",
  "defaultBranch", "slug", "applicationType", "localPath", "workingDirectory", "frontendPath", "buildOutputDir",
  "packageManager", "hasBuild", "port", "systemdGenerate", "serviceName", "processName", "nginxEnabled", "healthUrl", "backupStrategy"
];
/** Campos dentro de «Ajustes avanzados»; los de ROUTE_FIELDS están además en «Rutas». */
export const ADVANCED_FIELDS = FIELD_ORDER.slice(6);
export const ROUTE_FIELDS = ["slug", "applicationType", "localPath"];

/** Campo que hay que enfocar para el primer error (slug/carpeta vacíos se corrigen desde Nombre). */
export function firstInvalidField(form, errors) {
  const first = FIELD_ORDER.find((key) => errors[key]);
  if ((first === "slug" || first === "localPath") && !form.slug) return "name";
  return first || null;
}

export function effectiveServiceName(form) {
  if (form.strategy === "systemd" && form.systemdGenerate) return generatedServiceName(form.slug);
  if (form.strategy === "pm2") return String(form.processName || "").trim() || form.slug;
  return String(form.serviceName || "").trim() || form.slug;
}

/** Línea de resumen de «Ajustes avanzados». */
export function advancedSummary(form) {
  const parts = [];
  const port = String(form.port || "").trim();
  if (usesAppPort(form) && port) parts.push(`Puerto ${port}`);
  if (form.strategy === "systemd") parts.push(effectiveServiceName(form) || "servicio sin nombre");
  else if (form.strategy === "pm2") parts.push(`PM2 ${effectiveServiceName(form)}`);
  parts.push(form.nginxEnabled ? `Nginx ${form.nginxKind === "static" ? "estático" : "proxy"}` : "Sin Nginx");
  let health = "sin comprobación de salud";
  if (form.healthUrl) {
    const match = /^https?:\/\/[^/?#]+([^?#]*)/.exec(form.healthUrl);
    health = `salud ${match?.[1] || "/"}`;
  }
  parts.push(health);
  return parts.join(" · ");
}

/** Resumen corto de lo detectado: «Servidor Node + Vite + React». */
export function compactDetected(detected) {
  const items = (Array.isArray(detected) ? detected : [])
    .map((item) => String(item))
    .filter((item) => !/^(Ruta de salud|También|WSGI)/i.test(item))
    .map((item) => item.replace(/\s*\(.*\)\s*$/, "").replace(/\s+con\s+.*$/, "").replace(/\s+en\s+\S+$/, "").trim())
    .filter(Boolean);
  return [...new Set(items)].join(" + ");
}

/** Cuerpo de POST /api/projects (mismo resultado que buildCreationPayload de la API). */
export function quickSetupPayload(form) {
  const strategy = form.strategy || null;
  const slug = form.slug;
  const domain = String(form.domain || "").trim().toLowerCase();
  const portText = String(form.port || "").trim();
  const port = strategy !== "static_nginx" && /^\d+$/.test(portText) ? Number(portText) : null;
  const serviceName = effectiveServiceName(form);
  const usesNode = ["frontend", "backend", "fullstack"].includes(form.applicationType);
  const frontendPath = String(form.frontendPath || "").trim();
  const buildOutputDir = String(form.buildOutputDir || "").trim();
  const nginxEnabled = Boolean(form.nginxEnabled && domain);
  const nginxKind = form.nginxKind === "static" ? "static" : "proxy";
  const sslActive = Boolean(form.sslActivate && domain);
  const strategyConfig = {
    workingDirectory: String(form.workingDirectory || ".").trim() || ".",
    hasBuild: Boolean(form.hasBuild)
  };
  if (usesNode && form.packageManager) strategyConfig.packageManager = form.packageManager;
  if (buildOutputDir && buildOutputDir !== ".next") strategyConfig.buildOutputDir = buildOutputDir;
  if (frontendPath) {
    strategyConfig.frontendPath = frontendPath;
    if (form.backendPath) strategyConfig.backendPath = form.backendPath;
    if (form.frontendPackageManager) strategyConfig.frontendPackageManager = form.frontendPackageManager;
    strategyConfig.backendBuild = Boolean(form.backendBuild);
  }
  if (port !== null) strategyConfig.port = port;
  if (strategy === "pm2") {
    strategyConfig.processName = serviceName;
    if (form.ecosystemFile) strategyConfig.ecosystemFile = form.ecosystemFile;
  }
  if (strategy === "systemd") {
    strategyConfig.systemdUnit = form.systemdGenerate
      ? { generate: true, start: String(form.start || "").trim().split(/\s+/).filter(Boolean).join(" ") }
      : { generate: false };
  }
  strategyConfig.nginx = nginxEnabled
    ? { enabled: true, kind: nginxKind, domain, ...(nginxKind === "proxy" && port !== null ? { webPort: port } : {}) }
    : { enabled: false };
  strategyConfig.ssl = { activate: sslActive, includeWww: false, ...(sslActive ? { domain } : {}) };
  if (form.applicationType === "django") {
    strategyConfig.pythonVenv = form.pythonVenv || "venv";
    if (form.requirements) strategyConfig.requirements = form.requirements;
  }
  if (form.backupStrategy) strategyConfig.backupStrategy = form.backupStrategy;
  const payload = {
    name: String(form.name || "").trim(),
    slug,
    localPath: String(form.localPath || "").trim(),
    repositoryUrl: String(form.repositoryUrl || "").trim(),
    defaultBranch: String(form.defaultBranch || "main").trim(),
    deploymentType: isDockerRuntime(form) ? "docker-compose" : "systemd",
    serviceName,
    applicationType: form.applicationType,
    ...(strategy ? { strategy } : {}),
    strategyConfig,
    isJuanOS: false
  };
  if (domain) payload.domain = domain;
  if (form.healthUrl) payload.healthCheck = { url: form.healthUrl.trim(), expectedStatus: 200, timeoutMs: 5000, retries: 3 };
  return payload;
}

/** Texto del botón de confirmación del plan en DeploymentsView (debe coincidir). */
export const CONFIRM_PLAN_LABEL = "Confirmar y ejecutar";

/** Mensaje que acompaña a la pestaña de despliegues tras el alta. */
export function planHandoffNotice(planError) {
  if (!planError) {
    return { tone: "ok", text: `Aplicación registrada. Abajo tienes el plan de despliegue: revísalo y pulsa «${CONFIRM_PLAN_LABEL}» (todavía no se ha desplegado nada).` };
  }
  return {
    tone: "error",
    text: "La aplicación se registró, pero el plan de despliegue no se pudo preparar.",
    detail: String(planError),
    hint: "Corrige lo necesario en «Configuración» y pulsa «Generar plan» aquí."
  };
}
