// Utilidades puras para pegar texto en la terminal web (xterm.js + node-pty).
// Sin dependencias del navegador para poder probarlas con node:test.

const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";

// Controles C0 salvo \t (0x09) y \n (0x0a), DEL (0x7f) y controles C1 (0x80-0x9f).
// Se elimina ESC (0x1b) para que el texto pegado no pueda inyectar secuencias de escape
// ni cerrar el modo de pegado entre corchetes (ESC[201~). 0x9b es CSI en 8 bits.
// eslint-disable-next-line no-control-regex
// También se quitan los controles bidi (U+202A–U+202E, U+2066–U+2069), que pueden hacer que el
// comando mostrado en la vista previa no sea el que se ejecuta («Trojan Source»).
const UNSAFE_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Normaliza el texto pegado para mostrarlo y editarlo: saltos de línea en \n
 * (\r\n y \r sueltos incluidos) y sin caracteres de control peligrosos.
 */
export function normalizePasteText(raw) {
  if (typeof raw !== "string" || raw === "") return "";
  return raw.replace(/\r\n?/g, "\n").replace(UNSAFE_CONTROLS, "");
}

/** Quita los saltos de línea finales (para no ejecutar la última línea sin querer). */
export function trimTrailingLineBreaks(text) {
  return text.replace(/\n+$/, "");
}

/** Número de líneas que se van a pegar (0 si no hay nada que pegar). */
export function countPasteLines(raw) {
  const text = trimTrailingLineBreaks(normalizePasteText(raw));
  return text === "" ? 0 : text.split("\n").length;
}

/** true si el pegado tiene más de una línea y debe confirmarse antes de enviarse. */
export function isMultiLinePaste(raw) {
  return countPasteLines(raw) > 1;
}

/**
 * Texto listo para la PTY: normalizado, sin saltos finales y con \r como salto de línea
 * (lo que envía la tecla Intro en un terminal).
 */
export function toTerminalInput(raw) {
  return trimTrailingLineBreaks(normalizePasteText(raw)).replace(/\n/g, "\r");
}

/** Envuelve en ESC[200~ … ESC[201~ cuando la aplicación activó el pegado entre corchetes. */
export function bracketPaste(text, bracketed) {
  if (!text) return "";
  return bracketed ? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}` : text;
}

/**
 * Entrada completa para enviar a mano (solo si xterm no ofrece `terminal.paste`):
 * texto saneado, entre corchetes si procede y, opcionalmente, Intro fuera de los corchetes.
 */
export function buildPasteInput(raw, { bracketed = false, pressEnter = false } = {}) {
  const text = toTerminalInput(raw);
  if (!text) return "";
  return bracketPaste(text, bracketed) + (pressEnter ? "\r" : "");
}

export function pasteLinesLabel(lines) {
  return lines === 1 ? "Vas a pegar 1 línea" : `Vas a pegar ${lines} líneas`;
}

export { BRACKETED_PASTE_START, BRACKETED_PASTE_END };
