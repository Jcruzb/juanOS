# Alta automática de aplicaciones

Desde diciembre de 2026 JuanOS puede dar de alta y desplegar una aplicación nueva sin abrir la
consola de la VPS. Antes, cada aplicación necesitaba una entrada escrita a mano en
`/etc/juanos/host-policy.json` (root-owned) y el plan de una app nueva fallaba siempre porque
comprobaba la carpeta antes de clonar el repositorio.

**Alcance:** el alta automática admite aplicaciones nuevas de tipo web estática (`static_nginx`),
PM2 y systemd. Las aplicaciones Docker o Docker Compose **nuevas** siguen necesitando una entrada
revisada en la política, porque construir o levantar contenedores como root a partir de un
proyecto que `webterminal` puede modificar permite leer archivos root (enlaces simbólicos en el
contexto de build, `.env` del proyecto). Las apps que ya tienen entrada escrita a mano (ControlAnts,
apps Docker/Compose existentes) siguen desplegando igual: para ellas el paso de autorización no
cambia nada.

## Cómo funciona

1. En **Aplicación → Configuración** se indica cómo se publica: dominio, Nginx (web estática o
   app con puerto), puertos, HTTPS y, para systemd, si JuanOS debe crear el servicio y con qué
   comando arranca.
2. Al generar un plan de despliegue, actualización o reparación, la API construye una
   *spec de autorización* (`apps/api/src/deployment-authorization.js`) y la compara con la última
   autorización guardada en `host_deployment_authorizations` (migración 008).
3. Si no hay autorización vigente con el mismo hash, el plan incluye el paso
   **«Autorizar la aplicación en el servidor»** (`host_authorize`). La web lo muestra en lenguaje
   claro: dominio(s), carpeta del proyecto, carpeta de publicación, puertos y servicio.
4. Al confirmar el plan, el worker llama al helper root
   `juanos-host-action authorize-deployment`, que valida la spec y escribe la entrada de la
   política. Después siguen los pasos habituales (preflight, build, publicación, Nginx, Certbot,
   health).

Orden en una app nueva: `git-clone → host-authorize → preflight → …`.
En una app existente: `host-authorize → preflight → git-status → …`.
JuanOS nunca recibe este paso; se actualiza con su propio self-update.

## Campos de configuración (`strategyConfig`)

| Campo | Uso |
| --- | --- |
| `nginx.enabled` | Publicar con Nginx |
| `nginx.kind` | `static` (sirve `/var/www/<slug>/current`) o `proxy` (envía al puerto) |
| `nginx.domain` | Dominio público (si falta: `ssl.domain` o el dominio principal) |
| `nginx.webPort`, `nginx.apiPort` | Puertos locales en modo proxy (`apiPort` no se admite con `static`) |
| `ssl.activate`, `ssl.includeWww` | Certificado Let's Encrypt |
| `port` | Puerto local de la app |
| `systemdUnit.generate`, `start`, `environmentFile` | Servicio `juanos-<slug>.service` creado por JuanOS |

El dominio solo se envía al servidor cuando la app publica con Nginx o HTTPS; así dos apps que
comparten dominio (ControlAnts frontend y backend) no chocan.

## Reglas de seguridad del helper

El helper se ejecuta como root por sudo sin contraseña desde `webterminal`, así que se asume que
quien controle `webterminal` puede llamarlo con cualquier argumento. Por eso:

- Las entradas creadas por JuanOS se marcan con `juanosCreated: true`; los campos que JuanOS
  escribe quedan en `juanosManaged`. Solo esas entradas (o un slug nuevo) se escriben.
- Una entrada existente que JuanOS no creó (escrita a mano o creada con «Autorizar
  observabilidad») no se toca nunca: `authorize-deployment` solo comprueba que la carpeta (por
  identidad) y la estrategia coinciden y no escribe ni añade acciones. Si la entrada solo tiene
  permisos de observación, el paso falla con un mensaje que pide revisarla en la política.
- Nombres propios por app: vhost `juanos-<slug>`, unidad `juanos-<slug>.service`, carpeta
  `/var/www/<slug>`. Se rechazan nombres, carpetas, dominios (también los `server_name` de
  `sites-enabled`) y puertos en los que ya escucha otra app. Los destinos de proxy de otra app no
  cuentan como ocupados, para que un frontend y su API puedan convivir.
- Puertos reservados para apps nuevas: 4000, 5173, 5432, 5433, 6379, 27017, 22, 80 y 443.
- Logs y estado de Compose autorizados desde **Logs** se leen con `docker ps`/`docker logs` por
  etiqueta, sin que root interprete el `compose.yml` del proyecto.
- Servicios systemd generados: `User=webterminal`, endurecimiento y marca `# Managed by JuanOS`;
  una unidad existente sin marca no se sobrescribe. El archivo de variables se copia a
  `/etc/juanos/env/<slug>.env` (root, 0600) al autorizar y en cada reinicio.
- `authorize-observability` ya no puede repuntar ni reescribir entradas existentes ni la de JuanOS;
  las secciones que crea (`observabilityOnly`) nunca permiten reiniciar, construir ni levantar.

Las comprobaciones del preflight comparan carpetas por identidad (dispositivo + inodo), compatible
con bind mounts como el backend de ControlAnts.

## Requisitos del host

- La unidad del worker debe incluir `/etc/systemd/system` en `ReadWritePaths` para poder crear
  servicios. El self-update instala las unidades `juanos-api` y `juanos-worker` de la release; si
  la unidad antigua del worker deja `/etc` en solo lectura, las instala fuera del sandbox con una
  unidad transitoria (`systemd-run`) desde una copia root-owned en `/opt/juanos/.units-staging-*`.
  Solo si eso también falla deja un aviso con el comando manual.
- Los servicios generados reciben `Environment=PORT=<puerto>`; la app debe leer
  `process.env.PORT`. Por eso el alta rápida puede recomendar el puerto por defecto del código (p. ej.
  3001) si está libre, o el primero libre entre 8100 y 8999.

## Avisos del plan

- `HOST_AUTHORIZATION_SKIPPED`: app systemd existente sin servicio configurado; se despliega con
  la política escrita a mano sin paso de autorización.
- 409 `APPLICATION_CONFIGURATION_REQUIRED` (solo apps nuevas): Nginx o HTTPS sin dominio, proxy
  sin puerto, systemd sin servicio, puerto API con web estática, o estrategia Docker/Compose.

## Activar esta versión en la VPS

Todo vive en `main`. Desde la propia JuanOS:

1. Aplicación **JuanOS** → Archivos (panel Git): **Fetch**, escribe `main`, **Cambiar** y **Pull**.
   Si el plan avisa de que «el remoto origin no coincide», iguala el remoto desde la Terminal de
   JuanOS con `git remote set-url origin <URL de la ficha>` (las versiones nuevas ya no distinguen
   mayúsculas ni `https`/`git@` en GitHub).
2. Configuración → rama de despliegue `main` → **Actualizar** y confirma el plan.
3. Haz una segunda **Actualizar** cuando haya otro commit: la primera la ejecuta el self-update
   antiguo; desde la segunda, el self-update nuevo instala también las unidades systemd sin consola.

Antes de desplegar Age of Beasts desde JuanOS, retira el vhost Nginx y el proceso que se crearon a
mano para `beasts.juancarloscruz.tech`: el helper rechaza un dominio que ya sirve otro sitio.

## Alta rápida (pantalla única)

En **Proyectos → Nueva** se pega la URL de GitHub y se pulsa **Analizar**. JuanOS lee el repositorio
sin ejecutar nada y muestra una sola pantalla con lo detectado: nombre, cómo se ejecuta (web
estática, servicio systemd, PM2 o Django), comando de arranque, dominio y HTTPS. Cada campo indica
«Recomendado · <motivo>»; si se cambia un valor aparece «Usar recomendado». Lo demás queda en
**Ajustes avanzados**. **Registrar y preparar despliegue** crea la app, genera el plan de despliegue
y abre su revisión; solo queda pulsar «Confirmar y ejecutar». Si el análisis falla, «Configurar
manualmente» abre la misma pantalla vacía. Docker/Compose remite a **Importar**.

Código web: `apps/web/src/QuickSetup.jsx` y `apps/web/src/quickSetup.js` (la carga útil replica
`buildCreationPayload` de la API; un test compara ambas con los mismos repositorios de ejemplo).

## Alta rápida (análisis del repositorio)

`POST /api/projects/inspect` (sesión + CSRF, cuerpo `{ "repositoryUrl": "…" }`) lee el repositorio y
devuelve `{ repositoryUrl, defaultBranch, detected, warnings, recommendations, payload }`. Cada
recomendación es `{ value, reason, alternatives? }` con el porqué en español; `payload` es el cuerpo de
`POST /api/projects` aceptando todas las recomendaciones. Código en `apps/api/src/repository-inspection.js`
(`analyzeRepository` es pura y no ejecuta nada; tests en `apps/api/test/repository-inspection.test.js`).

Seguridad del análisis:

- Solo `https://github.com/<owner>/<repo>(.git)` o `git@github.com:<owner>/<repo>(.git)`; se rechazan
  `file://`, rutas, otros hosts y credenciales en la URL (400 `INVALID_REPOSITORY_URL`).
- **Repositorios privados:** el análisis usa la cuenta del servidor de la API (su `HOME`, credenciales y
  claves SSH). Cualquier usuario con sesión en JuanOS puede analizar, y por tanto leer los archivos de
  detección de, un repositorio privado al que esa cuenta tenga acceso.
- `git ls-remote --symref` (ejecutado con `cwd` en el temporal del sistema) para la rama por defecto y
  clon `--depth 1 --single-branch --no-tags --no-checkout --filter=blob:limit=512k` con
  `protocol.allow=never` (solo `https` y `ssh` permitidos), `protocol.file/ext` prohibidos,
  `core.hooksPath=/dev/null`, `core.symlinks=false`, sin shell ni prompts (`GIT_TERMINAL_PROMPT=0`, SSH en
  `BatchMode`), en un `mkdtemp` 0700 que se borra siempre. Como máximo dos análisis a la vez (429).
- Límites: 60 s para el clon y un plazo total que se comprueba antes de lanzar cada proceso; git corre en
  su propio grupo de procesos y, al agotar tiempo, salida o disco, se mata el grupo entero y se espera a
  que cierre antes de borrar el temporal. Si el temporal supera 300 MB se aborta (413
  `REPOSITORY_TOO_LARGE`). Antes de cada análisis se borran los `juanos-inspect-*` de más de 10 minutos.
- No se hace checkout: tras borrar la sección `remote.origin` (y con `GIT_NO_LAZY_FETCH=1`), nada puede
  descargar blobs grandes. Se listan los árboles hasta profundidad 2 con `ls-tree` y se leen en una sola
  pasada `cat-file --batch-check` + `cat-file --batch` solo los blobs normales con nombres de detección
  (package.json, lockfiles, vite/next/ecosystem config, Dockerfile, compose, manage.py, requirements,
  pyproject, wsgi/asgi y archivos de arranque típicos del servidor), ≤ 512 KiB cada uno y 4 MiB en total.
  Enlaces simbólicos y submódulos se ignoran; el mapa de archivos no tiene prototipo. Las expresiones
  regulares solo miran los primeros 64 KiB de cada archivo y no tienen cuantificadores solapados.
  Nunca se ejecuta npm ni código del repositorio.
- Errores en español sin stderr: 422 `REPOSITORY_NOT_ACCESSIBLE` (no existe o es privado), 504
  `REPOSITORY_TIMEOUT`, 413 `REPOSITORY_TOO_LARGE`, 502 `REPOSITORY_UNREACHABLE` /
  `REPOSITORY_INSPECTION_FAILED`. Cada análisis queda auditado: `repository.inspected` o
  `repository.inspection_failed` con el código de error.

Recomendaciones (claves) y su destino en `POST /api/projects`:

| Clave | Destino |
| --- | --- |
| `name`, `slug`, `localPath`, `defaultBranch`, `applicationType`, `strategy` | mismo campo |
| `serviceName` | `serviceName` (systemd: `juanos-<slug>.service`; PM2: `processName`) |
| `workingDirectory`, `frontendPath`, `backendPath`, `buildOutputDir`, `packageManager`, `frontendPackageManager`, `backendBuild`, `port`, `processName`, `pythonVenv`, `requirements`, `backupStrategy` | `strategyConfig.<clave>` |
| `hasBuild` | `strategyConfig.hasBuild` (true si el package.json correspondiente tiene script `build`) |
| `ecosystemFile` | `strategyConfig.ecosystemFile` (ruta relativa de `ecosystem.config.*`; solo existe valor cuando hay ese archivo y se ofrece PM2 como alternativa) |
| `systemdGenerate`, `start` | `strategyConfig.systemdUnit { generate, start }` (solo systemd) |
| `nginxEnabled`, `nginxKind`, `domain`, `port` | `strategyConfig.nginx { enabled, kind, domain, webPort }` (`webPort` solo en proxy) |
| `sslActivate` | `strategyConfig.ssl { activate, includeWww: false }` |
| `domain` | `domain` |
| `healthUrl` | `healthCheck { url, expectedStatus: 200, timeoutMs: 5000, retries: 3 }` |

`deploymentType` es `docker-compose` para Docker/Compose y `systemd` en el resto. Un valor `null` no se
envía. Reglas: el dominio es `<slug>.<dominio base>` (host de `APP_ORIGIN` sin su primera etiqueta); el
slug sale del nombre del repositorio (`AgeOfBeasts` → `age-of-beasts`) y se le añade `-2…` si ya existe
(también apps archivadas y carpetas ya presentes en `PROJECTS_ROOT`); el puerto es el que usa el código
por defecto si está libre, o el primero libre entre 8100 y 8999 que no use otra app ni esté reservado.
Una app con servidor Node y frontend en el mismo package.json es `fullstack` sin `frontendPath` (un solo
build, Nginx en proxy); con el frontend en `client/`, `web/` o `frontend/` se publica además por releases.
Django recomienda `backupStrategy: none` con aviso: el plan exige configurar un backup antes de migrar.
