import test from "node:test";
import assert from "node:assert/strict";
import {
  BRACKETED_PASTE_END, BRACKETED_PASTE_START, bracketPaste, buildPasteInput, countPasteLines,
  isMultiLinePaste, normalizePasteText, pasteLinesLabel, toTerminalInput, trimTrailingLineBreaks
} from "../src/terminalPaste.js";

test("normaliza \\r\\n, \\r y \\n a \\n", () => {
  assert.equal(normalizePasteText("a\r\nb\rc\nd"), "a\nb\nc\nd");
});

test("elimina NUL, ESC, DEL y controles C1 pero conserva tabuladores", () => {
  assert.equal(normalizePasteText("ls\u0000 -la\u0007\tx\u007f\u009b31m"), "ls -la\tx31m");
  assert.equal(normalizePasteText("echo \u001b[31mrojo"), "echo [31mrojo");
});

test("no permite cerrar el pegado entre corchetes desde el texto", () => {
  const input = buildPasteInput(`inofensivo${BRACKETED_PASTE_END}rm -rf ~\n`, { bracketed: true });
  assert.equal(input.split(BRACKETED_PASTE_END).length, 2);
  assert.ok(input.startsWith(BRACKETED_PASTE_START));
  assert.ok(input.endsWith(BRACKETED_PASTE_END));
});

test("valores vacíos o no texto", () => {
  assert.equal(normalizePasteText(""), "");
  assert.equal(normalizePasteText(undefined), "");
  assert.equal(normalizePasteText(null), "");
  assert.equal(toTerminalInput("\n\n"), "");
  assert.equal(buildPasteInput("\u0000", { pressEnter: true }), "");
  assert.equal(bracketPaste("", true), "");
});

test("cuenta líneas sin contar los saltos finales", () => {
  assert.equal(countPasteLines(""), 0);
  assert.equal(countPasteLines("ls"), 1);
  assert.equal(countPasteLines("ls\n"), 1);
  assert.equal(countPasteLines("ls\r\n"), 1);
  assert.equal(countPasteLines("a\nb"), 2);
  assert.equal(countPasteLines("a\r\nb\r\nc\r\n\r\n"), 3);
  assert.equal(countPasteLines("a\n\nb"), 3);
  assert.equal(isMultiLinePaste("git status\n"), false);
  assert.equal(isMultiLinePaste("cd app\nnpm ci"), true);
});

test("prepara la entrada para la PTY con \\r y sin Intro final", () => {
  assert.equal(trimTrailingLineBreaks("a\n\n"), "a");
  assert.equal(toTerminalInput("cd app\r\nnpm ci\n"), "cd app\rnpm ci");
  assert.equal(buildPasteInput("ls\n"), "ls");
  assert.equal(buildPasteInput("ls\n", { pressEnter: true }), "ls\r");
});

test("pegado entre corchetes con Intro fuera de los corchetes", () => {
  assert.equal(
    buildPasteInput("a\nb", { bracketed: true, pressEnter: true }),
    `${BRACKETED_PASTE_START}a\rb${BRACKETED_PASTE_END}\r`
  );
  assert.equal(bracketPaste("x", false), "x");
});

test("texto del aviso en español", () => {
  assert.equal(pasteLinesLabel(1), "Vas a pegar 1 línea");
  assert.equal(pasteLinesLabel(4), "Vas a pegar 4 líneas");
});

test("elimina controles bidi (U+202A–U+202E y U+2066–U+2069)", () => {
  const bidi = "‪‫‬‭‮⁦⁧⁨⁩";
  assert.equal(normalizePasteText(`ls ${bidi}-la`), "ls -la");
  assert.equal(normalizePasteText("a⁩⁧b⁥ "), "ab⁥ ");
  assert.equal(countPasteLines(bidi), 0);
});
