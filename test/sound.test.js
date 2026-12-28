"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("game audio assets exist with valid headers and are served statically", () => {
  const root = path.join(__dirname, "..");
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const soundsDir = path.join(root, "assets", "sounds");

  assert.match(server, /app\.use\("\/assets",\s*express\.static\(path\.join\(__dirname,\s*"assets"\)\)\)/);

  const oggFiles = [
    "coin-hit-1.ogg",
    "coin-hit-2.ogg",
    "coin-hit-3.ogg",
    "coin-hit-4.ogg",
    "rail-hit.ogg",
    "pocket-drop.ogg",
    "foul.ogg",
    "queen-cover.ogg",
    "timeout.ogg",
    "match-lose.ogg"
  ];
  for (const file of oggFiles) {
    const sample = fs.readFileSync(path.join(soundsDir, file));
    assert.equal(sample.subarray(0, 4).toString("ascii"), "OggS", `${file} should be a valid OGG file`);
  }

  const winSample = fs.readFileSync(path.join(soundsDir, "match-win.mp3"));
  const header = winSample.subarray(0, 3).toString("ascii");
  assert.ok(header === "ID3" || (winSample[0] === 0xff && (winSample[1] & 0xe0) === 0xe0), "match-win.mp3 should be a valid MP3 file");
});

test("index.html wires coin hits, rail hits, pocket drop, foul, win, and lose sounds", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

  assert.match(html, /coinHit1:\s*"assets\/sounds\/coin-hit-1\.ogg"/);
  assert.match(html, /foul:\s*"assets\/sounds\/foul\.ogg"/);
  assert.match(html, /matchWin:\s*"assets\/sounds\/match-win\.mp3"/);
  assert.match(html, /matchLose:\s*"assets\/sounds\/match-lose\.ogg"/);
  assert.match(html, /railHit:\s*"assets\/sounds\/rail-hit\.ogg"/);
  assert.match(html, /pocketDrop:\s*"assets\/sounds\/pocket-drop\.ogg"/);
  assert.match(html, /if \(tone === "foul"\) \{\s*playFoul\(\);\s*\}/);
  assert.match(html, /if \(winnerIdx === onlineMatch\.playerIndex\) playMatchWin\(\);\s*else playMatchLose\(\);/);
  assert.match(html, /if \(winnerIdx === 0\) playMatchWin\(\);\s*else playMatchLose\(\);/);
  assert.match(html, /physicsHooks\.onCollision = \(_a, _b, impact\) => \{\s*if \(gameState\.shotInProgress\) playWoodClack\(impact\);\s*\};/);
  assert.match(html, /physicsHooks\.onWallBounce = \(_d, impact\) => \{\s*if \(gameState\.shotInProgress\) playWallThud\(impact\);\s*\};/);
  assert.match(html, /allowGameOver/);
});
