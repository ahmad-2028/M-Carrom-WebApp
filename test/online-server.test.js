"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const WebSocket = require("ws");
const { createOnlineServer } = require("../online");

const secret = "online-match-test-secret-with-at-least-32-bytes";
const users = [
  { id: 11, uid: "000011", name: "Player One", avatar_url: null },
  { id: 22, uid: "000022", name: "Player Two", avatar_url: null }
];

function makePool() {
  const statements = [];
  return {
    statements,
    async execute(query, values) {
      if (query.includes("FROM users WHERE id =")) {
        return [users.filter((user) => user.id === values[0]), []];
      }
      if (query.includes("AS friend_id")) return [[{ friend_id: values[0] === 11 ? 22 : 11 }], []];
      if (query.includes("SELECT id FROM friendships")) return [[{ id: 1 }], []];
      return [[], []];
    },
    async getConnection() {
      return {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        async execute(query, values) {
          statements.push({ query, values });
          return [[], []];
        },
        release() {}
      };
    }
  };
}

function waitForType(socket, type, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeListener("message", onMessage);
      reject(new Error(`Timed out waiting for ${type}`));
    }, timeoutMs);
    function onMessage(raw) {
      const message = JSON.parse(raw.toString());
      if (message.type !== type) return;
      clearTimeout(timer);
      socket.removeListener("message", onMessage);
      resolve(message);
    }
    socket.on("message", onMessage);
  });
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

async function connectUser(address, user) {
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  const authenticated = waitForType(socket, "authenticated");
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  send(socket, {
    type: "authenticate",
    token: jwt.sign({ sub: String(user.id) }, secret)
  });
  await authenticated;
  return socket;
}

function makeSnapshot(nextTurn, coinCount = 9) {
  const white = Array.from({ length: coinCount }, () => ({
    type: "white",
    x: 0.1,
    y: 0.1,
    potted: true,
    coveredBy: null
  }));
  return {
    coinCount,
    discs: [
      ...white,
      ...Array.from({ length: coinCount }, () => ({ type: "black", x: 0.5, y: 0.5, potted: false, coveredBy: null })),
      { type: "queen", x: 0.5, y: 0.5, potted: false, coveredBy: null },
      { type: "striker", x: 0.5, y: 0.788, potted: false, coveredBy: null }
    ],
    scores: [90, 0],
    players: [{ potted: Array(coinCount).fill("white") }, { potted: [] }],
    pendingCover: null,
    coveredBy: null,
    nextTurn,
    winner: 0,
    timedOut: false
  };
}

test("authenticated friends get an isolated room and only the active turn can relay shots", async (t) => {
  const pool = makePool();
  const server = http.createServer();
  const wss = createOnlineServer(server, pool, secret);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const sockets = users.map((user) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    return { socket, token: jwt.sign({ sub: String(user.id) }, secret) };
  });
  t.after(async () => {
    for (const entry of sockets) {
      if (entry.socket.readyState < WebSocket.CLOSING) entry.socket.close();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const ready = sockets.map(({ socket }) => waitForType(socket, "authenticated"));
  await Promise.all(sockets.map(async ({ socket, token }) => {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    send(socket, { type: "authenticate", token });
  }));
  await Promise.all(ready);

  const invalidCountWait = waitForType(sockets[0].socket, "error");
  send(sockets[0].socket, {
    type: "challenge_create",
    friendId: 22,
    mode: "board",
    coinCount: 7
  });
  assert.match((await invalidCountWait).message, /valid game mode/i);

  const inviteWait = waitForType(sockets[1].socket, "challenge_invite");
  const sentWait = waitForType(sockets[0].socket, "challenge_sent");
  send(sockets[0].socket, { type: "challenge_create", friendId: 22, mode: "board", coinCount: 6 });
  const duplicateWait = waitForType(sockets[0].socket, "error");
  send(sockets[0].socket, { type: "challenge_create", friendId: 22, mode: "board" });
  const [invite, sent] = await Promise.all([inviteWait, sentWait]);
  assert.match((await duplicateWait).message, /already being processed/i);
  assert.equal(invite.mode, "board");
  assert.equal(invite.coinCount, 6);
  assert.equal(invite.expiresIn, 30_000);
  assert.equal(sent.code, invite.code);
  assert.equal(sent.expiresIn, 30_000);

  const hostStartWait = waitForType(sockets[0].socket, "room_start");
  const guestStartWait = waitForType(sockets[1].socket, "room_start");
  send(sockets[1].socket, {
    type: "challenge_respond",
    code: invite.code,
    response: "accept"
  });
  const [hostRoom, guestRoom] = await Promise.all([hostStartWait, guestStartWait]);
  assert.equal(hostRoom.channel, `room.${invite.code}`);
  assert.equal(guestRoom.channel, hostRoom.channel);
  assert.equal(hostRoom.coinCount, 6);
  assert.equal(guestRoom.coinCount, 6);
  assert.equal(hostRoom.countdownMs, 5_000);
  assert.equal(guestRoom.countdownMs, 5_000);

  const playerSockets = [sockets[0].socket, sockets[1].socket];
  const active = playerSockets[hostRoom.firstTurn];
  const waiting = playerSockets[hostRoom.firstTurn === 0 ? 1 : 0];
  const earlyShotError = waitForType(active, "error");
  send(active, {
    type: "shot_fire",
    code: invite.code,
    strikerX: 0.5,
    angle: -1,
    power: 0.5,
    seed: 1
  });
  assert.match((await earlyShotError).message, /not valid for the current turn/i);

  const hostGo = waitForType(sockets[0].socket, "match_go");
  const guestGo = waitForType(sockets[1].socket, "match_go");
  send(sockets[0].socket, { type: "match_ready", code: invite.code });
  send(sockets[1].socket, { type: "match_ready", code: invite.code });
  const [hostStarted, guestStarted] = await Promise.all([hostGo, guestGo]);
  assert.equal(hostStarted.turnTimeRemainingMs, 29_000);
  assert.equal(guestStarted.turnTimeRemainingMs, hostStarted.turnTimeRemainingMs);

  const liveCancelError = waitForType(active, "error");
  send(active, { type: "room_cancel", code: invite.code });
  assert.match((await liveCancelError).message, /can no longer be cancelled/i);

  const aimWait = waitForType(waiting, "aim_move");
  send(active, {
    type: "aim_move",
    code: invite.code,
    strikerX: 0.5,
    angle: -1.2,
    power: 0.45,
    isDragging: true
  });
  assert.equal((await aimWait).power, 0.45);

  const ownershipError = waitForType(waiting, "error");
  send(waiting, {
    type: "shot_fire",
    code: invite.code,
    strikerX: 0.5,
    angle: -1,
    power: 0.5,
    seed: 1
  });
  assert.match((await ownershipError).message, /not valid for the current turn/i);

  const shotWait = waitForType(waiting, "shot_fire");
  send(active, {
    type: "shot_fire",
    code: invite.code,
    strikerX: 0.5,
    angle: -1,
    power: 0.5,
    seed: 1
  });
  await shotWait;

  const finalState = makeSnapshot(hostRoom.firstTurn, hostRoom.coinCount);
  const invalidTurnWait = waitForType(active, "error");
  send(active, {
    type: "turn_end",
    code: invite.code,
    state: { ...finalState, coinCount: 9 }
  });
  assert.match((await invalidTurnWait).message, /not valid for the current turn/i);
  const turnWait = waitForType(waiting, "turn_end");
  const timerSyncWait = waitForType(active, "turn_timer_sync");
  send(active, { type: "turn_end", code: invite.code, state: finalState });
  const [turnUpdate, timerSync] = await Promise.all([turnWait, timerSyncWait]);
  assert.equal(turnUpdate.turnTimeRemainingMs, 29_000);
  assert.equal(timerSync.turnTimeRemainingMs, turnUpdate.turnTimeRemainingMs);
  const resultWait = waitForType(waiting, "match_complete");
  const activeResultWait = waitForType(active, "match_complete");
  send(active, {
    type: "match_result",
    code: invite.code,
    winner: 0,
    scores: [90, 0],
    reason: "test result"
  });
  assert.equal((await resultWait).winner, 0);
  await activeResultWait;
  assert.equal(pool.statements.filter(({ query }) => query.includes("INSERT INTO matches")).length, 1);
  assert.equal(pool.statements.filter(({ query }) => query.includes("UPDATE player_stats")).length, 2);

  send(active, { type: "room_exit", code: invite.code });
});

test("accepted challenge starts on the socket that sent it when the sender has multiple sessions", async (t) => {
  const server = http.createServer();
  const wss = createOnlineServer(server, makePool(), secret);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const backgroundSocket = await connectUser(address, users[0]);
  const inviterSocket = await connectUser(address, users[0]);
  const inviteeSocket = await connectUser(address, users[1]);
  const sockets = [backgroundSocket, inviterSocket, inviteeSocket];
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const inviteWait = waitForType(inviteeSocket, "challenge_invite");
  const sentWait = waitForType(inviterSocket, "challenge_sent");
  send(inviterSocket, { type: "challenge_create", friendId: 22, mode: "board" });
  const [invite] = await Promise.all([inviteWait, sentWait]);
  assert.equal(invite.coinCount, 9);

  const inviterStartWait = waitForType(inviterSocket, "room_start");
  const inviteeStartWait = waitForType(inviteeSocket, "room_start");
  send(inviteeSocket, {
    type: "challenge_respond",
    code: invite.code,
    response: "accept"
  });
  const [inviterStart, inviteeStart] = await Promise.all([inviterStartWait, inviteeStartWait]);
  assert.equal(inviterStart.code, invite.code);
  assert.equal(inviteeStart.code, invite.code);
  assert.equal(inviterStart.coinCount, 9);
  assert.equal(inviteeStart.coinCount, 9);
  assert.equal(inviterStart.countdownMs, 5_000);
  assert.equal(inviteeStart.countdownMs, 5_000);

  const inviterGoWait = waitForType(inviterSocket, "match_go");
  const inviteeGoWait = waitForType(inviteeSocket, "match_go");
  send(inviterSocket, { type: "match_ready", code: invite.code });
  send(inviteeSocket, { type: "match_ready", code: invite.code });
  await Promise.all([inviterGoWait, inviteeGoWait]);

  const roomClosedWait = waitForType(inviteeSocket, "room_closed");
  send(inviterSocket, { type: "room_exit", code: invite.code });
  await roomClosedWait;
});

test("a countdown cancellation returns both players to the lobby without recording a match", async (t) => {
  const pool = makePool();
  const server = http.createServer();
  const wss = createOnlineServer(server, pool, secret);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const inviterSocket = await connectUser(address, users[0]);
  const inviteeSocket = await connectUser(address, users[1]);
  const sockets = [inviterSocket, inviteeSocket];
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const inviteWait = waitForType(inviteeSocket, "challenge_invite");
  const sentWait = waitForType(inviterSocket, "challenge_sent");
  send(inviterSocket, { type: "challenge_create", friendId: 22, mode: "board" });
  const [invite] = await Promise.all([inviteWait, sentWait]);

  const inviterStartWait = waitForType(inviterSocket, "room_start");
  const inviteeStartWait = waitForType(inviteeSocket, "room_start");
  send(inviteeSocket, {
    type: "challenge_respond",
    code: invite.code,
    response: "accept"
  });
  await Promise.all([inviterStartWait, inviteeStartWait]);

  const inviterCancelWait = waitForType(inviterSocket, "room_cancelled");
  const inviteeCancelWait = waitForType(inviteeSocket, "room_cancelled");
  send(inviterSocket, { type: "room_cancel", code: invite.code });
  const [inviterCancelled, inviteeCancelled] = await Promise.all([
    inviterCancelWait,
    inviteeCancelWait
  ]);
  assert.equal(inviterCancelled.playerIndex, 0);
  assert.equal(inviteeCancelled.playerIndex, 0);
  assert.equal(pool.statements.length, 0);

  const cooldownWait = waitForType(inviterSocket, "error");
  send(inviterSocket, { type: "challenge_create", friendId: 22, mode: "board" });
  assert.match((await cooldownWait).message, /wait before sending another invite/i);
});

test("the server starts an accepted room when a client misses the ready message", async (t) => {
  const server = http.createServer();
  const wss = createOnlineServer(server, makePool(), secret);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const inviterSocket = await connectUser(address, users[0]);
  const inviteeSocket = await connectUser(address, users[1]);
  const sockets = [inviterSocket, inviteeSocket];
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const inviteWait = waitForType(inviteeSocket, "challenge_invite");
  const sentWait = waitForType(inviterSocket, "challenge_sent");
  send(inviterSocket, { type: "challenge_create", friendId: 22, mode: "board" });
  const [invite] = await Promise.all([inviteWait, sentWait]);

  const inviterStartWait = waitForType(inviterSocket, "room_start");
  const inviteeStartWait = waitForType(inviteeSocket, "room_start");
  const inviterGoWait = waitForType(inviterSocket, "match_go", 7000);
  const inviteeGoWait = waitForType(inviteeSocket, "match_go", 7000);
  send(inviteeSocket, {
    type: "challenge_respond",
    code: invite.code,
    response: "accept"
  });
  await Promise.all([inviterStartWait, inviteeStartWait]);
  await Promise.all([inviterGoWait, inviteeGoWait]);

  const roomClosedWait = waitForType(inviteeSocket, "room_closed");
  send(inviterSocket, { type: "room_exit", code: invite.code });
  await roomClosedWait;
});

test("friend presence is shared and a declined invite still enforces the 30-second cooldown", async (t) => {
  const server = http.createServer();
  const wss = createOnlineServer(server, makePool(), secret);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const sockets = users.map((user) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    return { socket, token: jwt.sign({ sub: String(user.id) }, secret) };
  });
  t.after(async () => {
    for (const entry of sockets) {
      if (entry.socket.readyState < WebSocket.CLOSING) entry.socket.close();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const authenticated = sockets.map(({ socket }) => waitForType(socket, "authenticated"));
  await Promise.all(sockets.map(async ({ socket, token }) => {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    send(socket, { type: "authenticate", token });
  }));
  await Promise.all(authenticated);

  const presenceWait = waitForType(sockets[0].socket, "presence_snapshot");
  send(sockets[0].socket, { type: "presence_request" });
  assert.deepEqual((await presenceWait).onlineIds, [22]);

  const inviteWait = waitForType(sockets[1].socket, "challenge_invite");
  const sentWait = waitForType(sockets[0].socket, "challenge_sent");
  send(sockets[0].socket, { type: "challenge_create", friendId: 22, mode: "freestyle" });
  const [invite, sent] = await Promise.all([inviteWait, sentWait]);
  assert.equal(invite.expiresIn, 30_000);

  const declinedWait = waitForType(sockets[0].socket, "challenge_declined");
  send(sockets[1].socket, {
    type: "challenge_respond",
    code: invite.code,
    response: "decline"
  });
  await declinedWait;

  const cooldownWait = waitForType(sockets[0].socket, "error");
  send(sockets[0].socket, { type: "challenge_create", friendId: 22, mode: "board" });
  const cooldown = await cooldownWait;
  assert.match(cooldown.message, /wait before sending another invite/i);
  assert.ok(cooldown.retryAfterMs > 0 && cooldown.retryAfterMs <= 30_000);
  assert.equal(sent.expiresIn, 30_000);

  const offlineWait = waitForType(sockets[0].socket, "presence_update");
  sockets[1].socket.close();
  const presenceUpdate = await offlineWait;
  assert.equal(presenceUpdate.userId, 22);
  assert.equal(presenceUpdate.online, false);
});
