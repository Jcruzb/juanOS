# AGENTS.md — JuanOS

Guía para agentes que trabajan en este repositorio.

## Qué es

JuanOS es el panel privado y mobile-first de Juan Carlos para administrar y desplegar
aplicaciones en su VPS (`juanos.juancarloscruz.tech`). Producción ejecuta la rama `main`; no se usan otras ramas.

- `apps/api`: Express + PostgreSQL. API (contenedor) y worker de despliegues (systemd en el host,
  usuario `webterminal`).
- `apps/web`: React + Vite. Interfaz en español.
- `packages/shared`: esquemas Zod compartidos (configuración, planes).
- `scripts/juanos-host-action`: helper root que ejecuta solo acciones enumeradas según
  `/etc/juanos/host-policy.json`. `scripts/juanos-self-update`: autoactualización de JuanOS.
- `infra/`: unidades systemd, Nginx, sudoers y ejemplos de política.
- `docs/`: arquitectura, seguridad, despliegue, [alta automática y alta rápida](docs/alta-automatica.md)
  y el registro de la reparación de noviembre de 2026.
- Alta rápida: `apps/api/src/repository-inspection.js` (análisis del repositorio sin ejecutar nada) y
  `apps/web/src/QuickSetup.jsx` / `quickSetup.js` (pantalla única con recomendaciones).
- Configuración (`ProjectConfiguration.jsx` / `projectConfiguration.js`, PATCH en `apps/api/src/projects.js`)
  permite editar el «Repositorio Git»; el seed de JuanOS (`apps/api/scripts/seed.js` +
  `src/seed-repository.js`) ignora el ejemplo `github.com/owner/` y usa el `origin` del checkout.
- Terminal web: botón «Pegar» y hoja de pegado para móvil (`TerminalView` en `App.jsx`, saneado en
  `apps/web/src/terminalPaste.js`; ver `docs/mobile-ux.md`).

## Forma de trabajar

- El agente principal planifica y dirige; los subagentes programan en paralelo por paquetes con
  archivos disjuntos y otros subagentes evalúan (funcional, seguridad y UX/UI). Las reglas de
  evaluación están en [`skills/juanos-evaluacion/SKILL.md`](skills/juanos-evaluacion/SKILL.md).
- Antes de cambios importantes, explicar qué se va a hacer y qué archivos cambian.
- Mantener este archivo, la skill y `docs/` al día con cada cambio.

## Reglas que no se rompen

- Nada de ejecución arbitraria como root: toda acción privilegiada pasa por el helper con
  argumentos validados y `shell: false`. Suponer que quien controle `webterminal` puede llamar al
  helper con cualquier argumento.
- Las entradas de política escritas a mano (ControlAnts, JuanOS) no pierden campos; JuanOS solo
  reescribe lo que creó (`juanosCreated`, `juanosManaged`).
- Los planes son inmutables: commit, rama y configuración fijados por hash; las migraciones
  Django exigen backup previo; JuanOS se actualiza solo con recovery + self-update.
- No restaurar bases de datos automáticamente ni borrar datos de producción.
- Las credenciales las escribe el usuario; nunca se guardan contraseñas sudo.
- ControlAnts tiene dos apps (backend Django por systemd en bind mount, frontend estático con
  releases propias) que comparten `juancarloscruz.tech`: cualquier cambio en planes o política
  debe mantener sus despliegues.

## Comprobaciones

`npm run lint`, `npm run typecheck`, `npm test`, `node --test apps/web/tests` y `npm run build`.
Los tests del helper (`apps/api/test/host-*.test.js`, `self-update-units.test.js`) solo usan
módulos de Node y se pueden ejecutar sin dependencias instaladas.
