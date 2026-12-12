import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(here, "../../../scripts/juanos-self-update");
const scratchRoot = process.env.JUANOS_TEST_TMP || os.tmpdir();

let moduleCopy;

// El script no tiene extensión; se importa una copia .mjs para que Node lo
// trate siempre como ESM. El guard del CLI evita que se ejecute la update.
async function loadModule() {
  fs.mkdirSync(scratchRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(scratchRoot, "self-update-mod-"));
  process.on("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
  const copy = path.join(directory, "juanos-self-update.mjs");
  fs.copyFileSync(scriptPath, copy);
  moduleCopy = copy;
  return import(pathToFileURL(copy).href);
}

const { installReleaseUnits, readHeadCommit } = await loadModule();
const owner = { uid: process.getuid(), gid: process.getgid() };

const DEPLOYMENT = "abcdef12-3456-4789-8abc-def012345678";

function fixture(t, { api = "api v1\n", worker = "worker v1\n", needReload = {}, failSystemdRun = false } = {}) {
  const root = fs.mkdtempSync(path.join(scratchRoot, "self-update-units-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = path.join(root, "release");
  const target = path.join(root, "systemd");
  fs.mkdirSync(path.join(release, "infra", "systemd"), { recursive: true });
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(release, "infra", "systemd", "juanos-api.service"), api);
  fs.writeFileSync(path.join(release, "infra", "systemd", "juanos-worker.service"), worker);
  const calls = [];
  const logs = [];
  const options = {
    targetDirectory: target,
    run: async (executable, args) => {
      calls.push([executable, ...args]);
      if (failSystemdRun && executable === "systemd-run") throw new Error("systemd-run terminó con código 1");
    },
    deploymentId: DEPLOYMENT,
    stagingDirectory: path.join(root, "staging"),
    capture: async (executable, args) => {
      calls.push([executable, ...args]);
      return needReload[args.at(-1)] ? "yes\n" : "no\n";
    },
    log: (line) => logs.push(line),
    owner
  };
  const units = [["juanos-api.service", "juanos-api.service"], ["juanos-worker.service", "juanos-worker.service"]];
  const reloads = () => calls.filter((call) => call[1] === "daemon-reload").length;
  return { root, release, target, calls, logs, options, units, reloads };
}

// Simula un fallo `code` al crear temporales (O_CREAT) cuyo nombre contiene `match`.
function failCreate(t, code, match = "") {
  const original = fs.openSync;
  t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    if (typeof flags === "number" && (flags & fs.constants.O_CREAT) && String(file).includes(match)) {
      throw Object.assign(new Error(`${code}: simulated`), { code });
    }
    return original(file, flags, ...rest);
  });
}

test("unidades idénticas se omiten y no hay daemon-reload", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.target, "juanos-api.service"), "api v1\n");
  fs.writeFileSync(path.join(f.target, "juanos-worker.service"), "worker v1\n");
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: [], reloaded: false });
  assert.equal(f.reloads(), 0);
  assert.equal(fs.existsSync(path.join(f.target, "juanos-worker.service.juanos-previous")), false);
});

test("unidades idénticas con NeedDaemonReload=yes hacen daemon-reload", async (t) => {
  const f = fixture(t, { needReload: { "juanos-worker.service": true } });
  fs.writeFileSync(path.join(f.target, "juanos-api.service"), "api v1\n");
  fs.writeFileSync(path.join(f.target, "juanos-worker.service"), "worker v1\n");
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: [], reloaded: true });
  assert.deepEqual(f.calls.at(-1), ["systemctl", "daemon-reload"]);
  assert.equal(f.reloads(), 1);
});

test("unidad cambiada se instala con copia previa y un único daemon-reload", async (t) => {
  const f = fixture(t, { worker: "worker v2\nReadWritePaths=/etc/systemd/system\n" });
  fs.writeFileSync(path.join(f.target, "juanos-api.service"), "api v1\n");
  fs.writeFileSync(path.join(f.target, "juanos-worker.service"), "worker v1\n");
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: ["juanos-worker.service"], reloaded: true });
  assert.equal(f.reloads(), 1);
  const target = path.join(f.target, "juanos-worker.service");
  assert.equal(fs.readFileSync(target, "utf8"), "worker v2\nReadWritePaths=/etc/systemd/system\n");
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
  const backup = `${target}.juanos-previous`;
  assert.equal(fs.readFileSync(backup, "utf8"), "worker v1\n");
  assert.equal(fs.statSync(backup).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(f.target).filter((name) => name.includes("juanos-next")), []);
});

test("unidad nueva sin instalar previa se instala sin copia", async (t) => {
  const f = fixture(t);
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: ["juanos-api.service", "juanos-worker.service"], reloaded: true });
  assert.deepEqual(f.calls, [["systemctl", "daemon-reload"]]);
  assert.equal(fs.existsSync(path.join(f.target, "juanos-api.service.juanos-previous")), false);
});

test("destino enlace simbólico se rechaza", async (t) => {
  const f = fixture(t, { api: "api v2\n" });
  const elsewhere = path.join(f.root, "elsewhere.service");
  fs.writeFileSync(elsewhere, "api v1\n");
  fs.symlinkSync(elsewhere, path.join(f.target, "juanos-api.service"));
  await assert.rejects(installReleaseUnits(f.release, f.units, f.options), /enlace simbólico/);
  assert.equal(fs.readFileSync(elsewhere, "utf8"), "api v1\n");
  assert.equal(f.reloads(), 0);
});

test("nombre de unidad inválido u origen simbólico se omiten", async (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.release, "infra", "systemd", "juanos-worker.service"));
  fs.symlinkSync("/etc/hostname", path.join(f.release, "infra", "systemd", "juanos-worker.service"));
  const result = await installReleaseUnits(f.release, [
    ["../evil.service", "juanos-api.service"],
    ["juanos-worker.service", "juanos-worker.service"]
  ], f.options);
  assert.deepEqual(result, { updated: [], reloaded: false });
  assert.deepEqual(f.calls, []);
  assert.equal(f.logs.length, 2);
  assert.deepEqual(fs.readdirSync(f.target), []);
});

function transientCalls(f, worker) {
  const prefix = ["systemd-run", "--wait", "--collect", "--quiet", "--unit", "juanos-units-abcdef12", "--property=Type=oneshot"];
  const source = path.join(f.root, "staging", worker);
  const target = path.join(f.target, worker);
  return {
    backup: [...prefix, "/usr/bin/cp", "--no-dereference", "--preserve=mode", target, `${target}.juanos-previous`],
    install: [...prefix, "/usr/bin/install", "-o", "root", "-g", "root", "-m", "0644", source, target]
  };
}

test("EROFS instala fuera del sandbox con systemd-run y hace daemon-reload", async (t) => {
  const f = fixture(t, { worker: "worker v2\n" });
  fs.writeFileSync(path.join(f.target, "juanos-api.service"), "api v1\n");
  fs.writeFileSync(path.join(f.target, "juanos-worker.service"), "worker v1\n");
  failCreate(t, "EROFS", f.target);
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: ["juanos-worker.service"], reloaded: true });
  assert.equal(fs.existsSync(path.join(f.root, "staging")), false);
  const expected = transientCalls(f, "juanos-worker.service");
  assert.deepEqual(f.calls.filter((call) => call[0] !== "systemctl" || call[1] === "daemon-reload"), [
    expected.backup,
    expected.install,
    ["systemctl", "daemon-reload"]
  ]);
  assert.ok(!f.logs.some((line) => line.startsWith("AVISO")));
});

test("directorio de solo lectura detectado de antemano usa systemd-run sin copia previa si no había unidad", async (t) => {
  const f = fixture(t);
  const originalAccess = fs.accessSync;
  t.mock.method(fs, "accessSync", (file, ...rest) => {
    if (file === f.target) throw Object.assign(new Error("EROFS: simulated"), { code: "EROFS" });
    return originalAccess(file, ...rest);
  });
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: ["juanos-api.service", "juanos-worker.service"], reloaded: true });
  assert.deepEqual(f.calls, [
    transientCalls(f, "juanos-api.service").install,
    transientCalls(f, "juanos-worker.service").install,
    ["systemctl", "daemon-reload"]
  ]);
  assert.deepEqual(fs.readdirSync(f.target), []);
});

test("EROFS y fallo de systemd-run generan AVISO con el comando manual y continúan", async (t) => {
  const f = fixture(t, { worker: "worker v2\n", failSystemdRun: true });
  fs.writeFileSync(path.join(f.target, "juanos-api.service"), "api v1\n");
  fs.writeFileSync(path.join(f.target, "juanos-worker.service"), "worker v1\n");
  failCreate(t, "EROFS", f.target);
  const result = await installReleaseUnits(f.release, f.units, f.options);
  assert.deepEqual(result, { updated: [], reloaded: false });
  assert.equal(f.reloads(), 0);
  assert.equal(fs.existsSync(path.join(f.root, "staging")), false);
  assert.deepEqual(f.logs, [
    "AVISO: systemd-run no pudo instalar juanos-worker.service: systemd-run terminó con código 1",
    "AVISO: no se pudo instalar juanos-worker.service (sistema de archivos de solo lectura); instálala una vez con: " +
    "sudo install -o root -g root -m 0644 /opt/juanos/current/infra/systemd/juanos-worker.service " +
    "/etc/systemd/system/juanos-worker.service && sudo systemctl daemon-reload"
  ]);
  assert.equal(fs.readFileSync(path.join(f.target, "juanos-worker.service"), "utf8"), "worker v1\n");
});

test("EROFS con staging en un directorio modificable por otros no usa systemd-run", async (t) => {
  const f = fixture(t, { worker: "worker v2\n" });
  const unsafeParent = path.join(f.root, "shared");
  fs.mkdirSync(unsafeParent);
  fs.chmodSync(unsafeParent, 0o777);
  failCreate(t, "EROFS", f.target);
  const result = await installReleaseUnits(f.release, [["juanos-worker.service", "juanos-worker.service"]], {
    ...f.options, stagingDirectory: path.join(unsafeParent, "staging")
  });
  assert.deepEqual(result, { updated: [], reloaded: false });
  assert.ok(!f.calls.some((call) => call[0] === "systemd-run"));
  assert.match(f.logs[0], /no root-owned o modificable/);
  assert.match(f.logs[1], /^AVISO: no se pudo instalar juanos-worker\.service/);
});

test("otros errores de escritura hacen fallar la instalación", async (t) => {
  const f = fixture(t, { worker: "worker v2\n" });
  failCreate(t, "EACCES");
  await assert.rejects(installReleaseUnits(f.release, f.units, f.options), /EACCES/);
  assert.equal(f.reloads(), 0);
});

test("si falla una unidad tras escribir otra, se hace daemon-reload y se propaga el error", async (t) => {
  const f = fixture(t, { api: "api v2\n", worker: "worker v2\n" });
  failCreate(t, "EACCES", "juanos-worker.service");
  await assert.rejects(installReleaseUnits(f.release, f.units, f.options), /EACCES/);
  assert.equal(fs.readFileSync(path.join(f.target, "juanos-api.service"), "utf8"), "api v2\n");
  assert.equal(f.reloads(), 1);
});

test("CLI: invocado con una ruta que no coincide con el módulo sale con error", (t) => {
  const directory = fs.mkdtempSync(path.join(scratchRoot, "self-update-cli-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const wrapper = path.join(directory, "juanos-self-update.mjs");
  fs.writeFileSync(wrapper, `import ${JSON.stringify(pathToFileURL(moduleCopy).href)};\n`);
  const result = spawnSync(process.execPath, [wrapper, "update"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no coincide con el módulo cargado/);
});

function fakeGit({ code = 0, out = "", err = "" }) {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (out) child.stdout.emit("data", out);
      if (err) child.stderr.emit("data", err);
      child.emit("close", code);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test("readHeadCommit: git recibe -c safe.directory=<path exacto>", async () => {
  const sha = "a".repeat(40);
  const { calls, spawnImpl } = fakeGit({ out: `${sha}\n` });
  assert.equal(await readHeadCommit("/srv/x/proj", spawnImpl), sha);
  assert.deepEqual(calls[0].args, ["-c", "safe.directory=/srv/x/proj", "rev-parse", "HEAD"]);
  assert.equal(calls[0].opts.cwd, "/srv/x/proj");
  assert.ok(!calls[0].args.some((a) => a.includes("*")));
});

test("readHeadCommit: el error incluye stderr de git recortado a 300 caracteres", async () => {
  const { spawnImpl } = fakeGit({ code: 128, err: `fatal: ${"x".repeat(500)}\n` });
  await assert.rejects(readHeadCommit("/p", spawnImpl), (e) => {
    assert.match(e.message, /^No se pudo leer el commit: fatal: x+$/);
    assert.equal(e.message.length, "No se pudo leer el commit: ".length + 300);
    return true;
  });
});
