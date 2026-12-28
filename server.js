"use strict";

require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { OAuth2Client } = require("google-auth-library");
const helmet = require("helmet");
const jwt = require("jsonwebtoken");
const mysql = require("mysql2/promise");
const { createOnlineServer, updateOnlineUserName } = require("./online");

const requiredSecret = process.env.JWT_SECRET || "";
if (Buffer.byteLength(requiredSecret) < 32) {
  throw new Error("JWT_SECRET must be set to a random secret of at least 32 characters.");
}

const app = express();
const port = Number(process.env.PORT || 3000);
const googleClientId = process.env.GOOGLE_CLIENT_ID || "";
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
const googleClient = new OAuth2Client(
  googleClientId || undefined,
  googleClientSecret || undefined
);
const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "carrom",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  charset: "utf8mb4"
});

app.disable("x-powered-by");
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});
app.use(helmet({
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com/gsi/client"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com/gsi/"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "ws:", "wss:", "https://accounts.google.com/gsi/"],
      frameSrc: ["https://accounts.google.com/gsi/"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"]
    }
  }
}));
app.use(express.json({ limit: "16kb" }));
app.use((req, res, next) => {
  if (!req.body || typeof req.body !== "object") req.body = {};
  next();
});

app.use((req, res, next) => {
  const host = String(req.get("host") || "").toLowerCase();
  if (host === `127.0.0.1:${port}`) {
    return res.redirect(302, `http://localhost:${port}${req.originalUrl}`);
  }
  return next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

function publicUser(user) {
  return {
    uid: user.uid,
    name: user.name,
    email: user.email,
    avatar_url: user.avatar_url,
    is_admin: Boolean(user.is_admin)
  };
}

function issueToken(user) {
  return jwt.sign({ sub: String(user.id) }, requiredSecret, { expiresIn: "30d" });
}

function normalizedEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function passwordIsValid(value) {
  return typeof value === "string" &&
    Buffer.byteLength(value, "utf8") >= 8 &&
    Buffer.byteLength(value, "utf8") <= 72;
}

function createUid() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

function authRequired(req, res, next) {
  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: "Sign in to continue." });
  }

  try {
    const claims = jwt.verify(match[1], requiredSecret);
    req.userId = Number(claims.sub);
    if (!Number.isSafeInteger(req.userId) || req.userId < 1) {
      return res.status(401).json({ error: "Session is invalid. Sign in again." });
    }
    return next();
  } catch {
    return res.status(401).json({ error: "Session expired. Sign in again." });
  }
}

async function adminRequired(req, res, next) {
  try {
    const user = await findUserById(req.userId);
    if (!user || !Boolean(user.is_admin)) {
      return res.status(403).json({ error: "System administrator access is required." });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

async function findUserById(id) {
  const [rows] = await pool.execute(
    "SELECT id, uid, google_id, email, password_hash, name, avatar_url, is_admin FROM users WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

async function insertUser({ googleId = null, email = null, passwordHash = null, name, avatarUrl = null }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const [result] = await pool.execute(
        "INSERT INTO users (uid, google_id, email, password_hash, name, avatar_url) VALUES (?, ?, ?, ?, ?, ?)",
        [createUid(), googleId, email, passwordHash, name, avatarUrl]
      );
      return await findUserById(result.insertId);
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY" && String(error.message).includes("uq_users_uid")) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Could not allocate a unique user ID after several attempts.");
}

function handleDuplicateEmail(error, res) {
  if (error.code === "ER_DUP_ENTRY" &&
      (String(error.message).includes("uq_users_email") || String(error.message).includes("email"))) {
    res.status(409).json({ error: "That email is already linked to another account." });
    return true;
  }
  return false;
}

app.get("/api/config", (req, res) => {
  res.json({ googleClientId });
});

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/auth/register", authLimiter, (req, res) => {
  res.status(403).json({ error: "Google sign-in is the only supported sign-up method." });
});

app.post("/api/auth/register", authLimiter, async (req, res, next) => {
  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  const email = normalizedEmail(req.body.email);
  const password = req.body.password;
  if (!name || name.length > 100 || !validEmail(email) || !passwordIsValid(password)) {
    return res.status(400).json({
      error: "Enter a name, valid email, and password between 8 and 72 UTF-8 bytes."
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    const user = await insertUser({ email, passwordHash: hash, name });
    return res.status(201).json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    if (handleDuplicateEmail(error, res)) return;
    return next(error);
  }
});

app.post("/api/auth/login", authLimiter, async (req, res, next) => {
  const email = normalizedEmail(req.body.email);
  const password = req.body.password;
  if (!validEmail(email) || typeof password !== "string" || password.length === 0) {
    return res.status(400).json({ error: "Enter a valid email and password." });
  }

  try {
    const [rows] = await pool.execute(
      "SELECT id, uid, google_id, email, password_hash, name, avatar_url, is_admin FROM users WHERE email = ? LIMIT 1",
      [email]
    );
    const user = rows[0];
    if (!user || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Email or password is incorrect." });
    }
    return res.json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/auth/google", authLimiter, async (req, res, next) => {
  if (!googleClientId) {
    return res.status(503).json({ error: "Google Sign-In is not configured. Set GOOGLE_CLIENT_ID in .env." });
  }
  const credential = req.body.credential;
  if (typeof credential !== "string" || credential.length > 8192) {
    return res.status(400).json({ error: "A valid Google credential is required." });
  }

  let verifiedGoogleId = "";
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: googleClientId });
    const profile = ticket.getPayload();
    if (!profile || typeof profile.sub !== "string" || !profile.sub ||
        typeof profile.email !== "string" || !validEmail(profile.email) ||
        profile.email_verified !== true) {
      return res.status(401).json({ error: "Google did not provide a verified email address." });
    }
    verifiedGoogleId = profile.sub;

    let [rows] = await pool.execute(
      "SELECT id, uid, google_id, email, password_hash, name, avatar_url, is_admin FROM users WHERE google_id = ? LIMIT 1",
      [profile.sub]
    );
    let user = rows[0];
    if (!user) {
      const email = normalizedEmail(profile.email);
      const [emailRows] = await pool.execute("SELECT id FROM users WHERE email = ? LIMIT 1", [email]);
      if (emailRows.length > 0) {
        return res.status(409).json({
          error: "This email already belongs to an email/password account. Sign in there to continue."
        });
      }
      user = await insertUser({
        googleId: profile.sub,
        email,
        name: (profile.name || email).slice(0, 100),
        avatarUrl: typeof profile.picture === "string" ? profile.picture.slice(0, 2048) : null
      });
    }

    return res.json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      if (verifiedGoogleId) {
        const [rows] = await pool.execute(
          "SELECT id, uid, google_id, email, password_hash, name, avatar_url, is_admin FROM users WHERE google_id = ? LIMIT 1",
          [verifiedGoogleId]
        );
        if (rows[0]) {
          return res.json({ token: issueToken(rows[0]), user: publicUser(rows[0]) });
        }
      }
      return res.status(409).json({ error: "This email or Google account is already linked." });
    }
    if (error.message && /token|audience|issuer|expired/i.test(error.message)) {
      return res.status(401).json({ error: "Google credential is invalid or expired." });
    }
    return next(error);
  }
});

app.post("/api/auth/google/code", authLimiter, async (req, res, next) => {
  if (!googleClientId || !googleClientSecret) {
    return res.status(503).json({
      error: "Google Sign-In is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env."
    });
  }

  const code = req.body.code;
  if (typeof code !== "string" || code.length > 4096) {
    return res.status(400).json({ error: "A valid Google authorization code is required." });
  }

  try {
    const codeClient = new OAuth2Client(
      googleClientId,
      googleClientSecret,
      "postmessage"
    );
    const { tokens } = await codeClient.getToken(code);
    if (!tokens.id_token) {
      return res.status(401).json({ error: "Google did not return an ID token." });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: googleClientId
    });
    const profile = ticket.getPayload();
    if (!profile || typeof profile.sub !== "string" || !profile.sub ||
        typeof profile.email !== "string" || !validEmail(profile.email) ||
        profile.email_verified !== true) {
      return res.status(401).json({ error: "Google did not provide a verified email address." });
    }

    let [rows] = await pool.execute(
      "SELECT id, uid, google_id, email, password_hash, name, avatar_url, is_admin FROM users WHERE google_id = ? LIMIT 1",
      [profile.sub]
    );
    let user = rows[0];
    if (!user) {
      const email = normalizedEmail(profile.email);
      const [emailRows] = await pool.execute("SELECT id FROM users WHERE email = ? LIMIT 1", [email]);
      if (emailRows.length > 0) {
        return res.status(409).json({
          error: "This email already belongs to an email/password account. Sign in there to continue."
        });
      }
      user = await insertUser({
        googleId: profile.sub,
        email,
        name: (profile.name || email).slice(0, 100),
        avatarUrl: typeof profile.picture === "string" ? profile.picture.slice(0, 2048) : null
      });
    }

    return res.json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    if (error.message && /invalid_grant|code|token/i.test(error.message)) {
      return res.status(401).json({ error: "Google authorization failed or expired. Please try again." });
    }
    return next(error);
  }
});

app.get("/api/auth/me", authRequired, async (req, res, next) => {
  try {
    const user = await findUserById(req.userId);
    if (!user) return res.status(401).json({ error: "Account no longer exists." });
    await pool.execute("INSERT IGNORE INTO player_stats (user_id) VALUES (?)", [req.userId]);
    const [statsRows] = await pool.execute(
      "SELECT wins, losses, matches_played FROM player_stats WHERE user_id = ? LIMIT 1",
      [req.userId]
    );
    return res.json({
      user: {
        ...publicUser(user),
        email_password_linked: Boolean(user.password_hash)
      },
      stats: statsRows[0]
    });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/profile/name", authRequired, authLimiter, async (req, res, next) => {
  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 100) {
    return res.status(400).json({ error: "Enter a display name between 1 and 100 characters." });
  }

  try {
    await pool.execute("UPDATE users SET name = ? WHERE id = ?", [name, req.userId]);
    const user = await findUserById(req.userId);
    if (!user) return res.status(401).json({ error: "Account no longer exists. Sign in again." });
    updateOnlineUserName(req.userId, name);
    return res.json({
      user: {
        ...publicUser(user),
        email_password_linked: Boolean(user.password_hash)
      }
    });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/admin/users", authRequired, adminRequired, async (req, res, next) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  try {
    const where = query
      ? "WHERE u.name LIKE ? OR u.email LIKE ? OR u.uid LIKE ?"
      : "";
    const params = query
      ? [`%${query}%`, `%${query}%`, `%${query}%`]
      : [];
    const [rows] = await pool.execute(
      "SELECT u.id, u.uid, u.name, u.email, u.avatar_url, u.is_admin, u.created_at, " +
      "COALESCE(s.wins, 0) AS wins, COALESCE(s.losses, 0) AS losses, " +
      "COALESCE(s.matches_played, 0) AS matches_played " +
      "FROM users u LEFT JOIN player_stats s ON s.user_id = u.id " +
      where +
      " ORDER BY u.created_at DESC, u.id DESC LIMIT 500",
      params
    );
    return res.json({ users: rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/admin/users/:userId", authRequired, adminRequired, async (req, res, next) => {
  const userId = Number(req.params.userId);
  if (!Number.isSafeInteger(userId) || userId < 1) {
    return res.status(400).json({ error: "Invalid user." });
  }
  try {
    await pool.execute("INSERT IGNORE INTO player_stats (user_id) VALUES (?)", [userId]);
    const [rows] = await pool.execute(
      "SELECT u.id, u.uid, u.name, u.email, u.avatar_url, u.is_admin, u.created_at, " +
      "s.wins, s.losses, s.matches_played " +
      "FROM users u LEFT JOIN player_stats s ON s.user_id = u.id " +
      "WHERE u.id = ? LIMIT 1",
      [userId]
    );
    if (!rows[0]) return res.status(404).json({ error: "User not found." });
    const user = rows[0];
    user.wins = Number(user.wins || 0);
    user.losses = Number(user.losses || 0);
    user.matches_played = Number(user.matches_played || 0);
    return res.json({ user });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/friends/search", authRequired, async (req, res, next) => {
  const uid = typeof req.query.uid === "string" ? req.query.uid.trim() : "";
  if (!/^\d{6}$/.test(uid)) {
    return res.status(400).json({ error: "Enter a valid 6-digit UID." });
  }
  try {
    const [rows] = await pool.execute(
      "SELECT id, uid, name, avatar_url FROM users WHERE uid = ? LIMIT 1",
      [uid]
    );
    if (!rows[0]) return res.status(404).json({ error: "No player found with that UID." });
    if (Number(rows[0].id) === req.userId) {
      return res.status(400).json({ error: "You cannot add yourself as a friend." });
    }
    return res.json({ player: rows[0] });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/friends/request", authRequired, authLimiter, async (req, res, next) => {
  const uid = typeof req.body.uid === "string" ? req.body.uid.trim() : "";
  if (!/^\d{6}$/.test(uid)) {
    return res.status(400).json({ error: "Enter a valid 6-digit UID." });
  }
  try {
    const [targetRows] = await pool.execute(
      "SELECT id, uid, name, avatar_url FROM users WHERE uid = ? LIMIT 1",
      [uid]
    );
    const target = targetRows[0];
    if (!target) return res.status(404).json({ error: "No player found with that UID." });
    if (Number(target.id) === req.userId) {
      return res.status(400).json({ error: "You cannot add yourself as a friend." });
    }

    const low = Math.min(req.userId, Number(target.id));
    const high = Math.max(req.userId, Number(target.id));
    const [friendRows] = await pool.execute(
      "SELECT id FROM friendships WHERE user1_id = ? AND user2_id = ? LIMIT 1",
      [low, high]
    );
    if (friendRows[0]) {
      return res.status(409).json({ error: "You are already friends with this player." });
    }

    const [requestRows] = await pool.execute(
      "SELECT id, status, requester_id, recipient_id FROM friend_requests " +
      "WHERE (requester_id = ? AND recipient_id = ?) OR (requester_id = ? AND recipient_id = ?) " +
      "ORDER BY id DESC LIMIT 1",
      [req.userId, target.id, target.id, req.userId]
    );
    const existing = requestRows[0];
    if (existing && existing.status === "pending") {
      if (Number(existing.requester_id) === req.userId) {
        return res.status(409).json({ error: "A friend request is already pending." });
      }
      return res.status(409).json({ error: "This player already sent you a request." });
    }

    if (existing) {
      await pool.execute(
        "UPDATE friend_requests SET requester_id = ?, recipient_id = ?, status = 'pending' WHERE id = ?",
        [req.userId, target.id, existing.id]
      );
    } else {
      await pool.execute(
        "INSERT INTO friend_requests (requester_id, recipient_id, status) VALUES (?, ?, 'pending')",
        [req.userId, target.id]
      );
    }
    return res.status(201).json({ message: "Friend request sent." });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/friends", authRequired, async (req, res, next) => {
  try {
    const [incoming] = await pool.execute(
      "SELECT fr.id, fr.created_at, u.id AS user_id, u.uid, u.name, u.avatar_url " +
      "FROM friend_requests fr JOIN users u ON u.id = fr.requester_id " +
      "WHERE fr.recipient_id = ? AND fr.status = 'pending' ORDER BY fr.created_at DESC",
      [req.userId]
    );
    const [outgoing] = await pool.execute(
      "SELECT fr.id, fr.created_at, u.id AS user_id, u.uid, u.name, u.avatar_url " +
      "FROM friend_requests fr JOIN users u ON u.id = fr.recipient_id " +
      "WHERE fr.requester_id = ? AND fr.status = 'pending' ORDER BY fr.created_at DESC",
      [req.userId]
    );
    const [friendRows] = await pool.execute(
      "SELECT u.id AS user_id, u.uid, u.name, u.avatar_url " +
      "FROM friendships f JOIN users u ON u.id = CASE " +
      "WHEN f.user1_id = ? THEN f.user2_id ELSE f.user1_id END " +
      "WHERE f.user1_id = ? OR f.user2_id = ? ORDER BY u.name",
      [req.userId, req.userId, req.userId]
    );
    return res.json({ incoming, outgoing, friends: friendRows });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/friends/requests/:requestId/accept", authRequired, async (req, res, next) => {
  const requestId = Number(req.params.requestId);
  if (!Number.isSafeInteger(requestId) || requestId < 1) {
    return res.status(400).json({ error: "Invalid friend request." });
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      "SELECT id, requester_id, recipient_id FROM friend_requests " +
      "WHERE id = ? AND recipient_id = ? AND status = 'pending' LIMIT 1",
      [requestId, req.userId]
    );
    if (!rows[0]) {
      await connection.rollback();
      return res.status(404).json({ error: "Friend request not found." });
    }
    const requesterId = Number(rows[0].requester_id);
    const low = Math.min(req.userId, requesterId);
    const high = Math.max(req.userId, requesterId);
    await connection.execute(
      "UPDATE friend_requests SET status = 'accepted' WHERE id = ?",
      [requestId]
    );
    await connection.execute(
      "INSERT IGNORE INTO friendships (user1_id, user2_id) VALUES (?, ?)",
      [low, high]
    );
    await connection.commit();
    return res.json({ message: "Friend request accepted." });
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
});

app.post("/api/friends/requests/:requestId/reject", authRequired, async (req, res, next) => {
  const requestId = Number(req.params.requestId);
  if (!Number.isSafeInteger(requestId) || requestId < 1) {
    return res.status(400).json({ error: "Invalid friend request." });
  }
  try {
    const [result] = await pool.execute(
      "UPDATE friend_requests SET status = 'rejected' " +
      "WHERE id = ? AND recipient_id = ? AND status = 'pending'",
      [requestId, req.userId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Friend request not found." });
    }
    return res.json({ message: "Friend request rejected." });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/auth/link-email", authRequired, authLimiter, async (req, res, next) => {
  const email = normalizedEmail(req.body.email);
  const password = req.body.password;
  const confirmPassword = req.body.confirmPassword;
  if (password !== confirmPassword) {
    return res.status(400).json({ error: "Passwords do not match." });
  }
  if (!validEmail(email) || !passwordIsValid(password)) {
    return res.status(400).json({ error: "Enter a valid email and password between 8 and 72 UTF-8 bytes." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const [result] = await pool.execute(
      "UPDATE users SET email = ?, password_hash = ? WHERE id = ?",
      [email, passwordHash, req.userId]
    );
    if (result.affectedRows === 0) {
      return res.status(401).json({ error: "Account no longer exists. Sign in again." });
    }
    const user = await findUserById(req.userId);
    return res.json({
      user: {
        ...publicUser(user),
        email_password_linked: true
      }
    });
  } catch (error) {
    if (handleDuplicateEmail(error, res)) return;
    return next(error);
  }
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/offline", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/online", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/account", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/profile", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/friends", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/privacy-policy", (req, res) => res.sendFile(path.join(__dirname, "privacy-policy.html")));
app.get("/terms-of-service", (req, res) => res.sendFile(path.join(__dirname, "terms-of-service.html")));
app.get("/logo.png", (req, res) => res.sendFile(path.join(__dirname, "logo.png")));
app.get("/bg-pattern.jpg", (req, res) => res.sendFile(path.join(__dirname, "bg-pattern.jpg")));
app.use("/assets", express.static(path.join(__dirname, "assets")));

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body must contain valid JSON." });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large." });
  }
  console.error(error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ error: "The server could not complete this request." });
});

async function start() {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  const statements = schema
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await pool.query(statement);
  }
  try {
    await pool.execute(
      "ALTER TABLE users ADD COLUMN is_admin TINYINT(1) NOT NULL DEFAULT 0"
    );
  } catch (error) {
    if (error.code !== "ER_DUP_FIELDNAME") throw error;
  }
  await pool.execute(
    "UPDATE users SET is_admin = 1 WHERE LOWER(email) = LOWER(?)",
    ["ah27042008@gmail.com"]
  );
  const [legacyUsers] = await pool.execute(
    "SELECT id FROM users WHERE uid NOT REGEXP '^[0-9]{6}$'"
  );
  for (const legacyUser of legacyUsers) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const uid = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      try {
        await pool.execute("UPDATE users SET uid = ? WHERE id = ?", [uid, legacyUser.id]);
        break;
      } catch (error) {
        if (error.code !== "ER_DUP_ENTRY") throw error;
      }
    }
  }
  await pool.query("SELECT 1");
  const httpServer = http.createServer(app);
  createOnlineServer(httpServer, pool, requiredSecret);
  httpServer.listen(port, () => {
    console.log(`M-carrom server listening on http://localhost:${port}`);
  });
}

start().catch((error) => {
  console.error("Could not start M-carrom. Check the MySQL connection and carrom database.", error);
  process.exitCode = 1;
});
