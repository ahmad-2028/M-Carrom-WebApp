"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validateTurnState } = require("../online");

function makeState(coinCount = 9) {
  const discs = [
    ...Array.from({ length: coinCount }, () => ({ type: "white", x: 0.5, y: 0.5, potted: false, coveredBy: null })),
    ...Array.from({ length: coinCount }, () => ({ type: "black", x: 0.5, y: 0.5, potted: false, coveredBy: null })),
    { type: "queen", x: 0.5, y: 0.5, potted: false, coveredBy: null },
    { type: "striker", x: 0.5, y: 0.788, potted: false, coveredBy: null }
  ];
  return {
    coinCount,
    discs,
    scores: [0, 0],
    players: [{ potted: [] }, { potted: [] }],
    pendingCover: null,
    coveredBy: null,
    nextTurn: 0,
    winner: null,
    timedOut: false
  };
}

test("accepts a complete normalized settled board", () => {
  assert.equal(validateTurnState(makeState()), true);
});

test("accepts a six-coins-per-color board and enforces its declared count", () => {
  const state = makeState(6);
  assert.equal(validateTurnState(state), true);
  assert.equal(validateTurnState(state, "freestyle", 6), true);
  assert.equal(validateTurnState(state, "freestyle", 9), false);
});

test("rejects unsupported coin counts", () => {
  const state = makeState();
  state.coinCount = 7;
  assert.equal(validateTurnState(state), false);
});

test("rejects incomplete board snapshots", () => {
  const state = makeState();
  state.discs.pop();
  assert.equal(validateTurnState(state), false);
});

test("rejects out-of-range normalized coordinates", () => {
  const state = makeState();
  state.discs[0].x = 1.01;
  assert.equal(validateTurnState(state), false);
});

test("requires potted discs and player tallies to agree", () => {
  const state = makeState();
  state.discs[0].potted = true;
  assert.equal(validateTurnState(state), false);
  state.players[0].potted.push("white");
  assert.equal(validateTurnState(state), true);
});

test("allows a pocketed queen awaiting its cover shot", () => {
  const state = makeState();
  state.discs.find((disc) => disc.type === "queen").potted = true;
  state.pendingCover = 1;
  state.nextTurn = 1;
  assert.equal(validateTurnState(state), true);
});

test("rejects a pending queen cover assigned to a different player's turn", () => {
  const state = makeState();
  state.discs.find((disc) => disc.type === "queen").potted = true;
  state.pendingCover = 1;
  assert.equal(validateTurnState(state), false);
});

test("shot rules grant a queen cover shot while fouls still end the turn", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

  assert.match(html, /if \(strikerFoul\) \{\s*keepTurn = false;/);
  assert.match(html, /keepTurn = potted\.length > 0;/);
  assert.match(html, /keepTurn = validCoinPocket \|\| gameState\.pendingCover === curIdx;/);
});

test("rejects a reported winner before the mode-specific end condition", () => {
  const state = makeState();
  state.winner = 0;
  assert.equal(validateTurnState(state, "board"), false);
});
