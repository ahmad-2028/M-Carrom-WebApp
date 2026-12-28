"use strict";

const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { WebSocketServer, WebSocket } = require("ws");

const GRACE_PERIOD_MS = 30_000;
const INVITE_WINDOW_MS = 30_000;
const MATCH_COUNTDOWN_MS = 5_000;
const SHOT_TIME_LIMIT_MS = 29_000;
const ROOM_CODE_LENGTH = 8;
const onlineUsers = new Map();
const pendingChallenges = new Map();
const rooms = new Map();
const userRooms = new Map();

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function sendError(socket, message, details = {}) {
  send(socket, { type: "error", message, ...details });
}

function getUserSockets(userId) {
  return onlineUsers.get(userId) || new Set();
}

function updateOnlineUserName(userId, name) {
  for (const socket of getUserSockets(userId)) {
    if (socket.user) socket.user.name = name;
  }
  for (const room of rooms.values()) {
    const slot = room.players.indexOf(userId);
    if (slot >= 0 && room.playerInfo && room.playerInfo[slot]) {
      room.playerInfo[slot] = { ...room.playerInfo[slot], name };
    }
  }
}

function broadcastRoom(room, message, exceptUserId = null) {
  for (const [userId, socket] of room.memberSockets) {
    if (userId !== exceptUserId) send(socket, message);
  }
}

function generateRoomCode() {
  return crypto.randomBytes(5).toString("hex").toUpperCase().slice(0, ROOM_CODE_LENGTH);
}

function validNormalized(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validateTurnState(state, mode = "freestyle", expectedCoinCount = null) {
  if (!state || typeof state !== "object" ||
      ![6, 9].includes(state.coinCount) ||
      (expectedCoinCount !== null && state.coinCount !== expectedCoinCount) ||
      !Array.isArray(state.discs) || state.discs.length !== state.coinCount * 2 + 2 ||
      !Array.isArray(state.players) || state.players.length !== 2 ||
      !Array.isArray(state.scores) || state.scores.length !== 2 ||
      ![0, 1].includes(state.nextTurn) ||
      !(state.pendingCover === null || [0, 1].includes(state.pendingCover)) ||
      (state.pendingCover !== null && state.pendingCover !== state.nextTurn) ||
      !(state.coveredBy === null || [0, 1].includes(state.coveredBy)) ||
      !(state.winner === null || [-1, 0, 1].includes(state.winner)) ||
      typeof state.timedOut !== "boolean") {
    return false;
  }

  const counts = { white: 0, black: 0, queen: 0, striker: 0 };
  for (const disc of state.discs) {
    if (!disc || !Object.prototype.hasOwnProperty.call(counts, disc.type) ||
        !validNormalized(disc.x) || !validNormalized(disc.y) ||
        typeof disc.potted !== "boolean" ||
        !(disc.coveredBy === null || [0, 1].includes(disc.coveredBy))) {
      return false;
    }
    counts[disc.type] += 1;
  }
  if (counts.white !== state.coinCount || counts.black !== state.coinCount ||
      counts.queen !== 1 || counts.striker !== 1) {
    return false;
  }

  for (const score of state.scores) {
    if (!Number.isSafeInteger(score) || score < -1000 || score > 5000) return false;
  }
  for (const player of state.players) {
    if (!player || !Array.isArray(player.potted) || player.potted.length > state.coinCount * 2 + 2 ||
        player.potted.some((type) => !["white", "black", "queen"].includes(type))) {
      return false;
    }
  }
  const pottedCounts = { white: 0, black: 0, queen: 0 };
  for (const disc of state.discs) {
    if (disc.potted && disc.type !== "striker") pottedCounts[disc.type] += 1;
  }
  const claimedCounts = { white: 0, black: 0, queen: 0 };
  for (const player of state.players) {
    for (const type of player.potted) claimedCounts[type] += 1;
  }
  if (state.pendingCover !== null) claimedCounts.queen += 1;
  if (Object.keys(pottedCounts).some((type) => pottedCounts[type] !== claimedCounts[type])) {
    return false;
  }
  if (state.winner !== null) {
    if (mode === "freestyle") {
      const allCoinsPotted = state.discs
        .filter((disc) => disc.type !== "striker")
        .every((disc) => disc.potted);
      const expectedWinner = state.scores[0] === state.scores[1]
        ? -1
        : state.scores[0] > state.scores[1] ? 0 : 1;
      if (!allCoinsPotted || state.winner !== expectedWinner) return false;
    } else if (mode === "board") {
      const whiteRemaining = state.discs.filter((disc) => disc.type === "white" && !disc.potted).length;
      const blackRemaining = state.discs.filter((disc) => disc.type === "black" && !disc.potted).length;
      const expectedWinner = whiteRemaining === 0 ? 0 : blackRemaining === 0 ? 1 : null;
      if (state.winner !== expectedWinner) return false;
    } else {
      return false;
    }
  }
  return true;
}

function createOnlineServer(httpServer, pool, secret) {
  const challengeCooldowns = new Map();
  const challengeCreationLocks = new Set();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
    perMessageDeflate: false
  });

  httpServer.on("upgrade", (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url, `http://${request.headers.host}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== request.headers.host) {
          socket.destroy();
          return;
        }
      } catch {
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(request, socket, head, (client) => wss.emit("connection", client, request));
  });

  async function getRoomUser(userId) {
    const [rows] = await pool.execute(
      "SELECT id, uid, name, avatar_url FROM users WHERE id = ? LIMIT 1",
      [userId]
    );
    return rows[0] || null;
  }

  async function areFriends(firstId, secondId) {
    const low = Math.min(firstId, secondId);
    const high = Math.max(firstId, secondId);
    const [rows] = await pool.execute(
      "SELECT id FROM friendships WHERE user1_id = ? AND user2_id = ? LIMIT 1",
      [low, high]
    );
    return rows.length > 0;
  }

  async function getFriendIds(userId) {
    const [rows] = await pool.execute(
      "SELECT CASE WHEN user1_id = ? THEN user2_id ELSE user1_id END AS friend_id " +
      "FROM friendships WHERE user1_id = ? OR user2_id = ?",
      [userId, userId, userId]
    );
    return rows.map((row) => Number(row.friend_id)).filter(Number.isSafeInteger);
  }

  async function broadcastPresence(userId, online) {
    const friendIds = await getFriendIds(userId);
    for (const friendId of friendIds) {
      for (const socket of getUserSockets(friendId)) {
        send(socket, { type: "presence_update", userId, online });
      }
    }
  }

  async function persistMatch(room, winnerSlot, scores, reason) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "INSERT INTO matches (room_code, match_number, mode, player1_id, player2_id, " +
        "winner_id, player1_score, player2_score, result, started_at, ended_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)",
        [
          room.code,
          room.matchNumber,
          room.mode,
          room.players[0],
          room.players[1],
          winnerSlot === -1 ? null : room.players[winnerSlot],
          scores[0],
          scores[1],
          reason.slice(0, 100),
          room.startedAt
        ]
      );

      for (let slot = 0; slot < 2; slot += 1) {
        await connection.execute(
          "INSERT IGNORE INTO player_stats (user_id) VALUES (?)",
          [room.players[slot]]
        );
        const wins = winnerSlot === slot ? 1 : 0;
        const losses = winnerSlot >= 0 && winnerSlot !== slot ? 1 : 0;
        await connection.execute(
          "UPDATE player_stats SET matches_played = matches_played + 1, " +
          "wins = wins + ?, losses = losses + ? WHERE user_id = ?",
          [wins, losses, room.players[slot]]
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function finishRoom(room, winnerSlot, scores, reason) {
    if (room.finished) return;
    room.finished = true;
    if (room.graceTimer) clearTimeout(room.graceTimer);
    try {
      await persistMatch(room, winnerSlot, scores, reason);
      room.result = { winner: winnerSlot, scores, reason };
      broadcastRoom(room, {
        type: "match_complete",
        winner: winnerSlot,
        scores,
        reason,
        matchNumber: room.matchNumber
      });
    } catch (error) {
      room.finished = false;
      console.error("Could not save online match results.", error);
      broadcastRoom(room, {
        type: "match_result_error",
        message: "Match finished, but its results could not be saved."
      });
    }
  }

  function clearPendingChallenge(challenge) {
    clearTimeout(challenge.expiryTimer);
    pendingChallenges.delete(challenge.code);
  }

  function expireChallenge(challenge) {
    if (pendingChallenges.get(challenge.code) !== challenge) return;
    clearPendingChallenge(challenge);
    for (const target of getUserSockets(challenge.from)) {
      send(target, { type: "challenge_expired", code: challenge.code });
    }
    for (const target of getUserSockets(challenge.to)) {
      send(target, { type: "challenge_expired", code: challenge.code });
    }
  }

  function beginRoomMatch(room) {
    if (room.phase !== "countdown" || rooms.get(room.code) !== room) return;
    if (room.countdownTimer) clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
    room.countdownEndsAt = null;
    room.phase = "aim";
    room.turnDeadlineAt = Date.now() + SHOT_TIME_LIMIT_MS;
    broadcastRoom(room, {
      type: "match_go",
      code: room.code,
      turnTimeRemainingMs: SHOT_TIME_LIMIT_MS
    });
  }

  function sendRoomStart(room, rematch = false) {
    room.phase = "countdown";
    room.readyPlayers = new Set();
    room.countdownEndsAt = Date.now() + MATCH_COUNTDOWN_MS;
    if (room.countdownTimer) clearTimeout(room.countdownTimer);
    room.countdownTimer = setTimeout(() => beginRoomMatch(room), MATCH_COUNTDOWN_MS);
    for (let slot = 0; slot < 2; slot += 1) {
      const socket = room.memberSockets.get(room.players[slot]);
      send(socket, {
        type: "room_start",
        channel: `room.${room.code}`,
        code: room.code,
        mode: room.mode,
        coinCount: room.coinCount,
        playerIndex: slot,
        players: room.playerInfo,
        firstTurn: room.currentTurn,
        matchNumber: room.matchNumber,
        countdownMs: MATCH_COUNTDOWN_MS,
        rematch
      });
    }
  }

  function resumeRoom(room, userId, socket) {
    const slot = room.players.indexOf(userId);
    if (slot < 0) return false;
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    room.memberSockets.set(userId, socket);
    send(socket, {
      type: "room_resumed",
      channel: `room.${room.code}`,
      code: room.code,
      mode: room.mode,
      coinCount: room.coinCount,
      playerIndex: slot,
      players: room.playerInfo,
      firstTurn: room.firstTurn,
      currentTurn: room.currentTurn,
      phase: room.phase,
      countdownMs: room.phase === "countdown"
        ? Math.max(0, room.countdownEndsAt - Date.now())
        : 0,
      turnTimeRemainingMs: room.phase === "aim"
        ? Math.max(0, room.turnDeadlineAt - Date.now())
        : null,
      snapshot: room.snapshot,
      lastShot: room.lastShot,
      matchNumber: room.matchNumber
    });
    if (room.finished && room.result) {
      send(socket, {
        type: "match_complete",
        winner: room.result.winner,
        scores: room.result.scores,
        reason: room.result.reason,
        matchNumber: room.matchNumber
      });
    }
    broadcastRoom(room, { type: "player_reconnected", playerIndex: slot }, userId);
    return true;
  }

  function removeFromOnline(socket) {
    if (!socket.user) return false;
    const sockets = onlineUsers.get(socket.user.id);
    if (sockets) {
      sockets.delete(socket);
      if (sockets.size === 0) {
        onlineUsers.delete(socket.user.id);
        return true;
      }
    }
    return false;
  }

  async function handleMessage(socket, message) {
    if (!socket.user) {
      if (message.type !== "authenticate" || typeof message.token !== "string" ||
          message.token.length > 8192) {
        socket.close(1008, "Sign in to connect");
        return;
      }
      let claims;
      try {
        claims = jwt.verify(message.token, secret);
      } catch {
        socket.close(1008, "Session expired");
        return;
      }
      const userId = Number(claims.sub);
      if (!Number.isSafeInteger(userId) || userId < 1) {
        socket.close(1008, "Invalid session");
        return;
      }
      const user = await getRoomUser(userId);
      if (!user) {
        socket.close(1008, "Account no longer exists");
        return;
      }

      socket.user = { id: userId, uid: user.uid, name: user.name, avatar_url: user.avatar_url };
      socket.isAlive = true;
      clearTimeout(socket.authTimer);
      const sockets = getUserSockets(userId);
      const becameOnline = sockets.size === 0;
      sockets.add(socket);
      onlineUsers.set(userId, sockets);
      send(socket, { type: "authenticated", user: socket.user });
      if (becameOnline) await broadcastPresence(userId, true);
      for (const challenge of pendingChallenges.values()) {
        if (challenge.to === userId) {
          send(socket, {
            type: "challenge_invite",
            code: challenge.code,
            mode: challenge.mode,
            coinCount: challenge.coinCount,
            from: challenge.fromInfo,
            expiresIn: Math.max(0, INVITE_WINDOW_MS - (Date.now() - challenge.createdAt))
          });
        }
      }

      const roomCode = userRooms.get(userId);
      const room = roomCode && rooms.get(roomCode);
      if (room && !resumeRoom(room, userId, socket)) userRooms.delete(userId);
      return;
    }

    if (message.type === "pong") {
      socket.isAlive = true;
      return;
    }
    if (message.type === "presence_request") {
      const friendIds = await getFriendIds(socket.user.id);
      send(socket, {
        type: "presence_snapshot",
        onlineIds: friendIds.filter((friendId) => getUserSockets(friendId).size > 0)
      });
      return;
    }
    if (message.type === "challenge_create") {
      const senderId = socket.user.id;
      if (challengeCreationLocks.has(senderId)) {
        sendError(socket, "An invite request is already being processed.");
        return;
      }
      challengeCreationLocks.add(senderId);
      try {
        const friendId = Number(message.friendId);
        const coinCount = message.coinCount === undefined ? 9 : message.coinCount;
        if (!Number.isSafeInteger(friendId) || friendId < 1 || friendId === senderId ||
            !["freestyle", "board"].includes(message.mode) || ![6, 9].includes(coinCount)) {
          sendError(socket, "Choose a friend and a valid game mode.");
          return;
        }
        if (userRooms.has(senderId)) {
          sendError(socket, "Finish or leave your current online match first.");
          return;
        }
        if (!(await areFriends(senderId, friendId))) {
          sendError(socket, "You can only challenge an accepted friend.");
          return;
        }
        if (!getUserSockets(friendId).size) {
          sendError(socket, "That friend is currently offline.");
          return;
        }
        const activeInvite = Array.from(pendingChallenges.values())
          .find((challenge) => challenge.from === senderId);
        if (activeInvite) {
          sendError(socket, "You already have an invite waiting for a reply.", {
            retryAfterMs: Math.max(0, activeInvite.createdAt + INVITE_WINDOW_MS - Date.now())
          });
          return;
        }
        const retryAfterMs = (challengeCooldowns.get(senderId) || 0) - Date.now();
        if (retryAfterMs > 0) {
          sendError(socket, "Wait before sending another invite.", { retryAfterMs });
          return;
        }
        for (const [userId, cooldownUntil] of challengeCooldowns) {
          if (cooldownUntil <= Date.now()) challengeCooldowns.delete(userId);
        }
        const friend = await getRoomUser(friendId);
        if (!friend) {
          sendError(socket, "That friend account is no longer available.");
          return;
        }
        let code = generateRoomCode();
        while (pendingChallenges.has(code) || rooms.has(code)) code = generateRoomCode();
        const challenge = {
          code,
          mode: message.mode,
          coinCount,
          from: senderId,
          to: friendId,
          fromSocket: socket,
          fromInfo: socket.user,
          createdAt: Date.now(),
          expiryTimer: null
        };
        challenge.expiryTimer = setTimeout(() => {
          expireChallenge(challenge);
        }, INVITE_WINDOW_MS);
        pendingChallenges.set(code, challenge);
        challengeCooldowns.set(senderId, challenge.createdAt + INVITE_WINDOW_MS);
        for (const target of getUserSockets(friendId)) {
          send(target, {
            type: "challenge_invite",
            code,
            mode: message.mode,
            coinCount,
            from: challenge.fromInfo,
            expiresIn: INVITE_WINDOW_MS
          });
        }
        send(socket, { type: "challenge_sent", code, friend, expiresIn: INVITE_WINDOW_MS });
        return;
      } finally {
        challengeCreationLocks.delete(senderId);
      }
    }
    if (message.type === "challenge_respond") {
      const code = typeof message.code === "string" ? message.code : "";
      const challenge = pendingChallenges.get(code);
      if (!challenge || challenge.to !== socket.user.id ||
          !["accept", "decline"].includes(message.response)) {
        sendError(socket, "This challenge is no longer available.");
        return;
      }
      if (Date.now() >= challenge.createdAt + INVITE_WINDOW_MS) {
        expireChallenge(challenge);
        sendError(socket, "This invite has expired.");
        return;
      }
      clearPendingChallenge(challenge);
      if (message.response === "decline") {
        for (const target of getUserSockets(challenge.from)) {
          send(target, { type: "challenge_declined", code });
        }
        return;
      }
      if (userRooms.has(challenge.from) || userRooms.has(challenge.to)) {
        sendError(socket, "One of the players is already in a match.");
        for (const target of getUserSockets(challenge.from)) {
          send(target, { type: "challenge_cancelled", code });
        }
        return;
      }
      const guestInfo = socket.user;
      const firstTurn = crypto.randomInt(0, 2);
      const room = {
        code,
        mode: challenge.mode,
        coinCount: challenge.coinCount,
        players: [challenge.from, challenge.to],
        playerInfo: [challenge.fromInfo, guestInfo],
        memberSockets: new Map(),
        firstTurn,
        currentTurn: firstTurn,
        phase: "countdown",
        countdownTimer: null,
        countdownEndsAt: null,
        turnDeadlineAt: null,
        snapshot: null,
        lastShot: null,
        lastTurnEndBy: null,
        matchNumber: 1,
        startedAt: new Date(),
        result: null,
        rematchVotes: new Set(),
        readyPlayers: new Set(),
        disconnectedAt: new Map(),
        graceTimer: null,
        finished: false
      };
      for (const playerId of room.players) {
        const preferredSocket = playerId === challenge.from ? challenge.fromSocket : socket;
        const connectedSockets = getUserSockets(playerId);
        const connectedSocket = preferredSocket.readyState === WebSocket.OPEN &&
          connectedSockets.has(preferredSocket)
          ? preferredSocket
          : Array.from(connectedSockets).find((candidate) => candidate.readyState === WebSocket.OPEN);
        if (!connectedSocket) {
          sendError(socket, "A player disconnected before the match could start.");
          for (const target of getUserSockets(challenge.from)) {
            send(target, { type: "challenge_cancelled", code });
          }
          return;
        }
        room.memberSockets.set(playerId, connectedSocket);
      }
      for (const playerId of room.players) {
        userRooms.set(playerId, code);
      }
      rooms.set(code, room);
      for (const target of getUserSockets(challenge.from)) {
        send(target, { type: "challenge_accepted", code });
      }
      sendRoomStart(room);
      return;
    }

    const code = typeof message.code === "string" ? message.code : "";
    const room = rooms.get(code);
    if (!room || room.players.indexOf(socket.user.id) === -1 ||
        room.memberSockets.get(socket.user.id) !== socket) {
      sendError(socket, "You are not connected to that match.");
      return;
    }
    const slot = room.players.indexOf(socket.user.id);

    if (message.type === "room_cancel") {
      if (room.phase !== "countdown") {
        sendError(socket, "This match can no longer be cancelled before it starts.");
        return;
      }
      if (room.countdownTimer) clearTimeout(room.countdownTimer);
      room.countdownTimer = null;
      for (const playerId of room.players) userRooms.delete(playerId);
      rooms.delete(room.code);
      broadcastRoom(room, {
        type: "room_cancelled",
        code: room.code,
        playerIndex: slot
      });
      return;
    }

    if (message.type === "room_exit") {
      if (room.countdownTimer) clearTimeout(room.countdownTimer);
      room.countdownTimer = null;
      if (!room.finished) {
        const scores = room.snapshot && room.snapshot.scores ? room.snapshot.scores : [0, 0];
        await finishRoom(room, slot === 0 ? 1 : 0, scores, "forfeit");
      }
      broadcastRoom(room, { type: "room_closed", playerIndex: slot }, socket.user.id);
      userRooms.delete(room.players[0]);
      userRooms.delete(room.players[1]);
      rooms.delete(room.code);
      return;
    }
    if (message.type === "rematch_request") {
      if (!room.finished) return;
      room.rematchVotes.add(socket.user.id);
      broadcastRoom(room, { type: "rematch_requested", playerIndex: slot });
      if (room.rematchVotes.size === 2) {
        room.matchNumber += 1;
        room.startedAt = new Date();
        room.firstTurn = crypto.randomInt(0, 2);
        room.currentTurn = room.firstTurn;
        room.phase = "aim";
        room.snapshot = null;
        room.lastShot = null;
        room.lastTurnEndBy = null;
        room.result = null;
        room.finished = false;
        room.rematchVotes.clear();
        sendRoomStart(room, true);
      }
      return;
    }
    if (room.finished) {
      sendError(socket, "This match has ended.");
      return;
    }

    if (message.type === "match_ready") {
      if (room.phase !== "countdown") {
        sendError(socket, "The match is not waiting for countdown readiness.");
        return;
      }
      room.readyPlayers.add(socket.user.id);
      if (room.readyPlayers.size === 2) {
        beginRoomMatch(room);
      }
      return;
    }

    if (message.type === "aim_move") {
      if (slot !== room.currentTurn || room.phase !== "aim" ||
          !validNormalized(message.strikerX) ||
          !Number.isFinite(message.angle) || Math.abs(message.angle) > Math.PI * 2 ||
          !validNormalized(message.power) || typeof message.isDragging !== "boolean") {
        return;
      }
      const now = Date.now();
      if (now - (socket.lastAimAt || 0) < 45) return;
      socket.lastAimAt = now;
      broadcastRoom(room, {
        type: "aim_move",
        strikerX: message.strikerX,
        angle: message.angle,
        power: message.power,
        isDragging: message.isDragging
      }, socket.user.id);
      return;
    }
    if (message.type === "shot_fire") {
      if (slot !== room.currentTurn || room.phase !== "aim" ||
          !validNormalized(message.strikerX) ||
          !Number.isFinite(message.angle) || Math.abs(message.angle) > Math.PI * 2 ||
          !Number.isFinite(message.power) || message.power <= 0 || message.power > 1 ||
          !Number.isSafeInteger(message.seed) || message.seed < 0) {
        sendError(socket, "That shot is not valid for the current turn.");
        return;
      }
      room.phase = "shot";
      room.lastShot = {
        strikerX: message.strikerX,
        angle: message.angle,
        power: message.power,
        seed: message.seed
      };
      broadcastRoom(room, { type: "shot_fire", ...room.lastShot }, socket.user.id);
      return;
    }
    if (message.type === "turn_end") {
      const timeoutEnd = message.state && message.state.timedOut === true;
      if (slot !== room.currentTurn ||
          (timeoutEnd ? room.phase !== "aim" : room.phase !== "shot") ||
          !validateTurnState(message.state, room.mode, room.coinCount)) {
        sendError(socket, "That turn update is not valid for the current turn.");
        return;
      }
      room.phase = "aim";
      room.currentTurn = message.state.nextTurn;
      room.turnDeadlineAt = Date.now() + SHOT_TIME_LIMIT_MS;
      room.snapshot = message.state;
      room.lastTurnEndBy = socket.user.id;
      room.lastShot = null;
      broadcastRoom(room, {
        type: "turn_end",
        state: room.snapshot,
        turnTimeRemainingMs: SHOT_TIME_LIMIT_MS
      }, socket.user.id);
      send(socket, {
        type: "turn_timer_sync",
        code: room.code,
        turnTimeRemainingMs: SHOT_TIME_LIMIT_MS
      });
      return;
    }
    if (message.type === "match_result") {
      if (room.phase !== "aim" || room.lastTurnEndBy !== socket.user.id ||
          !Array.isArray(message.scores) || message.scores.length !== 2 ||
          message.scores.some((score) => !Number.isSafeInteger(score) || score < -1000 || score > 5000) ||
          ![-1, 0, 1].includes(message.winner) ||
          !room.snapshot || message.winner !== room.snapshot.winner ||
          message.scores.some((score, index) => score !== room.snapshot.scores[index]) ||
          typeof message.reason !== "string" || message.reason.length > 100) {
        sendError(socket, "The match result could not be verified.");
        return;
      }
      await finishRoom(room, message.winner, message.scores, message.reason || "completed");
      return;
    }
    sendError(socket, "Unknown match action.");
  }

  wss.on("connection", (socket) => {
    socket.isAlive = true;
    socket.authTimer = setTimeout(() => socket.close(1008, "Authentication required"), 5_000);
    socket.on("pong", () => { socket.isAlive = true; });
    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        socket.close(1008, "Invalid message");
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message) ||
          typeof message.type !== "string") {
        socket.close(1008, "Invalid message");
        return;
      }
      handleMessage(socket, message).catch((error) => {
        console.error("Online match request failed.", error);
        sendError(socket, "The online match server could not complete that action.");
      });
    });
    socket.on("close", () => {
      clearTimeout(socket.authTimer);
      const becameOffline = removeFromOnline(socket);
      if (!socket.user) return;
      if (becameOffline) {
        broadcastPresence(socket.user.id, false).catch((error) => {
          console.error("Could not update friend presence.", error);
        });
      }
      const roomCode = userRooms.get(socket.user.id);
      const room = roomCode && rooms.get(roomCode);
      if (!room || room.finished || room.memberSockets.get(socket.user.id) !== socket) return;
      room.memberSockets.delete(socket.user.id);
      room.disconnectedAt.set(socket.user.id, Date.now());
      broadcastRoom(room, { type: "player_disconnected", playerIndex: room.players.indexOf(socket.user.id), graceMs: GRACE_PERIOD_MS });
      if (room.graceTimer) clearTimeout(room.graceTimer);
      room.graceTimer = setTimeout(() => {
        if (room.finished || room.memberSockets.has(socket.user.id)) return;
        const disconnectedSlot = room.players.indexOf(socket.user.id);
        const winner = disconnectedSlot === 0 ? 1 : 0;
        const scores = room.snapshot && room.snapshot.scores ? room.snapshot.scores : [0, 0];
        finishRoom(room, winner, scores, "disconnect").catch((error) => {
          console.error("Could not settle disconnected match.", error);
        });
      }, GRACE_PERIOD_MS);
    });
    socket.on("error", (error) => {
      console.error("Online match socket error.", error);
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, 25_000);
  heartbeat.unref();
  wss.on("close", () => clearInterval(heartbeat));

  return wss;
}

module.exports = { createOnlineServer, updateOnlineUserName, validateTurnState };
