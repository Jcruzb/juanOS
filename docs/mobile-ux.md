# Experiencia móvil

JuanOS prioriza iPhone: navegación inferior persistente, objetivos táctiles de al menos 44 px,
safe areas de iOS y pantallas de terminal/editor sin paneles laterales permanentes. Las acciones
secundarias se desplazan horizontalmente y los paneles se convierten en drawers.

La terminal incluye una barra encima del teclado con Tab, Esc, flechas, símbolos
y señales frecuentes. El pegado de varias líneas requiere confirmación y una desconexión breve
reanuda la misma sesión. La orientación
horizontal maximiza terminal y editor, mientras que la vertical mantiene la acción primaria al
alcance del pulgar.

El explorador se convierte en drawer y los controles Git se muestran en un panel desplegable
en pantallas estrechas. Crear, renombrar y eliminar usa acciones táctiles; el borrado siempre
requiere confirmación explícita.

## Pegar en la terminal desde el móvil

En Safari de iPhone el menú «Pegar» de pulsación larga no llega al textarea oculto de xterm, así que
la barra de teclas empieza con un botón **Pegar** (también aparece en la barra superior en tabletas
táctiles; en escritorio basta con Ctrl/Cmd+V o el menú contextual).

- Al pulsarlo se intenta `navigator.clipboard.readText()` (Safari puede mostrar su burbuja «Pegar»).
  Si el portapapeles no está disponible, se deniega o está vacío, se abre la hoja «Pegar en la
  terminal» con un recuadro donde mantener pulsado y elegir «Pegar», y los botones Enviar y Cancelar.
- Una sola línea se envía directamente. Varias líneas abren la hoja con la vista previa editable y el
  aviso «Vas a pegar N líneas»; nada se envía hasta pulsar Enviar.
- «Pulsar Intro al final» está desactivado por defecto: los saltos de línea finales se eliminan para
  no ejecutar el último comando sin querer.
- Todo pegado (botón, hoja y pegado nativo, interceptado en fase de captura sobre el contenedor) pasa
  por `apps/web/src/terminalPaste.js`: normaliza `\r\n`/`\n` a `\r`, elimina NUL, ESC y el resto de
  controles C0 (salvo tabulador), DEL y C1, y se entrega con `terminal.paste()`, que envuelve el texto
  en `ESC[200~ … ESC[201~` cuando la aplicación activó el pegado entre corchetes. También quita los
  controles bidi (U+202A–U+202E, U+2066–U+2069). Al quitar ESC, el
  texto pegado no puede cerrar ese modo ni inyectar secuencias.
- La hoja se fija abajo, respeta las safe areas y sigue a `visualViewport` para quedar encima del
  teclado en pantalla (altura máxima según el viewport visible, `dvh` como respaldo). Tests:
  `node --test apps/web/tests/terminalPaste.test.js`.
- Si la terminal está desconectada, el texto no se descarta: la hoja sigue abierta con «Enviar»
  desactivado y el aviso «La terminal no está conectada; espera a que se reconecte.». Con texto en el
  recuadro, tocar fuera no cierra la hoja; solo Cancelar o Escape.
