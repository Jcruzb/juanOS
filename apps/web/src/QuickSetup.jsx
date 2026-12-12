import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, Rocket, Search, ShieldCheck, Sparkles } from "lucide-react";
import { api } from "./api.js";
import {
  ADVANCED_FIELDS, APPLICATION_TYPE_LABELS, DOCKER_NOTE, DOCKER_WARNING, FIELD_LABELS, ROUTE_FIELDS, RUNTIME_OPTIONS,
  advancedSummary, applyQuickEdit, compactDetected, emptyForm, firstInvalidField, formFromInspection, generatedServiceName,
  isDockerRuntime, isGitHubRepositoryUrl, portNote, quickSetupErrors, quickSetupPayload, recommendationFor,
  restoreRecommended, runtimeOf, usesAppPort
} from "./quickSetup.js";

const STAGE_LABELS = { registering: "Registrando la aplicación…", planning: "Preparando el plan de despliegue…" };

/** Igual al recomendado: solo el porqué, discreto. Cambiado: chip + «Usar recomendado». */
function Recommendation({ rec, current, onUse, onPick, showAlternatives = true }) {
  if (!rec) return null;
  return <div className="qs-rec">
    {rec.changed
      ? <div className="qs-rec-line">
          <span className="qs-chip"><Sparkles size={12} aria-hidden="true" /> Recomendado: {rec.label}</span>
          <button type="button" className="qs-use" onClick={onUse}>Usar recomendado</button>
        </div>
      : rec.reason && <small className="qs-reason"><Sparkles size={12} aria-hidden="true" /> Recomendado · {rec.reason}</small>}
    {rec.changed && rec.reason && <small className="qs-reason">{rec.reason}</small>}
    {showAlternatives && rec.alternatives.length > 0 && <div className="qs-alternatives" role="group" aria-label="Otras opciones">
      {rec.alternatives.map((alternative) => <button type="button" key={String(alternative.value)} disabled={alternative.disabled} aria-pressed={current === alternative.value} onClick={() => onPick(alternative.value)}>
        <strong>{alternative.label}</strong>{alternative.reason && <small>{alternative.reason}</small>}
      </button>)}
    </div>}
  </div>;
}

function focusField(field) {
  const run = () => {
    const element = document.getElementById(`qs-${field}`);
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  requestAnimationFrame(() => requestAnimationFrame(run));
}

export default function QuickSetupModal({ onClose, onCreated, onImport = undefined }) {
  const queryClient = useQueryClient();
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [inspection, setInspection] = useState(null);
  const [recommended, setRecommended] = useState(null);
  const [form, setForm] = useState(null);
  const [touched, setTouched] = useState({});
  const [attempted, setAttempted] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [routesOpen, setRoutesOpen] = useState(false);
  const [stage, setStage] = useState("");

  const inspect = useMutation({
    mutationFn: (url) => api("/projects/inspect", { method: "POST", body: JSON.stringify({ repositoryUrl: url }) }),
    onSuccess: (data, url) => {
      const result = formFromInspection({ ...data, repositoryUrl: data?.repositoryUrl || url });
      setInspection(data); setRecommended(result.recommended); setForm(result.form);
      setTouched({}); setAttempted(false); setAdvancedOpen(false); setRoutesOpen(false);
    }
  });
  const register = useMutation({
    mutationFn: async (payload) => {
      setStage("registering");
      const created = await api("/projects", { method: "POST", body: JSON.stringify(payload) });
      const projectId = created.project.id;
      setStage("planning");
      let plan = null;
      let planError = "";
      try {
        plan = await api("/deployments/plans", { method: "POST", body: JSON.stringify({ applicationId: projectId, operation: "deploy" }) });
      } catch (error) {
        planError = error.message;
      }
      // La ficha y el selector de despliegues necesitan ver ya la app nueva.
      try { await queryClient.refetchQueries({ queryKey: ["projects"] }); } catch { /* la ficha carga la app por id */ }
      queryClient.invalidateQueries({ queryKey: ["overview"] });
      return { projectId, plan, planError };
    },
    onSuccess: (result) => onCreated(result),
    onSettled: () => setStage("")
  });

  const close = () => { if (!register.isPending) onClose(); };
  const startManual = () => {
    setInspection(null); setRecommended(null); setForm(emptyForm(isGitHubRepositoryUrl(repositoryUrl) ? repositoryUrl.trim() : ""));
    setTouched({}); setAttempted(false); setAdvancedOpen(false); setRoutesOpen(false); inspect.reset();
  };
  const backToUrl = () => { setForm(null); setInspection(null); setRecommended(null); register.reset(); inspect.reset(); };
  const head = (eyebrow, title) => <div className="modal-head qs-head"><div><span className="eyebrow">{eyebrow}</span><h2 id="quick-setup-title">{title}</h2></div><button type="button" aria-label="Cerrar" onClick={close}>×</button></div>;
  const shell = (children) => <div className="modal-backdrop qs-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
    <section className="project-modal quick-setup" role="dialog" aria-modal="true" aria-labelledby="quick-setup-title">{children}</section>
  </div>;

  if (!form) {
    const urlOk = isGitHubRepositoryUrl(repositoryUrl);
    return shell(<>
      {head("Alta rápida", "Nueva aplicación")}
      <form className="qs-form" onSubmit={(event) => { event.preventDefault(); if (urlOk && !inspect.isPending) inspect.mutate(repositoryUrl.trim()); }}>
        <div className="qs-body">
          <div className="qs-field">
            <label htmlFor="qs-url">{FIELD_LABELS.repositoryUrl}</label>
            <input id="qs-url" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={repositoryUrl} onChange={(event) => { setRepositoryUrl(event.target.value); inspect.reset(); }} placeholder="https://github.com/usuario/app" disabled={inspect.isPending} aria-describedby="qs-url-help" />
            <small className="qs-help" id="qs-url-help">{repositoryUrl.trim() && !urlOk ? "Usa la forma https://github.com/usuario/repositorio." : "JuanOS lee el repositorio sin ejecutar nada y te propone la configuración."}</small>
          </div>
          {inspect.isPending && <p className="qs-loading" role="status"><span className="qs-spinner" aria-hidden="true" /> Leyendo el repositorio…</p>}
          {inspect.error && <div className="form-error qs-error" role="alert"><p>{inspect.error.message}</p><p>Puedes corregir la URL y volver a intentarlo, o configurar la aplicación a mano.</p></div>}
          <button type="button" className="qs-link" onClick={startManual} disabled={inspect.isPending}>Configurar manualmente</button>
        </div>
        <div className="qs-footer">
          <button className="primary-button qs-primary" disabled={inspect.isPending || !urlOk}><Search size={17} /> {inspect.isPending ? "Analizando…" : inspect.error ? "Reintentar" : "Analizar"}</button>
        </div>
      </form>
    </>);
  }

  const errors = quickSetupErrors(form);
  const manual = !inspection;
  const docker = isDockerRuntime(form);
  const visibleError = (key, message = errors[key]) => ((attempted || touched[key]) && message ? message : "");
  const fieldError = (key, message = undefined) => { const text = visibleError(key, message); return text ? <span className="field-error" id={`qs-error-${key}`} role="alert">{text}</span> : null; };
  const invalid = (key, message = undefined) => visibleError(key, message) ? { "aria-invalid": true, "aria-describedby": `qs-error-${key}` } : {};
  const update = (key, value) => { setForm((current) => applyQuickEdit(current, key, value)); setTouched((current) => ({ ...current, [key]: true })); register.reset(); };
  const applyRecommended = (field) => { setForm((current) => restoreRecommended(current, recommended, field)); register.reset(); };
  const rec = (field) => recommendationFor(inspection, form, recommended, field);
  const recBlock = (field, options = {}) => <Recommendation rec={rec(field)} current={form[field]} onUse={() => applyRecommended(field)} onPick={(value) => update(field, value)} {...options} />;
  const textField = (field, { label = FIELD_LABELS[field], help = "", note = "", mono = false, multiline = false, clean = (value) => value, noRec = false, error = undefined, ...inputProps } = {}) => {
    const recommendation = noRec ? null : rec(field);
    const Tag = multiline ? "textarea" : "input";
    return <div className="qs-field" key={field}>
      <label htmlFor={`qs-${field}`}>{label}</label>
      <Tag id={`qs-${field}`} className={[mono ? "qs-mono" : "", multiline ? "qs-textarea" : ""].filter(Boolean).join(" ") || undefined} value={form[field]}
        onChange={(event) => update(field, clean(event.target.value))} autoCapitalize="none" autoCorrect="off" spellCheck={false}
        {...(multiline ? { rows: 2 } : {})} {...inputProps} {...invalid(field, error)} />
      {fieldError(field, error) || (!recommendation && help ? <small className="qs-help">{help}</small> : null)}
      {note && <small className="qs-help qs-note-line">{note}</small>}
      {recommendation && <Recommendation rec={recommendation} current={form[field]} onUse={() => applyRecommended(field)} onPick={(value) => update(field, value)} />}
    </div>;
  };
  const toggle = (field, { label, help, disabled = false }) => <label className="qs-toggle">
    <input id={`qs-${field}`} type="checkbox" checked={Boolean(form[field])} disabled={disabled} onChange={(event) => update(field, event.target.checked)} {...invalid(field)} />
    <span><strong>{label}</strong>{help && <small>{help}</small>}</span>
  </label>;
  const runtime = runtimeOf(form);
  const runtimeRec = rec("runtime");
  const generated = form.strategy === "systemd" && form.systemdGenerate;
  const proxy = form.nginxEnabled && form.nginxKind === "proxy";
  const hasErrors = Object.keys(errors).length > 0;
  const advancedErrors = ADVANCED_FIELDS.filter((key) => errors[key] && !((key === "slug" || key === "localPath") && !form.slug));
  // Sin slug, el error de identificador/carpeta se explica bajo Nombre (en manual los avanzados no se ven).
  const nameError = errors.name || (!form.slug ? "Escribe un nombre con letras o números: de él salen el identificador y la carpeta." : undefined);
  const submit = (event) => {
    event.preventDefault();
    if (register.isPending) return;
    setAttempted(true);
    if (hasErrors) {
      const target = firstInvalidField(form, errors);
      if (ADVANCED_FIELDS.includes(target)) setAdvancedOpen(true);
      if (ROUTE_FIELDS.includes(target)) setRoutesOpen(true);
      if (target) focusField(target);
      return;
    }
    register.mutate(quickSetupPayload(form));
  };
  const detected = Array.isArray(inspection?.detected) ? inspection.detected : [];
  const warnings = (Array.isArray(inspection?.warnings) ? inspection.warnings : []).filter((warning) => !(docker && /docker|compose/i.test(warning)));
  const summaryLine = [compactDetected(detected) || "Nada concluyente", `rama ${form.defaultBranch}`].join(" · ");

  return shell(<>
    {head(manual ? "Configuración manual" : "Revisa y registra", manual ? "Nueva aplicación" : form.name || "Nueva aplicación")}
    <form className="qs-form" onSubmit={submit} noValidate>
      <div className="qs-body">
        <button type="button" className="qs-back" onClick={backToUrl} disabled={register.isPending}><ArrowLeft size={16} /> {manual ? "Analizar un repositorio" : "Cambiar repositorio"}</button>
        {!manual && <section className="qs-summary" aria-label="Lo que JuanOS ha detectado">
          <p className="qs-summary-line"><strong>{summaryLine}</strong><span>{String(form.repositoryUrl).replace(/^https:\/\/(www\.)?/, "")}</span></p>
          {detected.length > 0 && <details className="qs-detected"><summary>Qué se ha detectado <ChevronDown size={14} aria-hidden="true" /></summary><ul>{detected.map((item, index) => <li key={`${index}-${item}`}><Check size={14} aria-hidden="true" /> {item}</li>)}</ul></details>}
          {docker && <div className="warning-box qs-warning qs-docker" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <div><p>{DOCKER_WARNING}</p>
              <div className="qs-docker-actions">{onImport
                ? <button type="button" className="secondary-button" onClick={onImport}>Importar</button>
                : <button type="button" className="secondary-button" onClick={startManual}>Configurar manualmente</button>}</div>
            </div>
          </div>}
          {warnings.map((warning, index) => <p className="warning-box qs-warning" key={`${index}-${warning}`}><AlertTriangle size={15} aria-hidden="true" /> {warning}</p>)}
        </section>}
        {manual && <p className="wizard-note qs-note"><ShieldCheck size={15} /> Completa los datos a mano. Registrar no ejecuta nada: después revisarás el plan antes de desplegar.</p>}
        <fieldset className="qs-fields" disabled={register.isPending}>
          {manual && textField("repositoryUrl", { label: "Repositorio", type: "url", inputMode: "url", placeholder: "https://github.com/usuario/app", clean: (value) => value.trim() })}
          {textField("name", { maxLength: 80, placeholder: "Mi aplicación", autoCapitalize: "sentences", autoCorrect: "on", spellCheck: true, error: nameError })}

          <div className="qs-field" role="group" aria-labelledby="qs-runtime-label">
            <span id="qs-runtime-label" className="qs-label">{FIELD_LABELS.runtime}</span>
            <div className="qs-options">
              {RUNTIME_OPTIONS.map((option, index) => {
                const isRecommended = runtimeRec?.value === option.key;
                const alternative = runtimeRec?.alternatives.find((item) => item.value === option.key);
                return <button type="button" id={index === 0 ? "qs-runtime" : undefined} key={option.key} className={runtime === option.key ? "selected" : ""} aria-pressed={runtime === option.key} onClick={() => update("runtime", option.key)}>
                  <strong>{option.label}{isRecommended && <em>Recomendado</em>}</strong>
                  <small>{isRecommended && runtimeRec.reason ? runtimeRec.reason : alternative?.reason || option.hint}</small>
                </button>;
              })}
            </div>
            <small className="qs-help">{DOCKER_NOTE}</small>
            {!docker && fieldError("runtime")}
          </div>

          {generated && textField("start", { mono: true, maxLength: 500, placeholder: "node server/index.js", help: `Se ejecuta desde el directorio de trabajo, sin shell. Servicio: ${generatedServiceName(form.slug) || "juanos-<slug>.service"}.` })}
          {!docker && textField("domain", { inputMode: "url", maxLength: 253, placeholder: "app.midominio.com", clean: (value) => value.trim().toLowerCase(), help: "Solo el nombre, sin https:// ni barras. El DNS debe apuntar a este servidor." })}

          {!docker && <div className="qs-field">
            {toggle("sslActivate", { label: "Activar HTTPS", disabled: !form.domain || !form.nginxEnabled, help: !form.domain ? "Necesita un dominio." : !form.nginxEnabled ? "Necesita publicar con Nginx." : `Certificado gratuito para ${form.domain}.` })}
            {fieldError("sslActivate")}
            {recBlock("sslActivate", { showAlternatives: false })}
          </div>}

          <details className="qs-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
            <summary>
              <span className="qs-advanced-title"><strong>Ajustes avanzados</strong><small>{advancedSummary(form)}</small></span>
              {advancedErrors.length > 0 && attempted && <b>{advancedErrors.length} por revisar</b>}
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            <div className="qs-advanced-fields">
              <h4 className="qs-group">Repositorio</h4>
              {textField("defaultBranch", { maxLength: 200, clean: (value) => value.trim() })}
              <details className="qs-routes" open={routesOpen} onToggle={(event) => setRoutesOpen(event.currentTarget.open)}>
                <summary><span>Rutas</span><small>{form.slug || "sin identificador"} · {form.localPath}</small><ChevronDown size={14} aria-hidden="true" /></summary>
                <div className="qs-routes-fields">
                  {textField("slug", { maxLength: 63, clean: (value) => value.trim().toLowerCase(), help: "Nombra la carpeta, el servicio y el subdominio." })}
                  <div className="qs-field"><label htmlFor="qs-applicationType">{FIELD_LABELS.applicationType}</label><select id="qs-applicationType" value={form.applicationType} onChange={(event) => update("applicationType", event.target.value)}>{Object.entries(APPLICATION_TYPE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>{recBlock("applicationType")}</div>
                  {textField("localPath", { mono: true, maxLength: 500, clean: (value) => value.trim(), help: "Donde JuanOS clona el repositorio." })}
                </div>
              </details>

              {form.applicationType !== "django" && <h4 className="qs-group">Compilación</h4>}
              {textField("workingDirectory", { mono: true, maxLength: 300, clean: (value) => value.trim(), help: "Relativo al repositorio. Usa . para la raíz." })}
              {form.applicationType === "fullstack" && textField("frontendPath", { mono: true, maxLength: 300, placeholder: "client", clean: (value) => value.trim(), help: "Solo si el frontend tiene su propio package.json." })}
              {form.applicationType !== "django" && textField("buildOutputDir", { mono: true, maxLength: 300, placeholder: "dist", clean: (value) => value.trim(), help: "Salida del build, por ejemplo dist." })}
              {form.applicationType !== "django" && <div className="qs-field"><label htmlFor="qs-packageManager">{FIELD_LABELS.packageManager}</label><select id="qs-packageManager" value={form.packageManager} onChange={(event) => update("packageManager", event.target.value)}><option value="">Detectar al desplegar</option><option value="npm">npm</option><option value="yarn">yarn</option><option value="pnpm">pnpm</option></select>{recBlock("packageManager")}</div>}
              {form.applicationType !== "django" && <div className="qs-field">{toggle("hasBuild", { label: FIELD_LABELS.hasBuild, help: "Ejecuta el script build del package.json antes de publicar o arrancar." })}{recBlock("hasBuild", { showAlternatives: false })}</div>}

              <h4 className="qs-group">Servicio</h4>
              {usesAppPort(form) && form.strategy && textField("port", { inputMode: "numeric", pattern: "[0-9]*", maxLength: 5, placeholder: "8100", clean: (value) => value.trim(), help: "Puerto local en el que escucha la app (solo accesible desde el servidor).", note: portNote(form) })}
              {form.strategy === "systemd" && <div className="qs-field">{toggle("systemdGenerate", { label: FIELD_LABELS.systemdGenerate, help: form.systemdGenerate ? `Se creará ${generatedServiceName(form.slug) || "el servicio"} con un usuario sin privilegios.` : "Desactivado: se usará un servicio que ya existe en el servidor." })}</div>}
              {form.strategy === "systemd" && !form.systemdGenerate && textField("serviceName", { mono: true, maxLength: 200, placeholder: "mi-app.service", clean: (value) => value.trim(), noRec: true })}
              {form.strategy === "pm2" && textField("processName", { mono: true, maxLength: 200, placeholder: form.slug || "mi-app", clean: (value) => value.trim(), help: `Si lo dejas vacío se usa ${form.slug || "el slug"}.`, noRec: !recommended?.processName })}
              {form.strategy === "pm2" && <small className="qs-help">Archivo de PM2: {form.ecosystemFile || "ecosystem.config.cjs"}</small>}
              <div className="qs-field">{toggle("nginxEnabled", { label: FIELD_LABELS.nginxEnabled, help: form.nginxEnabled ? (proxy ? `Nginx enviará las visitas al puerto ${form.port || "de la app"}.` : "Nginx servirá los archivos del build.") : "La app no tendrá dirección pública." })}{recBlock("nginxEnabled", { showAlternatives: false })}</div>
              {textField("healthUrl", { mono: true, multiline: true, inputMode: "url", placeholder: "https://app.midominio.com/", clean: (value) => value.replace(/\s+/g, ""), help: "Opcional. Se comprueba al final del despliegue." })}
              {form.applicationType === "django" && <div className="qs-field"><label htmlFor="qs-backupStrategy">{FIELD_LABELS.backupStrategy}</label><select id="qs-backupStrategy" value={form.backupStrategy || "none"} onChange={(event) => update("backupStrategy", event.target.value)}><option value="none">Sin respaldo configurado</option><option value="pg_dump_local">PostgreSQL local (pg_dump)</option></select><small className="qs-help">Las migraciones Django exigen un respaldo previo; sin él el plan no se podrá preparar.</small></div>}
            </div>
          </details>
        </fieldset>
        {register.error && <div className="form-error" role="alert">{register.error.message}</div>}
      </div>
      <div className="qs-footer">
        {stage && <p className="qs-loading" role="status"><span className="qs-spinner" aria-hidden="true" /> {STAGE_LABELS[stage]}</p>}
        {!stage && attempted && hasErrors && !docker && <p className="field-error qs-footer-error" role="status">Corrige los campos marcados para continuar.</p>}
        <button className="primary-button qs-primary" disabled={register.isPending || docker}><Rocket size={17} /> {register.isPending ? STAGE_LABELS[stage] || "Registrando…" : "Registrar y preparar despliegue"}</button>
        <small className="qs-help qs-footnote">{docker ? "Elige otra forma de ejecución para continuar." : "No despliega nada todavía: revisarás el plan antes de confirmarlo."}</small>
      </div>
    </form>
  </>);
}
