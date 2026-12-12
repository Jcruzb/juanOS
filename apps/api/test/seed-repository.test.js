import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { isPlaceholderRepositoryUrl, readOriginUrl, selectSeedRepositoryUrl } from "../src/seed-repository.js";
import { redactRepositoryUrl, repositoryMismatchMessage } from "../src/repository-identity.js";

test("placeholder detection covers empty values and the compose example", () => {
  for (const value of [undefined, null, "", "  ", "https://github.com/owner/juanos.git", "git@github.com:owner/juanos.git", "https://GitHub.com/Owner/x"]) {
    assert.equal(isPlaceholderRepositoryUrl(value), true, String(value));
  }
  for (const value of ["https://github.com/Jcruzb/juanos.git", "git@github.com:Jcruzb/juanos.git", "https://github.com/ownerx/juanos"]) {
    assert.equal(isPlaceholderRepositoryUrl(value), false, value);
  }
});

test("seed URL selection: real env wins, then origin, never a placeholder over a real URL", () => {
  assert.deepEqual(selectSeedRepositoryUrl({ envUrl: "https://github.com/Jcruzb/juanos.git", originUrl: "https://github.com/other/x" }),
    { url: "https://github.com/Jcruzb/juanos.git", real: true, source: "env" });
  assert.deepEqual(selectSeedRepositoryUrl({ envUrl: "https://github.com/owner/juanos.git", originUrl: "https://github.com/Jcruzb/juanos\n" }),
    { url: "https://github.com/Jcruzb/juanos", real: true, source: "origin" });
  assert.deepEqual(selectSeedRepositoryUrl({ envUrl: "", originUrl: "git@github.com:Jcruzb/juanos.git" }),
    { url: "git@github.com:Jcruzb/juanos.git", real: true, source: "origin" });
  assert.deepEqual(selectSeedRepositoryUrl({ envUrl: "https://github.com/owner/juanos.git", originUrl: null }),
    { url: "https://github.com/owner/juanos.git", real: false, source: "placeholder" });
  assert.deepEqual(selectSeedRepositoryUrl({ envUrl: "https://github.com/owner/juanos.git", originUrl: "https://github.com/owner/juanos.git" }).real, false);
  assert.deepEqual(selectSeedRepositoryUrl({}), { url: null, real: false, source: null });
});

function fakeSpawn({ code = 0, stdout = "", error = null, throws = false } = {}) {
  const calls = [];
  const impl = (command, args, options) => {
    calls.push({ command, args, options });
    if (throws) throw new Error("spawn failed");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => {
      if (error) { child.emit("error", error); return; }
      if (stdout) child.stdout.emit("data", stdout);
      child.emit("close", code);
    });
    return child;
  };
  return { impl, calls };
}

test("origin is read without a shell, with a timeout, and failures resolve null", async () => {
  const ok = fakeSpawn({ stdout: "https://github.com/Jcruzb/juanos.git\n" });
  assert.equal(await readOriginUrl("/srv/juanos/projects/juanos", { spawnImpl: ok.impl }), "https://github.com/Jcruzb/juanos.git");
  assert.equal(ok.calls[0].command, "git");
  assert.deepEqual(ok.calls[0].args.slice(-5), ["-C", "/srv/juanos/projects/juanos", "remote", "get-url", "origin"]);
  assert.equal(ok.calls[0].options.shell, false);
  assert.ok(ok.calls[0].options.timeout > 0);
  assert.equal(await readOriginUrl("/x", { spawnImpl: fakeSpawn({ code: 2 }).impl }), null);
  assert.equal(await readOriginUrl("/x", { spawnImpl: fakeSpawn({ error: new Error("ENOENT") }).impl }), null);
  assert.equal(await readOriginUrl("/x", { spawnImpl: fakeSpawn({ throws: true }).impl }), null);
});

test("repository URLs in messages never carry credentials", () => {
  assert.equal(redactRepositoryUrl("https://user:ghp_secret@github.com/Jcruzb/juanos.git?token=1#x"), "https://github.com/Jcruzb/juanos.git");
  assert.equal(redactRepositoryUrl("https://ghp_secret@github.com/Jcruzb/juanos"), "https://github.com/Jcruzb/juanos");
  assert.equal(redactRepositoryUrl("git@github.com:Jcruzb/juanos.git"), "github.com:Jcruzb/juanos.git");
  assert.equal(redactRepositoryUrl("token:abc@weird host/path"), "weird host/path");
  assert.equal(redactRepositoryUrl(""), "sin configurar");
  const message = repositoryMismatchMessage("https://x:secret@github.com/Jcruzb/juanos", "https://github.com/owner/juanos.git");
  assert.match(message, /^El remoto origin \(https:\/\/github\.com\/Jcruzb\/juanos\) no coincide con el repositorio configurado \(https:\/\/github\.com\/owner\/juanos\.git\)\. /);
  assert.doesNotMatch(message, /secret/);
});
