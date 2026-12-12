// Contract 2: the host authorization spec of an application's deployment.
// Pure functions only (no zod, no database): the spec is derived from the
// reviewed application record, embedded in the plan's host-authorize step and
// handed by the worker to the root helper (`authorize-deployment`).
import { deploymentPlanHash } from "./deployment-plan.js";

export const DEPLOYMENT_AUTHORIZATION_VERSION = 1;

export function generatedServiceName(slug) {
  return `juanos-${slug}.service`;
}

export function generatesSystemdUnit(application) {
  return application?.strategy === "systemd" && application.strategyConfig?.systemdUnit?.generate === true;
}

// Service the plan acts on: the generated unit when JuanOS creates it,
// otherwise the configured one.
export function effectiveServiceName(application) {
  if (generatesSystemdUnit(application)) return generatedServiceName(application.slug);
  return application?.strategyConfig?.serviceName || application?.serviceName || null;
}

export function managedDockerName(slug) {
  return `juanos-app-${slug}`;
}

export function effectiveDomain(application) {
  const config = application?.strategyConfig || {};
  return config.nginx?.domain || config.ssl?.domain || application?.domain || null;
}

export function startLineTokens(start) {
  return String(start || "").trim().split(/\s+/).filter(Boolean);
}

function withDefined(entries) {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined && value !== null));
}

export function deploymentAuthorizationSpec(application) {
  if (!application || application.isJuanOS) return null;
  const config = application.strategyConfig || {};
  const strategy = application.strategy;
  const port = Number.isInteger(config.port) ? config.port : null;

  const publishesStatic = publishesStaticRelease(application);

  // Domains travel only when the application publishes with Nginx or HTTPS:
  // several applications may share a registered domain (ControlAnts backend
  // and frontend) and the helper refuses a domain owned by another entry.
  // The helper compares domains in lowercase.
  const publishes = Boolean(config.nginx?.enabled || config.ssl?.activate);
  const domain = publishes ? effectiveDomain(application)?.toLowerCase() || null : null;
  const domains = domain ? [domain] : [];
  if (domain && config.ssl?.includeWww && !domain.startsWith("www.")) domains.push(`www.${domain}`);

  // An nginx section the helper would refuse is left out (null): for an
  // existing application its hand-written policy keeps governing Nginx, and a
  // new application is refused earlier by assertDeploymentAuthorizable.
  const kind = nginxKind(application);
  const webPort = config.nginx?.webPort ?? port ?? undefined;
  const nginxUsable = Boolean(config.nginx?.enabled && domain) &&
    (kind === "static" ? publishesStatic : webPort !== undefined);
  const nginx = nginxUsable ? withDefined(kind === "static"
    ? [["kind", "static"]]
    : [["kind", "proxy"], ["webPort", webPort], ["apiPort", config.nginx.apiPort]]) : null;

  // The helper names JuanOS-created Docker resources juanos-app-<slug> (an
  // operator-written docker section is kept whole and these are ignored).
  const docker = strategy === "docker" ? {
    image: managedDockerName(application.slug),
    container: managedDockerName(application.slug),
    dockerfile: config.dockerfile || "Dockerfile",
    ports: port ? [`127.0.0.1:${port}:${config.containerPort || port}`] : []
  } : null;

  const compose = strategy === "docker_compose" ? {
    file: config.composeFile || "compose.yml",
    services: Array.isArray(config.composeServices) ? [...config.composeServices] : []
  } : null;

  const systemd = strategy === "systemd" ? {
    service: effectiveServiceName(application),
    generate: generatesSystemdUnit(application) ? withDefined([
      ["start", startLineTokens(config.systemdUnit.start)],
      ["workingDirectory", config.workingDirectory || "."],
      ["environmentFile", config.systemdUnit.environmentFile]
    ]) : null
  } : null;

  const spec = {
    version: DEPLOYMENT_AUTHORIZATION_VERSION,
    slug: application.slug,
    projectPath: application.localPath,
    strategy,
    domains,
    nginx,
    ssl: Boolean(config.ssl?.activate && domain),
    static: publishesStatic,
    docker,
    compose,
    systemd,
    port
  };
  return { spec, hash: deploymentAuthorizationHash(spec) };
}

function configurationRequired(message) {
  return Object.assign(new Error(message), { code: "APPLICATION_CONFIGURATION_REQUIRED", status: 409 });
}

// Configuration the root helper would reject, reported while generating the
// plan with a message the user can act on in Configuración.
// Applies to every application: apiPort only makes sense for an app with a
// port (the schema refuses an explicit static kind with apiPort as well).
// The remaining checks apply only to NEW applications (repositoryExists ===
// false); an existing application keeps its hand-written host policy for
// whatever its configuration leaves undefined, so it never gets a new 409.
export function assertDeploymentAuthorizable(application) {
  const config = application?.strategyConfig || {};
  if (config.nginx?.enabled && nginxKind(application) === "static" && config.nginx.apiPort !== undefined) {
    throw configurationRequired("El puerto API solo se usa cuando Nginx publica una app con puerto; quítalo o cambia el tipo a app con puerto.");
  }
  if (application?.repositoryExists !== false) return;
  if ((config.nginx?.enabled || config.ssl?.activate) && !effectiveDomain(application)) {
    throw configurationRequired("Para publicar con Nginx o activar HTTPS indica el dominio de la aplicación.");
  }
  if (config.nginx?.enabled) {
    if (nginxKind(application) === "proxy" && config.nginx.webPort === undefined && !Number.isInteger(config.port)) {
      throw configurationRequired("Nginx como app con puerto necesita el puerto web o el puerto de la aplicación.");
    }
    if (nginxKind(application) === "static" && !publishesStaticRelease(application)) {
      throw configurationRequired("Nginx como web estática solo está disponible si la aplicación publica una web estática.");
    }
  }
  // The root helper cannot register new Docker/Compose applications safely
  // yet; existing hand-written entries are only extended with actions.
  if (["docker", "docker_compose"].includes(application.strategy)) {
    throw configurationRequired("El alta automática admite web estática, PM2 y systemd. Las apps Docker o Compose nuevas necesitan una entrada revisada en la política del servidor.");
  }
  if (application.strategy === "systemd" && !effectiveServiceName(application)) {
    throw configurationRequired("Indica el servicio systemd de la aplicación o activa la creación automática del servicio.");
  }
}

// The helper requires a systemd service name; an existing systemd
// application without one cannot be described and keeps its policy as is.
export function deploymentAuthorizationIncomplete(spec) {
  return Boolean(spec?.systemd && !spec.systemd.service);
}

function nginxKind(application) {
  return application?.strategyConfig?.nginx?.kind || (application?.strategy === "static_nginx" ? "static" : "proxy");
}

// Mirrors the plan: Docker strategies never publish a static release.
function publishesStaticRelease(application) {
  const strategy = application?.strategy;
  return strategy === "static_nginx" ||
    (!["docker", "docker_compose"].includes(strategy) &&
      application?.applicationType === "fullstack" && Boolean(application?.strategyConfig?.frontendPath));
}

export function deploymentAuthorizationHash(spec) {
  return deploymentPlanHash(spec);
}

// The stored authorization covers the current configuration only when it was
// granted for exactly the same spec.
export function deploymentAuthorizationCurrent(authorization, specHash) {
  return Boolean(specHash) && authorization?.status === "authorized" && authorization.specHash === specHash;
}

export function encodeAuthorizationSpec(spec) {
  return Buffer.from(JSON.stringify(spec), "utf8").toString("base64url");
}

// Public view of the stored authorization for the application page.
export function deploymentAuthorizationView(application, stored) {
  const computed = deploymentAuthorizationSpec(application);
  return {
    status: stored?.status || null,
    specHash: stored?.specHash || null,
    authorizedAt: stored?.authorizedAt || null,
    error: stored?.error || null,
    current: computed ? deploymentAuthorizationCurrent(stored, computed.hash) : true
  };
}
