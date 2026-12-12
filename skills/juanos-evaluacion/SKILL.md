---
name: juanos-evaluacion
description: Reglas de evaluación de JuanOS para evaluadores funcionales, de seguridad y de UX/UI. Leer antes de aceptar cualquier cambio en este repositorio.
---

# Evaluación de cambios en JuanOS

## Cómo ejecutar las pruebas

- Completo (con dependencias): `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`,
  `node --test apps/web/tests`, `npm run build`.
- Sin dependencias: los tests del helper solo usan módulos de Node:
  `node --test apps/api/test/host-deployment-authorization.test.js apps/api/test/host-targets.test.js apps/api/test/compose-publication.test.js apps/api/test/nginx-exact-routes.test.js apps/api/test/self-update-units.test.js apps/api/test/repository-inspection.test.js apps/api/test/repository-identity.test.js`.
  La web (`node --test apps/web/tests`) y `quickSetup.test.js` necesitan `zod` v4; ese test compara
  la carga útil de la web con `buildCreationPayload` de la API para los mismos repositorios.
  Los que importan `@juanos/shared` necesitan `zod` v4; los que llegan a `auth.js` necesitan
  `argon2`, `pg` y `express`.
- Los tests con PostgreSQL requieren `JUANOS_TEST_DATABASE_URL` con un nombre que empiece por
  `juanos_config_test_`; nunca la base de producción.
- Para mirar la interfaz sin Vite: empaquetar el componente con esbuild y renderizarlo con
  Playwright a 390 px y 1280 px en tema oscuro.

## Seguridad (obligatorio en cambios de helper, worker, planes o política)

Modelo de amenaza: quien controle `webterminal` puede ejecutar
`sudo /usr/local/libexec/juanos-host-action <cualquier cosa>`. Comprobar que no puede:

- conseguir root (Compose/Docker privilegiado, binds del host, unidades que corran como root,
  escritura root fuera de rutas previstas, symlinks/TOCTOU);
- leer secretos root (archivos de variables, stderr de comandos root, journal);
- secuestrar otra app (dominio, vhost, contenedor, imagen, puerto, carpeta `/var/www`,
  `projectPath`) ni la entrada de JuanOS.

Distinguir riesgos nuevos de los previos y probar los exploits como root solo en el sandbox con
`JUANOS_HOST_POLICY` temporal, limpiando después.

## Invariantes funcionales

- ControlAnts backend (systemd, bind mount de `/var/www/controlants/backend/back_controlAnts2.0`)
  y frontend (estático, `/var/www/controlants/frontend-releases`) comparten dominio y deben seguir
  desplegando: simular sus entradas de política a mano junto con la de JuanOS.
- Una app nueva debe poder configurarse y desplegarse de principio a fin sin consola
  (caso de prueba: Age of Beasts en `beasts.juancarloscruz.tech`).
- El plan de JuanOS (recovery + self-update) no cambia.
- Apps existentes sin fila de autorización no reciben errores nuevos.
- Un «no comprobable» no es un «cumple».

## Alta rápida

- El análisis del repositorio nunca ejecuta nada del repositorio; probar ReDoS con entradas de
  512 KiB, descarga diferida de blobs, límites de tiempo y disco y limpieza de temporales.
- Lo recomendado, enviado tal cual, debe producir un plan de despliegue válido aceptado por el
  helper junto a las entradas de JuanOS y ControlAnts.

## UX/UI

Interfaz en español, mobile-first (Safari en iPhone), estética sobria tipo Apple coherente con
`apps/web/src/styles.css`. Comprobar: se entiende sin instrucciones, lo importante primero,
objetivos táctiles de 44 px, sin scroll horizontal a 390 px, estados vacío/cargando/error, y que
los pasos del plan se explican en lenguaje claro (nunca JSON crudo).
