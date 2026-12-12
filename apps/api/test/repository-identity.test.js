import test from "node:test";
import assert from "node:assert/strict";
import { repositoryIdentity as id } from "../src/repository-identity.js";

test("GitHub path is case-insensitive", () => {
  assert.equal(id("https://github.com/Jcruzb/juanos"), id("https://github.com/Jcruzb/juanOS"));
});
test("https, scp-like and ssh:// forms are equal", () => {
  const a = id("https://github.com/Jcruzb/juanOS");
  assert.equal(id("git@github.com:Jcruzb/juanOS.git"), a);
  assert.equal(id("ssh://git@github.com/Jcruzb/juanOS.git"), a);
  assert.equal(id("https://www.github.com/jcruzb/juanos"), a);
});
test(".git suffix and trailing slash are ignored", () => {
  assert.equal(id("https://github.com/Jcruzb/juanOS.git/"), id("https://github.com/Jcruzb/juanOS"));
  assert.equal(id("https://github.com/Jcruzb/juanOS/"), id("https://github.com/Jcruzb/juanOS.git"));
});
test("different repositories differ", () => {
  assert.notEqual(id("https://github.com/Jcruzb/juanOS"), id("https://github.com/Jcruzb/other"));
  assert.notEqual(id("https://github.com/Jcruzb/juanOS"), id("https://gitlab.com/Jcruzb/juanOS"));
});
test("other hosts stay case-sensitive", () => {
  assert.notEqual(id("https://git.example.com/Team/Repo"), id("https://git.example.com/team/repo"));
  assert.equal(id("git@git.example.com:Team/Repo.git"), id("https://git.example.com/Team/Repo"));
  assert.equal(id("https://gitlab.com/A/B"), id("git@gitlab.com:a/b.git"));
});
