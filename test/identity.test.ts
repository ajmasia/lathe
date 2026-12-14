import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseRemote } from "../src/identity.ts";

test("scp-like ssh remotes give host/owner/repo", () => {
  assert.equal(normaliseRemote("git@github.com:ajmasia/lathe.git"), "github.com/ajmasia/lathe");
});

test("ssh URLs drop the user and the port", () => {
  assert.equal(normaliseRemote("ssh://git@GitHub.com:22/ajmasia/lathe.git"), "github.com/ajmasia/lathe");
});

test("https URLs drop credentials, the .git suffix and a trailing slash", () => {
  assert.equal(normaliseRemote("https://user:secret@github.com/ajmasia/lathe.git/"), "github.com/ajmasia/lathe");
  assert.equal(normaliseRemote("https://github.com/ajmasia/lathe"), "github.com/ajmasia/lathe");
});

test("nested groups are kept", () => {
  assert.equal(normaliseRemote("https://gitlab.example.com/group/sub/repo.git"), "gitlab.example.com/group/sub/repo");
});

test("the host is lower-cased, the path keeps its case", () => {
  assert.equal(normaliseRemote("git@Example.COM:Owner/Repo.git"), "example.com/Owner/Repo");
});

test("local paths and file URLs have no host: no id from them", () => {
  assert.equal(normaliseRemote("/srv/git/repo.git"), undefined);
  assert.equal(normaliseRemote("file:///srv/git/repo.git"), undefined);
  assert.equal(normaliseRemote("../other"), undefined);
});

test("dot segments and empty paths are refused", () => {
  assert.equal(normaliseRemote("https://github.com/owner/../repo.git"), undefined);
  assert.equal(normaliseRemote("git@github.com:./repo.git"), undefined);
  assert.equal(normaliseRemote("https://github.com/"), undefined);
});

test("review 3: scp-like remotes with an absolute path give an id", () => {
  assert.equal(normaliseRemote("git@server:/srv/repo.git"), "server/srv/repo");
  assert.equal(normaliseRemote("ssh://git@server/srv/repo.git"), "server/srv/repo");
});

test("review 3: dot hosts are refused", () => {
  for (const url of ["git@..:x/y", "ssh://../x/y", "ssh://git@..:22/x/y", "https://../x/y", "ssh://./x/y", "git@.:x/y"]) {
    assert.equal(normaliseRemote(url), undefined, url);
  }
});

test("security review: a user name holding @ is dropped whole from scp-like remotes", () => {
  assert.equal(normaliseRemote("a@tok@github.com:o/r"), "github.com/o/r");
  assert.equal(normaliseRemote("me@example.com@git.example.org:o/r.git"), "git.example.org/o/r");
});
