const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const nacl = require("tweetnacl");
const bs58 = require("bs58").default;

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_ROOMS = 200;
const ROOM_TTL_MS = 1000 * 60 * 60 * 6;
const CHALLENGE_TTL_MS = 1000 * 60 * 5;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

const rooms = new Map();
const sessions = new Map();
const challenges = new Map();

function shortWallet(address) {
  if (!address || address.length < 12) return address || "未知";
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function createSession(wallet) {
  const clientId = id();
  const token = id(32);
  const name = shortWallet(wallet);
  const session = { clientId, token, wallet, name, createdAt: Date.now() };
  sessions.set(token, session);
  return session;
}

function cleanupSessions() {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(token);
  }
  for (const [nonce, challenge] of challenges.entries()) {
    if (now - challenge.createdAt > CHALLENGE_TTL_MS) challenges.delete(nonce);
  }
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function makeChallenge(host) {
  // Sign-In With Solana requires an alphanumeric nonce, so use hex (not base64url).
  const nonce = crypto.randomBytes(16).toString("hex");
  challenges.set(nonce, { host, createdAt: Date.now() });
  return nonce;
}

function verifySolanaSignature(address, signedMessage, signature) {
  let publicKey;
  try {
    publicKey = bs58.decode(address);
  } catch {
    return false;
  }
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  return nacl.sign.detached.verify(signedMessage, signature, publicKey);
}

function verifyLoginMessage(host, address, nonce, rawText) {
  const text = rawText.replace(/\r\n/g, "\n");

  // Solana Sign-In standard message
  if (text.startsWith(`${host} wants you to sign in with your Solana account:`)) {
    const lines = text.split("\n");
    const domain = lines[0].replace(" wants you to sign in with your Solana account:", "").trim();
    const account = lines[1]?.trim();
    const nonceMatch = text.match(/Nonce:\s*(\S+)/);
    if (domain !== host) return false;
    if (account !== address) return false;
    if (!nonceMatch || nonceMatch[1] !== nonce) return false;
    return true;
  }

  // Fallback signMessage format
  const expected = `Dual Digits login request\nnonce: ${nonce}\nhost: ${host}`;
  if (text === expected) return true;

  return false;
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function id(size = 10) {
  return crypto.randomBytes(size).toString("base64url");
}

function roomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  return rooms.has(code) ? roomCode() : code;
}

function makePlayer(slot, playerCount = 4) {
  return {
    slot,
    team: playerCount === 2 ? slot : slot % 2,
    name: `玩家 ${slot + 1}`,
    connected: false,
    clientId: null,
    wallet: null,
    turnsTaken: 0,
    digits: [
      { value: 1, alive: true },
      { value: 1, alive: true }
    ]
  };
}

function makeRoom(code, playerCount = 4) {
  return {
    code,
    playerCount,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    phase: "lobby",
    turnStep: "sum",
    pendingSum: null,
    lastEvent: null,
    turn: 0,
    winnerTeam: null,
    players: [0, 1, 2, 3].map((slot) => makePlayer(slot, playerCount)),
    spectators: new Set(),
    sockets: new Map(),
    log: [
      { at: Date.now(), text: `房间已创建，等待 ${playerCount} 位玩家入座。` }
    ]
  };
}

function publicRoom(room, clientId = null) {
  return {
    code: room.code,
    playerCount: room.playerCount,
    phase: room.phase,
    turnStep: room.turnStep,
    pendingSum: room.pendingSum,
    lastEvent: room.lastEvent,
    turn: room.turn,
    winnerTeam: room.winnerTeam,
    players: activePlayers(room).map((player) => ({
      slot: player.slot,
      team: player.team,
      name: player.name,
      connected: player.connected,
      mine: player.clientId === clientId,
      occupied: Boolean(player.clientId),
      turnsTaken: player.turnsTaken,
      digits: player.digits
    })),
    log: room.log.slice(-80)
  };
}

function aliveDigits(player) {
  return player.digits
    .map((digit, digitIndex) => ({ ...digit, digitIndex }))
    .filter((digit) => digit.alive);
}

function isPlayerAlive(player) {
  return aliveDigits(player).length > 0;
}

function digitAt(room, ref) {
  if (!ref || !Number.isInteger(ref.player) || !Number.isInteger(ref.digit)) return null;
  const player = room.players[ref.player];
  if (!player) return null;
  const digit = player.digits[ref.digit];
  if (!digit) return null;
  return { player, digit, playerIndex: ref.player, digitIndex: ref.digit };
}

function normalizePair(player) {
  return aliveDigits(player).map((digit) => digit.value).sort((a, b) => a - b).join(",");
}

function isKillerPair(pair) {
  return ["5,6", "5,7", "5,8", "2,9"].includes(pair);
}

function pairKey(values) {
  return values.slice().sort((a, b) => a - b).join(",");
}

function activePlayers(room) {
  return room.players.slice(0, room.playerCount);
}

function legalAssistSource(actor, sourcePlayer, sourceDigit) {
  return sourceDigit.alive && sourcePlayer.slot !== actor.slot;
}

function legalTarget(targetDigit) {
  return targetDigit && targetDigit.alive;
}

function allowedSkillTypes(room, actor) {
  if (room.playerCount !== 4) return new Set(["none", "strike", "execute", "mutual"]);
  if (actor.turnsTaken === 0) return new Set(["none"]);
  if (actor.turnsTaken === 1) return new Set(["none"]);
  if (actor.turnsTaken === 2) return new Set(["none", "strike"]);
  return new Set(["none", "strike", "execute", "mutual"]);
}

function teammateOf(room, actor) {
  if (room.playerCount !== 4) return null;
  return activePlayers(room).find((player) => player.slot !== actor.slot && player.team === actor.team) || null;
}

function collaborativeKillerPair(room, actor, ownValue) {
  const teammate = teammateOf(room, actor);
  if (!teammate) return null;
  const ownAlive = aliveDigits(actor);
  const teammateAlive = aliveDigits(teammate);
  if (ownAlive.length !== 1 || teammateAlive.length !== 1) return null;
  const pair = pairKey([ownValue, teammateAlive[0].value]);
  return isKillerPair(pair)
    ? { pair, teammate: teammate.slot, teammateDigit: teammateAlive[0].digitIndex }
    : null;
}

function otherAliveDigitRefs(room, actor) {
  return activePlayers(room).flatMap((player) =>
    player.digits.map((digit, digitIndex) => ({ player, digit, ref: { player: player.slot, digit: digitIndex } }))
  ).filter((item) => item.player.slot !== actor.slot && item.digit.alive);
}

function hasAvailableSkill(room, actor, pending) {
  const allowed = allowedSkillTypes(room, actor);
  const attacker = digitAt(room, pending.destination);
  if (!attacker || !attacker.digit.alive) return false;
  const targets = otherAliveDigitRefs(room, actor);
  if (allowed.has("execute") && pending.killerFresh && targets.length > 0) return true;
  if (attacker.digit.value >= 5) {
    if (allowed.has("strike") && targets.some((target) => target.digit.value < attacker.digit.value)) return true;
    if (allowed.has("mutual") && targets.some((target) => target.digit.value === attacker.digit.value)) return true;
  }
  return false;
}

function makeEvent(type, refs = {}, text = "") {
  return {
    id: id(6),
    at: Date.now(),
    type,
    refs,
    text
  };
}

function nextLivingTurn(room, start) {
  for (let offset = 1; offset <= room.playerCount; offset += 1) {
    const index = (start + offset) % room.playerCount;
    if (isPlayerAlive(room.players[index])) return index;
  }
  return start;
}

function checkWinner(room) {
  const team0Alive = activePlayers(room).some((player) => player.team === 0 && isPlayerAlive(player));
  const team1Alive = activePlayers(room).some((player) => player.team === 1 && isPlayerAlive(player));
  if (!team0Alive || !team1Alive) {
    room.phase = "ended";
    room.winnerTeam = team0Alive ? 0 : 1;
    const text = `战斗结束，${teamName(room.winnerTeam)} 获胜。`;
    room.lastEvent = makeEvent("gameEnd", { team: room.winnerTeam }, text);
    room.log.unshift({ at: Date.now(), text });
    return true;
  }
  return false;
}

function teamName(team) {
  return team === 0 ? "曜石队" : "流光队";
}

function playerLabel(player) {
  return `${player.name} (${teamName(player.team)})`;
}

function clampName(name) {
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  return clean.slice(0, 16) || "未命名";
}

function leaveSeat(room, clientId) {
  const player = room.players.find((item) => item.clientId === clientId);
  if (!player) throw new Error("你当前没有入座。");
  if (room.phase !== "lobby") throw new Error("游戏开始后不能离座。");
  const name = player.name;
  player.clientId = null;
  player.connected = false;
  player.wallet = null;
  player.name = `玩家 ${player.slot + 1}`;
  player.turnsTaken = 0;
  player.digits = [
    { value: 1, alive: true },
    { value: 1, alive: true }
  ];
  room.log.unshift({ at: Date.now(), text: `${name} 离开了 ${player.slot + 1} 号位。` });
  room.updatedAt = Date.now();
}

// A wallet owns its seat. When the same wallet reconnects (a brand-new session
// with a new clientId, e.g. after closing the tab), rebind its seat to the new
// session so the player can keep playing. Prefer a disconnected seat so two
// tabs sharing one wallet (self-play) each reclaim the right seat.
function reclaimSeat(room, wallet, clientId) {
  if (!wallet) return null;
  const owned = room.players.filter((player) => player.wallet === wallet);
  if (owned.length === 0) return null;
  // A seat is reclaimable when no live socket currently controls it. Using the
  // socket map (not just the connected flag) is robust against a stale flag if
  // the old socket's close has not been processed yet.
  const hasLiveSocket = (player) => Boolean(player.clientId) && room.sockets.has(player.clientId);
  const seat =
    owned.find((player) => player.clientId === clientId) ||
    owned.find((player) => !hasLiveSocket(player)) ||
    null;
  if (!seat) return null;
  seat.clientId = clientId;
  seat.connected = true;
  return seat;
}

function startRoom(room) {
  if (room.phase !== "lobby") throw new Error("游戏已经开始。");
  if (activePlayers(room).some((player) => !player.clientId)) throw new Error(`需要 ${room.playerCount} 位玩家全部入座。`);
  room.phase = "playing";
  room.turnStep = "sum";
  room.pendingSum = null;
  room.turn = 0;
  room.winnerTeam = null;
  activePlayers(room).forEach((player, index) => {
    player.digits = [
      { value: 1, alive: true },
      { value: 1, alive: true }
    ];
    player.team = room.playerCount === 2 ? index : index % 2;
    player.turnsTaken = 0;
  });
  const text = `游戏开始。玩家按 1 到 ${room.playerCount} 号位轮流行动。`;
  room.lastEvent = makeEvent("gameStart", {}, text);
  room.log.unshift({ at: Date.now(), text });
}

function resetRoom(room) {
  room.phase = "lobby";
  room.turnStep = "sum";
  room.pendingSum = null;
  room.lastEvent = makeEvent("reset", {}, "房间已重置，可重新开始。");
  room.turn = 0;
  room.winnerTeam = null;
  room.players.forEach((player, index) => {
    player.team = room.playerCount === 2 ? index : index % 2;
    player.turnsTaken = 0;
    player.digits = [
      { value: 1, alive: true },
      { value: 1, alive: true }
    ];
  });
  room.log.unshift({ at: Date.now(), text: "房间已重置，可重新开始。" });
}

function assertTurnOwner(room, clientId) {
  if (room.phase !== "playing") throw new Error("游戏尚未开始。");
  const actor = room.players[room.turn];
  if (actor.clientId !== clientId) throw new Error("还没轮到你。");
  if (!isPlayerAlive(actor)) throw new Error("当前玩家已无存活数字。");
  return actor;
}

function confirmSum(room, clientId, payload) {
  const actor = assertTurnOwner(room, clientId);
  if (room.turnStep !== "sum") throw new Error("本回合已经完成求和。");

  const destination = digitAt(room, payload.destination);
  const source = digitAt(room, payload.source);
  if (!destination || !source) throw new Error("请选择有效数字。");
  if (destination.playerIndex !== actor.slot) throw new Error("只能改变自己的数字。");
  if (!destination.digit.alive || !source.digit.alive) throw new Error("阵亡数字不能参与求和。");
  if (source.playerIndex === destination.playerIndex && source.digitIndex === destination.digitIndex) {
    throw new Error("加数必须是另一个存活数字。");
  }
  if (source.playerIndex >= room.playerCount) throw new Error("不能使用未启用座位的数字。");
  if (!legalAssistSource(actor, source.player, source.digit)) {
    throw new Error("求和加数只能使用其他玩家的存活数字。");
  }

  const beforePair = normalizePair(actor);
  const oldValue = destination.digit.value;
  const sourceValue = source.digit.value;
  const nextValue = oldValue + source.digit.value;
  destination.digit.value = nextValue > 10 ? nextValue - 10 : nextValue;
  const afterPair = normalizePair(actor);
  const personalKillerFresh = !isKillerPair(beforePair) && isKillerPair(afterPair);
  const collaborativeKiller = collaborativeKillerPair(room, actor, destination.digit.value);
  const killerFresh = personalKillerFresh || Boolean(collaborativeKiller);
  const sumSnapshot = room.players.map((player) => player.digits.map((digit) => ({ ...digit })));
  const text = `${playerLabel(actor)} 将 ${oldValue} 与 ${sourceValue} 求和，得到 ${destination.digit.value}。`;

  room.turnStep = "skill";
  room.pendingSum = {
    actor: actor.slot,
    destination: { player: destination.playerIndex, digit: destination.digitIndex },
    source: { player: source.playerIndex, digit: source.digitIndex },
    beforePair,
    afterPair,
    killerFresh,
    personalKillerFresh,
    collaborativeKiller,
    value: destination.digit.value,
    snapshot: sumSnapshot
  };
  room.lastEvent = makeEvent("sum", {
    actor: actor.slot,
    destination: room.pendingSum.destination,
    source: room.pendingSum.source
  }, text);
  room.log.unshift({ at: Date.now(), text });
  room.updatedAt = Date.now();
  if (!hasAvailableSkill(room, actor, room.pendingSum)) {
    finishSkill(room, clientId, { skill: { type: "none" }, automatic: true });
  }
}

function finishSkill(room, clientId, payload) {
  const actor = assertTurnOwner(room, clientId);
  if (room.turnStep !== "skill" || !room.pendingSum) throw new Error("请先确认求和。");
  const pending = room.pendingSum;
  const attacker = digitAt(room, pending.destination);
  if (!attacker || attacker.playerIndex !== actor.slot || !attacker.digit.alive) {
    throw new Error("本回合求和数字已经不可用。");
  }

  const skill = payload.skill || { type: "none" };
  if (!allowedSkillTypes(room, actor).has(skill.type)) {
    throw new Error("当前轮次不能发动这个技能。");
  }
  let text = "";
  let eventType = "skip";
  let eventRefs = { actor: actor.slot, attacker: pending.destination };
  if (skill.type === "none") {
    text = payload.automatic
      ? `${playerLabel(actor)} 没有可发动的技能，自动跳过。`
      : `${playerLabel(actor)} 没有发动技能。`;
  } else if (skill.type === "strike") {
    const target = digitAt(room, skill.target);
    if (!target) throw new Error("普通攻击目标无效。");
    if (!legalTarget(attacker.digit) || !legalTarget(target.digit)) throw new Error("普通攻击目标无效。");
    if (attacker.digit.value < 5) throw new Error("普通攻击需要使用不小于 5 的数字。");
    if (target.playerIndex >= room.playerCount) throw new Error("不能攻击未启用座位的数字。");
    if (target.playerIndex === actor.slot) throw new Error("不能普通攻击自己的数字。");
    if (target.digit.value >= attacker.digit.value) throw new Error("普通攻击只能攻击比自己小的数字。");
    const damage = attacker.digit.value === 10 ? 2 : 1;
    target.digit.value -= damage;
    if (target.digit.value <= 0) target.digit.alive = false;
    if (attacker.digit.value === 10 && attacker.digit.alive) attacker.digit.value = 9;
    text = `${playerLabel(actor)} 普通攻击 ${target.player.name} 的 ${skill.target.digit + 1} 号数字，造成 ${damage} 点伤害。`;
    eventType = target.digit.alive ? "strike" : "death";
    eventRefs = { ...eventRefs, target: skill.target, damage };
  } else if (skill.type === "execute") {
    const target = digitAt(room, skill.target);
    if (!pending.killerFresh) throw new Error("必杀需要本回合求和后立刻形成指定组合。");
    if (!legalTarget(target?.digit)) throw new Error("必杀目标无效。");
    if (target.playerIndex >= room.playerCount) throw new Error("不能必杀未启用座位的数字。");
    if (target.playerIndex === actor.slot) throw new Error("不能必杀自己的数字。");
    target.digit.alive = false;
    target.digit.value = 0;
    text = `${playerLabel(actor)} 发动必杀，令 ${target.player.name} 的 ${skill.target.digit + 1} 号数字阵亡。`;
    eventType = "execute";
    eventRefs = { ...eventRefs, target: skill.target };
  } else if (skill.type === "mutual") {
    const target = digitAt(room, skill.target);
    if (!target) throw new Error("同归于尽目标无效。");
    const snapshotAttacker = pending.snapshot[attacker.playerIndex]?.[attacker.digitIndex];
    const snapshotTarget = pending.snapshot[target.playerIndex]?.[target.digitIndex];
    if (!snapshotAttacker?.alive || !snapshotTarget?.alive) throw new Error("同归于尽目标无效。");
    if (snapshotAttacker.value < 5) throw new Error("同归于尽需要使用不小于 5 的数字。");
    if (target.playerIndex >= room.playerCount) throw new Error("不能选择未启用座位的数字。");
    if (target.playerIndex === actor.slot) throw new Error("不能与自己的数字同归于尽。");
    if (snapshotAttacker.value !== snapshotTarget.value) throw new Error("同归于尽需要双方数值相同。");
    attacker.digit.alive = false;
    attacker.digit.value = 0;
    target.digit.alive = false;
    target.digit.value = 0;
    text = `${playerLabel(actor)} 与 ${target.player.name} 的 ${skill.target.digit + 1} 号数字同归于尽。`;
    eventType = "mutual";
    eventRefs = { ...eventRefs, target: skill.target };
  } else {
    throw new Error("未知技能。");
  }

  room.log.unshift({ at: Date.now(), text });
  room.lastEvent = makeEvent(eventType, eventRefs, text);
  room.pendingSum = null;
  room.turnStep = "sum";
  actor.turnsTaken += 1;
  if (!checkWinner(room)) room.turn = nextLivingTurn(room, room.turn);
  room.updatedAt = Date.now();
}

function send(ws, type, payload) {
  if (!ws.destroyed && ws.writable) ws.send(JSON.stringify({ type, payload }));
}

function broadcast(room) {
  for (const [clientId, ws] of room.sockets.entries()) {
    send(ws, "room", publicRoom(room, clientId));
  }
}

function sendError(ws, message) {
  send(ws, "error", { message });
}

function cleanupRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (room.sockets.size === 0 && now - room.updatedAt > ROOM_TTL_MS) rooms.delete(code);
  }
  while (rooms.size > MAX_ROOMS) {
    const oldest = [...rooms.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (!oldest) break;
    rooms.delete(oldest.code);
  }
}

async function handleHttp(req, res) {
  cleanupSessions();

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);
  const host = req.headers.host || url.host;

  if (pathname === "/api/auth/challenge" && req.method === "GET") {
    const nonce = makeChallenge(host);
    return sendJson(res, 200, { nonce });
  }

  if (pathname === "/api/auth/verify" && req.method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const address = String(body.address || "").trim();
      const nonce = String(body.nonce || "").trim();
      const signedMessage = body.signedMessage ? Buffer.from(String(body.signedMessage), "base64") : null;
      const signature = body.signature ? Buffer.from(String(body.signature), "base64") : null;

      const challenge = challenges.get(nonce);
      if (!challenge || challenge.host !== host) {
        return sendJson(res, 401, { success: false, error: "登录请求已过期，请重试。" });
      }

      if (!address || !signedMessage || !signature) {
        return sendJson(res, 400, { success: false, error: "缺少登录参数。" });
      }

      const messageText = signedMessage.toString("utf8");
      if (!verifyLoginMessage(host, address, nonce, messageText)) {
        return sendJson(res, 401, { success: false, error: "签名消息校验失败。" });
      }

      if (!verifySolanaSignature(address, signedMessage, signature)) {
        return sendJson(res, 401, { success: false, error: "钱包签名验证失败。" });
      }

      challenges.delete(nonce);
      const session = createSession(address);
      return sendJson(res, 200, {
        success: true,
        clientId: session.clientId,
        token: session.token,
        wallet: session.wallet,
        name: session.name
      });
    } catch (error) {
      return sendJson(res, 400, { success: false, error: error.message || "登录失败。" });
    }
  }

  let filePath = pathname;
  if (filePath === "/") filePath = "/index.html";
  const resolvedPath = path.normalize(path.join(PUBLIC_DIR, filePath));
  if (!resolvedPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(resolvedPath, (error, data) => {
    if (error) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const ext = path.extname(resolvedPath);
    res.writeHead(200, { "content-type": mimeTypes[ext] || "application/octet-stream" });
    res.end(data);
  });
}

function frame(data) {
  const payload = Buffer.from(data);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function parseFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const opcode = byte1 & 0x0f;
    const masked = Boolean(byte2 & 0x80);
    let length = byte2 & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLength = masked ? 4 : 0;
    if (cursor + maskLength + length > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLength;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    cursor += length;
    offset = cursor;
    if (opcode === 0x8) messages.push({ close: true });
    if (opcode === 0x1) messages.push({ text: payload.toString("utf8") });
  }
  return { messages, rest: buffer.subarray(offset) };
}

function attachSocketHelpers(socket) {
  socket.send = (data) => socket.write(frame(data));
}

function handleWs(socket, req) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n")
  );
  attachSocketHelpers(socket);

  let clientId = null;
  let client = null;
  let room = null;
  let buffer = Buffer.alloc(0);

  const leave = () => {
    if (!room) return;
    // On refresh the reloaded page may reconnect before this socket's close
    // fires. Only tear down if this socket is still the active one for the
    // client, otherwise we would kick the freshly reconnected tab.
    if (room.sockets.get(clientId) === socket) {
      room.sockets.delete(clientId);
      for (const player of room.players) {
        if (player.clientId === clientId) {
          player.connected = false;
          room.log.unshift({ at: Date.now(), text: `${player.name} 暂时离线。` });
        }
      }
      room.updatedAt = Date.now();
      broadcast(room);
    }
    room = null;
  };

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    const parsed = parseFrames(buffer);
    buffer = parsed.rest;
    for (const message of parsed.messages) {
      if (message.close) {
        socket.end();
        return;
      }
      try {
        const { type, payload = {} } = JSON.parse(message.text);
        if (type === "identify") {
          if (clientId) throw new Error("已经认证。");
          const token = String(payload.token || "").trim();
          client = sessions.get(token);
          if (!client) {
            sendError(socket, "会话已失效，请重新登录。");
            socket.end();
            return;
          }
          clientId = client.clientId;

          let foundRoom = null;
          for (const r of rooms.values()) {
            if (r.players.some((p) => p.wallet === client.wallet)) {
              foundRoom = r;
              break;
            }
          }
          if (foundRoom) {
            room = foundRoom;
            reclaimSeat(room, client.wallet, clientId);
            room.sockets.set(clientId, socket);
            room.updatedAt = Date.now();
            send(socket, "session", { clientId, code: room.code, wallet: client.wallet, name: client.name });
            broadcast(room);
          } else {
            send(socket, "session", { clientId, wallet: client.wallet, name: client.name });
          }
          continue;
        }

        if (!clientId) throw new Error("请先使用钱包登录。");

        if (type === "create") {
          cleanupRooms();
          const code = roomCode();
          const playerCount = Number(payload.playerCount) === 2 ? 2 : 4;
          room = makeRoom(code, playerCount);
          rooms.set(code, room);
          room.sockets.set(clientId, socket);
          send(socket, "session", { clientId, code, wallet: client.wallet, name: client.name });
          broadcast(room);
        } else if (type === "join") {
          const code = String(payload.code || "").trim().toUpperCase();
          room = rooms.get(code);
          if (!room) throw new Error("房间不存在。");
          reclaimSeat(room, client.wallet, clientId);
          room.sockets.set(clientId, socket);
          room.updatedAt = Date.now();
          send(socket, "session", { clientId, code, wallet: client.wallet, name: client.name });
          broadcast(room);
        } else if (type === "sit") {
          if (!room) throw new Error("请先创建或加入房间。");
          const slot = Number(payload.slot);
          const player = room.players[slot];
          if (!player) throw new Error("座位不存在。");
          if (slot >= room.playerCount) throw new Error("这个座位未在当前模式启用。");
          if (player.clientId && player.clientId !== clientId && player.connected) throw new Error("这个座位已经有人了。");
          if (player.wallet && player.wallet !== client.wallet && player.clientId && player.clientId !== clientId) {
            throw new Error("这个座位属于其他钱包。");
          }
          const current = room.players.find((item) => item.clientId === clientId);
          if (current && current !== player) {
            current.clientId = null;
            current.connected = false;
            current.wallet = null;
          }
          player.clientId = clientId;
          player.connected = true;
          player.wallet = client.wallet;
          player.name = clampName(payload.name || client.name || player.name);
          room.log.unshift({ at: Date.now(), text: `${player.name} 坐上了 ${slot + 1} 号位。` });
          broadcast(room);
        } else if (type === "stand") {
          if (!room) throw new Error("请先加入房间。");
          leaveSeat(room, clientId);
          broadcast(room);
        } else if (type === "rename") {
          if (!room) throw new Error("请先加入房间。");
          const seated = room.players.find((item) => item.clientId === clientId);
          if (!seated) throw new Error("旁观者不能改玩家名。");
          const newName = clampName(payload.name);
          client.name = newName;
          for (const player of room.players) {
            if (player.clientId === clientId) player.name = newName;
          }
          broadcast(room);
        } else if (type === "start") {
          if (!room) throw new Error("请先加入房间。");
          startRoom(room);
          broadcast(room);
        } else if (type === "reset") {
          if (!room) throw new Error("请先加入房间。");
          resetRoom(room);
          broadcast(room);
        } else if (type === "move") {
          if (!room) throw new Error("请先加入房间。");
          confirmSum(room, clientId, payload);
          if (room.turnStep === "skill") finishSkill(room, clientId, payload);
          broadcast(room);
        } else if (type === "confirmSum") {
          if (!room) throw new Error("请先加入房间。");
          confirmSum(room, clientId, payload);
          broadcast(room);
        } else if (type === "finishSkill") {
          if (!room) throw new Error("请先加入房间。");
          finishSkill(room, clientId, payload);
          broadcast(room);
        }
      } catch (error) {
        sendError(socket, error.message || "操作失败。");
      }
    }
  });

  socket.on("close", leave);
  socket.on("end", leave);
  socket.on("error", leave);
}

// Serve over HTTPS when TLS_CERT/TLS_KEY are provided (e.g. a self-signed cert),
// otherwise plain HTTP. Phantom and other wallets only work in a secure context
// (https:// or localhost), so remote IP access needs TLS.
const tlsEnabled = Boolean(process.env.TLS_CERT && process.env.TLS_KEY);
const server = tlsEnabled
  ? https.createServer(
      {
        cert: fs.readFileSync(process.env.TLS_CERT),
        key: fs.readFileSync(process.env.TLS_KEY)
      },
      handleHttp
    )
  : http.createServer(handleHttp);

server.on("upgrade", (req, socket) => {
  if (req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }
  handleWs(socket, req);
});

if (require.main === module) {
  server.listen(PORT, () => {
    const scheme = tlsEnabled ? "https" : "http";
    console.log(`Dual Digits is running at ${scheme}://localhost:${PORT}`);
  });
}

if (process.env.NODE_ENV === "test") {
  module.exports = {
    makeRoom,
    collaborativeKillerPair,
    allowedSkillTypes
  };
}
