import crypto from "node:crypto";
import { assertDeploymentAuthorizable, deploymentAuthorizationCurrent, deploymentAuthorizationIncomplete, deploymentAuthorizationSpec, effectiveDomain, effectiveServiceName } from "./deployment-authorization.js";

export const DEPLOYMENT_PLAN_VERSION = 2;
export const PLAN_ACTIONS = new Set([
  "recovery_snapshot",
  "recovery_verify",
  "host_authorize",
  "preflight_system",
  "port_check",
  "git_clone",
  "git_status",
  "git_fetch",
  "git_compare",
  "git_fast_forward",
  "package_install",
  "package_build",
  "python_install",
  "database_backup",
  "django_migrate",
  "django_collectstatic",
  "static_publish",
  "pm2_reload",
  "systemd_restart",
  "docker_build",
  "docker_recreate",
  "docker_compose_pull",
  "docker_compose_build",
  "docker_compose_up",
  "docker_compose_restart",
  "nginx_validate_reload",
  "nginx_configure",
  "certbot_issue",
  "certbot_dry_run",
  "dns_validate",
  "http_port_validate",
  "deployed_marker",
  "rollback_release",
  "self_update",
  "health_check"
]);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function deploymentPlanHash(plan) {
  return crypto.createHash("sha256").update(JSON.stringify(stableValue(plan))).digest("hex");
}

export function assertNormalizedApplication(application, operation = "update") {
  const config = application.strategyConfig || {};
  const codeMutation = ["deploy", "update", "repair"].includes(operation);
  const needsStrategy = codeMutation || ["restart", "rollback"].includes(operation);
  if ((needsStrategy && !["static_nginx", "pm2", "systemd", "docker", "docker_compose"].includes(application.strategy))
      || (codeMutation && (config.importedFrom || config.legacy) && !config.configurationReviewedAt)) {
    throw Object.assign(new Error("La aplicación importada requiere revisar y guardar su configuración antes de generar un plan."), { code: "APPLICATION_CONFIGURATION_REQUIRED", status: 409 });
  }
}

export function deploymentConfigurationHash(application) {
  const keys = ["id", "slug", "localPath", "defaultBranch", "repositoryUrl", "applicationType", "strategy", "strategyConfig", "serviceName", "isJuanOS", "domain", "healthCheck"];
  return deploymentPlanHash(Object.fromEntries(keys.map((key) => [key, application[key] ?? null])));
}

function step(stepKey, name, action, input = {}, requiresSudo = false) {
  return { stepKey, name, action, input, requiresSudo };
}

export function buildDeploymentPlan(application, operation) {
  if (!["deploy", "update", "repair", "restart", "ssl_test", "recovery", "recovery_test", "rollback"].includes(operation)) {
    throw Object.assign(new Error("Operación no soportada"), { code: "UNSUPPORTED_OPERATION" });
  }
  assertNormalizedApplication(application, operation);
  const steps = [];
  const warnings = [];
  const isUpdateLike = operation === "deploy" || operation === "update" || operation === "repair";
  const config = application.strategyConfig || {};

  if (operation === "recovery") {
    steps.push(step("recovery", "Crear y verificar recovery cifrado", "recovery_snapshot", {
      reason: "manual"
    }));
    return finalizePlan(application, operation, steps, warnings);
  }
  if (operation === "recovery_test") {
    if (!application.recoverySnapshot) {
      throw Object.assign(new Error("No existe un recovery remoto disponible para verificar"), {
        code: "RECOVERY_NOT_AVAILABLE"
      });
    }
    steps.push(step("recovery-verify", "Descargar, descifrar y verificar recovery", "recovery_verify", {
      snapshotId: application.recoverySnapshot.id,
      remotePath: application.recoverySnapshot.remotePath,
      checksum: application.recoverySnapshot.checksum
    }, true));
    return finalizePlan(application, operation, steps, warnings);
  }
  if (operation === "ssl_test") {
    steps.push(step("certbot-dry-run", "Probar renovación Certbot", "certbot_dry_run", {
      domain: application.domain || config.domain || null
    }, true));
    return finalizePlan(application, operation, steps, warnings);
  }
  if (operation === "rollback") {
    if (application.strategy !== "static_nginx") {
      throw Object.assign(new Error(
        "Rollback automático solo está disponible para frontend estático con releases; no incluye datos."
      ), { code: "ROLLBACK_NOT_AVAILABLE" });
    }
    steps.push(step("rollback", "Activar última release funcional", "rollback_release", {
      strategy: application.strategy
    }, true));
    appendHealthStep(steps, warnings, application.healthCheck);
    return finalizePlan(application, operation, steps, warnings);
  }

  if (application.isJuanOS && isUpdateLike) {
    steps.push(step(
      "recovery",
      "Crear recovery previo de JuanOS",
      "recovery_snapshot",
      { reason: `${operation}:juanos` },
      true
    ));
  }
  if (isUpdateLike) {
    const cloneStep = () => step("git-clone", "Clonar repositorio", "git_clone", {
      repositoryUrl: application.repositoryUrl,
      branch: application.defaultBranch,
      targetCommit: application.targetCommit
    });
    // The root helper only acts on applications declared in the host policy,
    // and the policy requires an existing project directory. A new
    // application is therefore cloned first, then authorized, then checked.
    // JuanOS keeps its original order and never authorizes itself.
    const cloneFirst = application.repositoryExists === false && !application.isJuanOS;
    if (cloneFirst) steps.push(cloneStep());
    if (!application.isJuanOS) appendAuthorizationStep(steps, warnings, application);
    steps.push(step("preflight", "Comprobar herramientas y configuración", "preflight_system", {
      strategy: application.strategy,
      applicationType: application.applicationType
    }));
    // An update reuses the application's listener. Requiring that port to be
    // free rejects every healthy deployment before Compose can reconcile it.
    // Initial deployments still check availability; runtime binding and the
    // publication/health checks remain responsible for detecting conflicts.
    if (config.port && (operation === "deploy" || application.repositoryExists === false)) {
      steps.push(step("port-check", `Comprobar puerto ${config.port}`, "port_check", {
        port: config.port
      }));
    }
    if (application.repositoryExists === false) {
      if (!cloneFirst) steps.push(cloneStep());
    } else {
      steps.push(step("git-status", "Comprobar cambios locales", "git_status"));
      steps.push(step("git-fetch", "Actualizar referencias remotas", "git_fetch", { branch: application.defaultBranch, targetCommit: application.targetCommit }));
      steps.push(step("git-compare", "Comparar commits", "git_compare", {
        branch: application.defaultBranch,
        targetCommit: application.targetCommit
      }));
      steps.push(step("git-advance", "Avanzar al commit revisado", "git_fast_forward", {
        branch: application.defaultBranch,
        targetCommit: application.targetCommit
      }));
    }
  }

  if (application.isJuanOS && isUpdateLike) {
    steps.push(step("self-update", "Preparar y activar release JuanOS", "self_update", {
      operation,
      strategy: application.strategy
    }, true));
  } else {
    appendStrategySteps(steps, application, operation);
  }

  if (isUpdateLike) {
    steps.push(step("deployed-marker", "Registrar artefacto desplegado", "deployed_marker", {
      strategy: application.strategy
    }));
  }
  appendHealthStep(steps, warnings, application.healthCheck);

  return finalizePlan(application, operation, steps, warnings);
}

function appendAuthorizationStep(steps, warnings, application) {
  const authorization = deploymentAuthorizationSpec(application);
  if (!authorization) return;
  if (deploymentAuthorizationCurrent(application.deploymentAuthorization, authorization.hash)) return;
  assertDeploymentAuthorizable(application);
  if (deploymentAuthorizationIncomplete(authorization.spec)) {
    // Only reachable for an existing application (a new one gets a 409).
    warnings.push({
      code: "HOST_AUTHORIZATION_SKIPPED",
      message: "Falta el servicio systemd; el servidor seguirá usando su política actual sin autorizar cambios."
    });
    return;
  }
  steps.push(step("host-authorize", "Autorizar la aplicación en el servidor", "host_authorize", {
    spec: authorization.spec,
    specHash: authorization.hash
  }, true));
}

function finalizePlan(application, operation, steps, warnings) {
  const plan = {
    version: DEPLOYMENT_PLAN_VERSION,
    applicationId: application.id,
    applicationSlug: application.slug,
    operation,
    strategy: application.strategy,
    configurationHash: deploymentConfigurationHash(application),
    repositoryExists: application.repositoryExists !== false,
    repositoryOrigin: application.repositoryOrigin || null,
    sourceBranch: application.currentBranch || null,
    sourceCommitSha: application.currentCommit || null,
    targetCommitSha: ["deploy", "update", "repair"].includes(operation) ? application.targetCommit : null,
    targetBranch: application.defaultBranch,
    isJuanOS: Boolean(application.isJuanOS),
    warnings,
    steps
  };
  assertSafeDeploymentPlan(plan);
  return { plan, hash: deploymentPlanHash(plan) };
}

function appendStrategySteps(steps, application, operation) {
  const config = application.strategyConfig || {};
  const strategy = application.strategy;
  const applicationType = application.applicationType;
  if (operation === "restart") {
    appendRestartStep(steps, strategy, config, application);
    return;
  }

  if (strategy === "docker_compose") {
    if (operation === "update" && config.pullImages) {
      steps.push(step("compose-pull", "Descargar imágenes", "docker_compose_pull", {
        composeFile: config.composeFile || "compose.yml"
      }, true));
    }
    steps.push(step("compose-build", "Construir servicios Docker Compose", "docker_compose_build", {
      composeFile: config.composeFile || "compose.yml"
    }, true));
    steps.push(step("compose-up", "Crear o actualizar servicios Docker Compose", "docker_compose_up", {
      composeFile: config.composeFile || "compose.yml"
    }, true));
    appendPublicationSteps(steps, application);
    return;
  }
  if (strategy === "docker") {
    steps.push(step("docker-build", "Construir imagen Docker", "docker_build", {
      dockerfile: config.dockerfile || "Dockerfile",
      imageName: config.imageName || application.slug
    }, true));
    steps.push(step("docker-recreate", "Recrear contenedor Docker", "docker_recreate", {
      containerName: config.containerName || application.slug,
      imageName: config.imageName || application.slug,
      port: config.port || null
    }, true));
    appendPublicationSteps(steps, application);
    return;
  }

  if (applicationType === "fullstack" && config.frontendPath) {
    appendNodeBuildSteps(steps, "frontend", config.frontendPath, config.frontendPackageManager, true);
    appendNodeBuildSteps(
      steps,
      "backend",
      config.backendPath || ".",
      config.backendPackageManager || config.packageManager,
      Boolean(config.backendBuild)
    );
    steps.push(step("publish-static", "Publicar frontend por release", "static_publish", {
      workingDirectory: config.frontendPath,
      outputDirectory: config.buildOutputDir || "dist"
    }, true));
  } else if (applicationType === "django") {
    steps.push(step("python-install", "Instalar dependencias Python", "python_install", {
      workingDirectory: config.workingDirectory || ".",
      venv: config.pythonVenv || "venv",
      requirements: config.requirements || "requirements.txt"
    }));
    if (!["pg_dump_local", "docker_exec_pg_dump", "custom_script"].includes(config.backupStrategy)) {
      throw Object.assign(new Error("Las migraciones Django requieren configurar un backup verificable antes de generar el plan."), { code: "DATABASE_BACKUP_REQUIRED", status: 409 });
    }
    {
      steps.push(step("database-backup", "Crear backup previo de base de datos", "database_backup", {
        strategy: config.backupStrategy
      }, config.backupStrategy !== "pg_dump_local"));
    }
    steps.push(step("django-migrate", "Ejecutar migraciones Django", "django_migrate", {
      workingDirectory: config.workingDirectory || ".",
      venv: config.pythonVenv || "venv"
    }));
    if (config.collectstatic !== false) {
      steps.push(step("django-collectstatic", "Recopilar archivos estáticos", "django_collectstatic", {
        workingDirectory: config.workingDirectory || ".",
        venv: config.pythonVenv || "venv"
      }));
    }
  } else {
    appendNodeBuildSteps(steps, "application", config.workingDirectory || ".", config.packageManager, Boolean(config.hasBuild ?? true));
  }

  if (strategy === "static_nginx") {
    if (applicationType !== "fullstack") {
      steps.push(step("publish-static", "Publicar frontend por release", "static_publish", {
        workingDirectory: config.workingDirectory || ".",
        outputDirectory: config.buildOutputDir || "dist"
      }, true));
    }
  } else if (strategy === "pm2") {
    steps.push(step("pm2-reload", "Recargar aplicación con PM2", "pm2_reload", {
      ecosystemFile: config.ecosystemFile || "ecosystem.config.cjs",
      processName: config.processName || application.slug
    }));
  } else if (strategy === "systemd") {
    steps.push(step("systemd-restart", "Reiniciar unidad systemd", "systemd_restart", {
      serviceName: effectiveServiceName(application)
    }, true));
  }

  appendPublicationSteps(steps, application);
}

function appendPublicationSteps(steps, application) {
  const config = application.strategyConfig || {};
  if (config.nginx?.enabled) {
    steps.push(step("nginx-configure", "Generar vhost Nginx desde política", "nginx_configure", {}, true));
    steps.push(step("nginx-reload", "Validar y recargar Nginx", "nginx_validate_reload", {}, true));
  }
  if (config.ssl?.activate) {
    // nginx.domain || ssl.domain || application.domain (unchanged unless nginx.domain is set).
    const domain = effectiveDomain(application);
    steps.push(step("dns-validate", "Validar DNS contra la IP de la VPS", "dns_validate", {
      domain
    }));
    steps.push(step("http-port", "Comprobar que el puerto 80 está escuchando", "http_port_validate", {
      port: 80
    }, true));
    steps.push(step("certbot-issue", "Activar certificado SSL", "certbot_issue", {
      domain,
      includeWww: Boolean(config.ssl.includeWww)
    }, true));
  }
}

function appendNodeBuildSteps(steps, prefix, workingDirectory, packageManager = null, hasBuild = true) {
  steps.push(step(`${prefix}-install`, `Instalar dependencias de ${prefix}`, "package_install", {
    workingDirectory,
    packageManager
  }));
  if (hasBuild) {
    steps.push(step(`${prefix}-build`, `Construir ${prefix}`, "package_build", {
      workingDirectory,
      packageManager,
      scriptName: "build"
    }));
  }
}

function appendRestartStep(steps, strategy, config, application) {
  if (strategy === "pm2") {
    steps.push(step("pm2-reload", "Reiniciar proceso PM2 con entorno actualizado", "pm2_reload", {
      ecosystemFile: config.ecosystemFile || "ecosystem.config.cjs",
      processName: config.processName
    }));
  } else if (strategy === "systemd") {
    steps.push(step("systemd-restart", "Reiniciar unidad systemd", "systemd_restart", {
      // Unchanged for configured units; a generated unit is always juanos-<slug>.service.
      serviceName: application.strategyConfig?.systemdUnit?.generate ? effectiveServiceName(application) : config.serviceName
    }, true));
  } else if (strategy === "docker_compose") {
    steps.push(step("compose-restart", "Reiniciar servicios Docker Compose", "docker_compose_restart", {
      composeFile: config.composeFile || "compose.yml"
    }, true));
  } else if (strategy === "docker") {
    steps.push(step("docker-recreate", "Recrear contenedor Docker", "docker_recreate", {
      containerName: config.containerName,
      imageName: config.imageName,
      port: config.port || null
    }, true));
  } else {
    steps.push(step("nginx-reload", "Validar y recargar Nginx", "nginx_validate_reload", {}, true));
  }
}

function appendHealthStep(steps, warnings, healthCheck) {
  if (healthCheck) {
    steps.push(step("health", "Comprobar salud HTTP", "health_check", {
      id: healthCheck.id || null,
      url: healthCheck.url,
      expectedStatus: healthCheck.expectedStatus,
      timeoutMs: healthCheck.timeoutMs,
      retries: healthCheck.retries,
      responseMatch: healthCheck.responseMatch
    }));
  } else {
    warnings.push({
      code: "HEALTH_NOT_CONFIGURED",
      message: "No hay health check configurado; el resultado no se marcará como saludable."
    });
  }
}

export function assertSafeDeploymentPlan(plan) {
  if (!plan || plan.version !== DEPLOYMENT_PLAN_VERSION || !Array.isArray(plan.steps) || !plan.steps.length) {
    throw Object.assign(new Error("Plan obsoleto o no válido. Genera y confirma un nuevo plan."), { code: "INVALID_PLAN" });
  }
  const keys = new Set();
  for (const current of plan.steps) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(current.stepKey) || keys.has(current.stepKey)) {
      throw Object.assign(new Error("El plan contiene pasos duplicados o inválidos"), { code: "INVALID_PLAN_STEP" });
    }
    if (!PLAN_ACTIONS.has(current.action)) {
      throw Object.assign(new Error(`Acción de plan no permitida: ${current.action}`), { code: "UNSAFE_PLAN_ACTION" });
    }
    if (containsCommandLikeInput(current.input)) {
      throw Object.assign(new Error("El plan contiene comandos arbitrarios"), { code: "UNSAFE_PLAN_INPUT" });
    }
    keys.add(current.stepKey);
  }
  if (!/^[a-f0-9]{64}$/.test(plan.configurationHash || "")) throw Object.assign(new Error("Falta la configuración revisada"), { code: "INVALID_PLAN" });
  if (["deploy", "update", "repair"].includes(plan.operation)) {
    if (!/^[a-f0-9]{40}$/.test(plan.targetCommitSha || "") || (plan.repositoryExists && (!/^[a-f0-9]{40}$/.test(plan.sourceCommitSha || "") || plan.sourceBranch !== plan.targetBranch))) {
      throw Object.assign(new Error("El plan requiere la rama real y un commit objetivo concreto"), { code: "INVALID_PLAN_TARGET" });
    }
    for (const item of plan.steps.filter((item) => ["git_clone", "git_fetch", "git_compare", "git_fast_forward"].includes(item.action))) {
      if (item.input.targetCommit !== plan.targetCommitSha || item.input.branch !== plan.targetBranch) throw Object.assign(new Error("El paso Git no coincide con el commit revisado"), { code: "INVALID_PLAN_TARGET" });
    }
  }
  const migration = plan.steps.findIndex((item) => item.action === "django_migrate");
  if (migration >= 0 && !plan.steps.slice(0, migration).some((item) => item.action === "database_backup" && ["pg_dump_local", "docker_exec_pg_dump", "custom_script"].includes(item.input.strategy))) {
    throw Object.assign(new Error("La migración requiere un backup previo verificable"), { code: "DATABASE_BACKUP_REQUIRED" });
  }
  for (const item of plan.steps.filter((current) => current.action === "host_authorize")) {
    const spec = item.input?.spec;
    if (plan.isJuanOS || !spec || typeof spec !== "object" || spec.slug !== plan.applicationSlug ||
        !/^[a-f0-9]{64}$/.test(item.input.specHash || "") || deploymentPlanHash(spec) !== item.input.specHash) {
      throw Object.assign(new Error("La autorización del servidor no coincide con la aplicación revisada"), {
        code: "UNSAFE_PLAN_INPUT"
      });
    }
  }
  if (plan.isJuanOS && ["deploy", "update", "repair"].includes(plan.operation)) {
    if (plan.steps[0].action !== "recovery_snapshot" || !plan.steps.some((item) => item.action === "self_update")) {
      throw Object.assign(new Error("Una actualización de JuanOS exige recovery y activación externa"), {
        code: "JUANOS_SELF_PROTECTION"
      });
    }
  }
  return plan;
}

function containsCommandLikeInput(value) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => {
    if (/^(?:command|executable|args|shell)$/i.test(key)) return true;
    return item && typeof item === "object" ? containsCommandLikeInput(item) : false;
  });
}
