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
  servicios. Desde esta versión el self-update instala las unidades `juanos-api` y
  `juanos-worker` de la release; si la unidad antigua lo impide la primera vez, deja un aviso con
  el comando exacto.

## Avisos del plan

- `HOST_AUTHORIZATION_SKIPPED`: app systemd existente sin servicio configurado; se despliega con
  la política escrita a mano sin paso de autorización.
- 409 `APPLICATION_CONFIGURATION_REQUIRED` (solo apps nuevas): Nginx o HTTPS sin dominio, proxy
  sin puerto, systemd sin servicio, puerto API con web estática, o estrategia Docker/Compose.

## Activar esta versión en la VPS (una sola vez)

Producción se activó en noviembre desde la rama `codex/repair-imported-deployment-20261113`;
desde esta versión todo vive en `main`. Como el self-update exige que el checkout esté en la rama
del plan, la primera activación necesita la consola una última vez:

```text
# 1. Poner el checkout de JuanOS en main (ruta de projectRoot en /etc/juanos/self-update.json)
sudo -u webterminal git -C /srv/juanos/projects/juanos fetch origin main
sudo -u webterminal git -C /srv/juanos/projects/juanos switch main
sudo -u webterminal git -C /srv/juanos/projects/juanos merge --ff-only origin/main
```

2. En JuanOS → aplicación **JuanOS** → Configuración, deja la rama de despliegue en `main` y lanza
   **Actualizar**. El self-update instala helpers, migraciones (008) y las unidades systemd.
3. Si el log del self-update muestra `AVISO: no se pudo instalar juanos-worker.service`, la unidad
   antigua del worker todavía protegía `/etc`; instálala una vez:

```text
sudo install -o root -g root -m 0644 /opt/juanos/current/infra/systemd/juanos-worker.service /etc/systemd/system/juanos-worker.service
sudo systemctl daemon-reload && sudo systemctl restart juanos-worker.service
```

A partir de ahí las actualizaciones de JuanOS y las apps nuevas estáticas, PM2 o systemd se hacen
desde el navegador.

Antes de desplegar Age of Beasts desde JuanOS, retira el vhost Nginx y el proceso que se crearon a
mano para `beasts.juancarloscruz.tech`: el helper rechaza un dominio que ya sirve otro sitio.
