import { test } from "node:test";
import assert from "node:assert/strict";
import { pluginOverlap } from "../src/agent/claude-plugins.ts";

test("the ai-rig plugin enabled in the user settings is a warning that says how to disable it", () => {
  for (const key of ["ai-rig@ai-rig", "ai-rig@my-marketplace"]) {
    const status = pluginOverlap(() => ({ enabledPlugins: { "other@x": true, [key]: true } }));

    assert.equal(status.ok, false, key);
    assert.match(status.detail, new RegExp(key.replace(/[.@-]/g, "\\$&")));
    assert.match(status.detail, /\/plugin/);
    assert.match(status.detail, /false/);
  }
});

test("no warning when the ai-rig plugin is absent or disabled, or the settings cannot be read", () => {
  const settings = [
    {},
    { enabledPlugins: { "ai-rig@ai-rig": false } },
    { enabledPlugins: { "rig-notes@x": true, "my-ai-rig@x": true } },
    { enabledPlugins: ["ai-rig@ai-rig"] },
  ];

  for (const json of settings) assert.equal(pluginOverlap(() => json).ok, true, JSON.stringify(json));

  assert.equal(
    pluginOverlap(() => {
      throw new Error("unreadable");
    }).ok,
    true,
  );
});
