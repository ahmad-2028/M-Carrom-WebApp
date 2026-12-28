"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("aim preview keeps striker guidance without projecting the target coin", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const start = html.indexOf("function drawAimOverlay(c) {");
  assert.notEqual(start, -1);
  const end = html.indexOf("function updateAimFromPointer(", start);
  assert.notEqual(end, -1);

  const aimOverlay = html.slice(start, end);
  assert.doesNotMatch(aimOverlay, /#ffd166/);
  assert.match(aimOverlay, /Exact mass-weighted post-collision striker deflection preview/);
  assert.match(aimOverlay, /#fff4dc/);
});
