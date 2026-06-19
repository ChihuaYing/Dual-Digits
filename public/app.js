const app = document.querySelector("#app");

// Identity (token + clientId) lives in sessionStorage, not localStorage, so that
// each browser tab is an independent player that still survives a page refresh.
// localStorage is shared across all tabs of the same browser, which would force
// two tabs to share one identity and break playing against yourself.
function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem("dual-digits-session") || "null");
  } catch {
    return null;
  }
}

function saveSession(session) {
  sessionStorage.setItem("dual-digits-session", JSON.stringify(session));
}

function clearSession() {
  sessionStorage.removeItem("dual-digits-session");
}

const state = {
  ws: null,
  room: null,
  session: loadSession(),
  wallet: null,
  name: localStorage.getItem("dual-digits-name") || "",
  playerCount: Number(localStorage.getItem("dual-digits-player-count") || "4"),
  authenticated: false,
  authLoading: false,
  authError: "",
  toast: "",
  formCode: "",
  seenEventId: null,
  effect: null,
  showRules: false,
  selection: {
    destination: null,
    source: null,
    skillType: "none",
    attacker: null,
    target: null
  }
};

function connect() {
  if (!state.session?.token || state.ws) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  state.ws = new WebSocket(`${protocol}//${location.host}`);
  state.ws.addEventListener("open", () => {
    send("identify", { token: state.session.token });
    render();
  });
  state.ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "session") {
      state.session = { ...state.session, ...message.payload };
      state.wallet = message.payload.wallet;
      state.authenticated = true;
      state.authError = "";
      if (!state.name && message.payload.name) {
        state.name = message.payload.name;
        localStorage.setItem("dual-digits-name", state.name);
      }
      saveSession(state.session);
    }
    if (message.type === "room") {
      state.room = message.payload;
      state.formCode = message.payload.code;
      consumeEvent(message.payload.lastEvent);
      sanitizeSelection();
    }
    if (message.type === "error") {
      showToast(message.payload.message);
      if (
        message.payload.message.includes("登录") ||
        message.payload.message.includes("会话") ||
        message.payload.message.includes("钱包")
      ) {
        state.authError = message.payload.message;
        logout(false);
        return;
      }
    }
    render();
  });
  state.ws.addEventListener("close", () => {
    state.ws = null;
    state.authenticated = false;
    if (state.session?.token) setTimeout(connect, 1000);
    render();
  });
}

function send(type, payload = {}) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast("连接尚未建立。");
    return;
  }
  state.ws.send(JSON.stringify({ type, payload }));
}

function showToast(text) {
  state.toast = text;
  render();
  setTimeout(() => {
    if (state.toast === text) {
      state.toast = "";
      render();
    }
  }, 2600);
}

function getPhantom() {
  const solana = window?.phantom?.solana || window?.solana;
  return solana?.isPhantom ? solana : null;
}

function bytesToBase64(bytes) {
  const binary = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(binary);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function bytesToBase58(bytes) {
  const arr = Array.from(bytes);
  let zeros = 0;
  while (zeros < arr.length && arr[zeros] === 0) zeros += 1;
  const digits = [0];
  for (let i = zeros; i < arr.length; i += 1) {
    let carry = arr[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let result = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) result += BASE58_ALPHABET[digits[i]];
  return result;
}

// Phantom's injected provider and the wallet-standard return different shapes,
// so probe every place the address might live and normalize it to base58.
function resolveWalletAddress(output, solana) {
  const candidates = [
    output?.account?.address,
    output?.address,
    output?.publicKey,
    output?.account?.publicKey,
    solana?.publicKey
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === "string") return candidate;
    if (typeof candidate.toBase58 === "function") return candidate.toBase58();
    if (candidate instanceof Uint8Array || Array.isArray(candidate)) return bytesToBase58(candidate);
    if (typeof candidate.toString === "function") {
      const text = candidate.toString();
      if (text && text !== "[object Object]") return text;
    }
  }
  return null;
}

function logout(reload = true) {
  clearSession();
  state.session = null;
  state.wallet = null;
  state.authenticated = false;
  state.room = null;
  state.authError = "";
  if (state.ws) {
    state.ws.close();
    state.ws = null;
  }
  if (reload) location.reload();
  else render();
}

async function loginWithPhantom() {
  const solana = getPhantom();
  if (!solana) {
    state.authError = "未检测到 Phantom 钱包，请先安装。";
    render();
    return;
  }
  state.authLoading = true;
  state.authError = "";
  render();
  try {
    const challengeRes = await fetch("/api/auth/challenge");
    if (!challengeRes.ok) throw new Error("获取登录挑战失败。");
    const { nonce } = await challengeRes.json();

    let address;
    let signedMessage;
    let signature;

    if (typeof solana.signIn === "function") {
      const output = await solana.signIn({
        domain: location.host,
        // SIWS requires an ASCII statement; non-ASCII text makes Phantom reject the request.
        statement: "Sign in to Dual Digits",
        nonce
      });
      address = resolveWalletAddress(output, solana);
      if (!address) {
        throw new Error(`无法获取钱包地址。返回字段：${Object.keys(output || {}).join(", ") || "空"}`);
      }
      signedMessage = bytesToBase64(output.signedMessage);
      signature = bytesToBase64(output.signature);
    } else {
      const connection = await solana.connect({ onlyIfTrusted: false });
      address = resolveWalletAddress(connection, solana);
      if (!address) throw new Error("无法获取钱包地址。");
      const message = new TextEncoder().encode(
        `Dual Digits login request\nnonce: ${nonce}\nhost: ${location.host}`
      );
      const signed = await solana.signMessage(message, "utf8");
      signedMessage = bytesToBase64(message);
      signature = bytesToBase64(signed.signature);
    }

    const verifyRes = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, signedMessage, signature, nonce })
    });
    const data = await verifyRes.json();
    if (!data.success) throw new Error(data.error || "登录验证失败。");

    state.session = {
      clientId: data.clientId,
      token: data.token,
      wallet: data.wallet,
      name: data.name
    };
    state.wallet = data.wallet;
    if (!state.name) {
      state.name = data.name;
      localStorage.setItem("dual-digits-name", state.name);
    }
    saveSession(state.session);
    state.authLoading = false;
    state.authError = "";
    connect();
    render();
  } catch (error) {
    state.authLoading = false;
    state.authError = error.message || "登录失败。";
    render();
  }
}

function teamName(team, playerCount = state.room?.playerCount || state.playerCount) {
  if (playerCount === 2) return team === 0 ? "玩家一" : "玩家二";
  return team === 0 ? "曜石队" : "流光队";
}

function activePlayers(room) {
  return room.players.slice(0, room.playerCount);
}

function myPlayer() {
  return state.room?.players.find((player) => player.mine);
}

function currentPlayer() {
  return state.room?.players[state.room.turn];
}

function isMyTurn() {
  const me = myPlayer();
  return state.room?.phase === "playing" && me && state.room.turn === me.slot;
}

function isSumStep() {
  return isMyTurn() && state.room?.turnStep === "sum";
}

function isSkillStep() {
  return isMyTurn() && state.room?.turnStep === "skill";
}

function alive(digit) {
  return digit && digit.alive;
}

function getDigit(ref) {
  if (!state.room || !ref) return null;
  const player = state.room.players[ref.player];
  const digit = player?.digits[ref.digit];
  return player && digit ? { player, digit } : null;
}

function sameRef(a, b) {
  return a && b && a.player === b.player && a.digit === b.digit;
}

function labelDigit(ref) {
  const item = getDigit(ref);
  if (!item) return "未选择";
  return `${item.player.name} #${ref.digit + 1} (${item.digit.alive ? item.digit.value : "阵亡"})`;
}

function sumPreview() {
  const destination = getDigit(state.selection.destination);
  const source = getDigit(state.selection.source);
  if (!destination || !source) return null;
  const raw = destination.digit.value + source.digit.value;
  return raw > 10 ? raw - 10 : raw;
}

function pairAfterSum() {
  const me = myPlayer();
  if (!me || state.selection.destination === null || sumPreview() === null) return "";
  return me.digits
    .map((digit, index) => (index === state.selection.destination.digit ? sumPreview() : digit.value))
    .filter((_, index) => me.digits[index].alive)
    .sort((a, b) => a - b)
    .join(",");
}

function pairKey(values) {
  return values.slice().sort((a, b) => a - b).join(",");
}

function pairBeforeSum() {
  const me = myPlayer();
  if (!me) return "";
  return me.digits
    .filter((digit) => digit.alive)
    .map((digit) => digit.value)
    .sort((a, b) => a - b)
    .join(",");
}

function killerFresh() {
  if (state.room?.turnStep === "skill") return Boolean(state.room.pendingSum?.killerFresh);
  const combos = new Set(["5,6", "5,7", "5,8", "2,9"]);
  return (!combos.has(pairBeforeSum()) && combos.has(pairAfterSum())) || Boolean(collaborativeKillerPreview());
}

function collaborativeKillerPreview() {
  const me = myPlayer();
  const value = sumPreview();
  if (!state.room || state.room.playerCount !== 4 || !me || value === null) return null;
  const teammate = activePlayers(state.room).find((player) => player.slot !== me.slot && player.team === me.team);
  if (!teammate) return null;
  const ownAlive = me.digits.filter((digit) => digit.alive);
  const teammateAlive = teammate.digits.filter((digit) => digit.alive);
  if (ownAlive.length !== 1 || teammateAlive.length !== 1) return null;
  const pair = pairKey([value, teammateAlive[0].value]);
  return new Set(["5,6", "5,7", "5,8", "2,9"]).has(pair) ? pair : null;
}

function snapshotValue(ref) {
  if (!ref) return null;
  const item = getDigit(ref);
  if (!item || !item.digit.alive) return null;
  if (sameRef(ref, state.selection.destination)) return sumPreview();
  return item.digit.value;
}

function pendingAttackerRef() {
  return state.room?.pendingSum?.destination || null;
}

function pendingAttackerValue() {
  const ref = pendingAttackerRef();
  const item = getDigit(ref);
  return item?.digit?.alive ? item.digit.value : null;
}

function otherAliveDigits() {
  const me = myPlayer();
  if (!state.room || !me) return [];
  return activePlayers(state.room).flatMap((player) =>
    player.digits.map((digit, digitIndex) => ({ ref: { player: player.slot, digit: digitIndex }, player, digit }))
  ).filter((item) => item.player.slot !== me.slot && item.digit.alive);
}

function skillBlockedByRound(type) {
  const me = myPlayer();
  if (type === "none" || !state.room || !me || state.room.playerCount !== 4) return false;
  if (me.turnsTaken === 0) return true;
  if (me.turnsTaken === 1) return true;
  if (me.turnsTaken === 2 && (type === "execute" || type === "mutual")) return true;
  return false;
}

function canPickDestination(ref) {
  const me = myPlayer();
  return isSumStep() && me && ref.player === me.slot && alive(me.digits[ref.digit]);
}

function canPickSource(ref) {
  const me = myPlayer();
  const item = getDigit(ref);
  if (!isSumStep() || !me || !item || !alive(item.digit)) return false;
  if (sameRef(ref, state.selection.destination)) return false;
  return item.player.slot !== me.slot && item.player.slot < state.room.playerCount;
}

function canPickAttacker(ref) {
  return isSkillStep() && sameRef(ref, pendingAttackerRef());
}

function canPickTarget(ref) {
  if (!isSkillStep()) return false;
  const me = myPlayer();
  const item = getDigit(ref);
  if (!me || !item || !alive(item.digit) || ref.player === me.slot) return false;
  if (state.selection.skillType === "execute") return killerFresh();
  const attackerValue = pendingAttackerValue();
  if (attackerValue === null || attackerValue < 5) return false;
  if (state.selection.skillType === "strike") return item.digit.value < attackerValue;
  if (state.selection.skillType === "mutual") return item.digit.value === attackerValue;
  return false;
}

function hasStrikeTarget() {
  const value = pendingAttackerValue();
  return value !== null && value >= 5 && otherAliveDigits().some((item) => item.digit.value < value);
}

function hasMutualTarget() {
  const value = pendingAttackerValue();
  return value !== null && value >= 5 && otherAliveDigits().some((item) => item.digit.value === value);
}

function hasExecuteTarget() {
  return killerFresh() && otherAliveDigits().length > 0;
}

function canUseSkill(type) {
  if (type === "none") return true;
  if (!isSkillStep()) return false;
  if (skillBlockedByRound(type)) return false;
  if (type === "strike") return hasStrikeTarget();
  if (type === "mutual") return hasMutualTarget();
  if (type === "execute") return hasExecuteTarget();
  return false;
}

function sanitizeSelection() {
  const me = myPlayer();
  if (!me || !isMyTurn()) return;
  if (state.room?.turnStep === "sum") {
    state.selection.skillType = "none";
    state.selection.attacker = null;
    state.selection.target = null;
  }
  if (state.room?.turnStep === "skill") {
    state.selection.destination = null;
    state.selection.source = null;
    state.selection.attacker = pendingAttackerRef();
    if (!canUseSkill(state.selection.skillType)) {
      state.selection.skillType = "none";
      state.selection.target = null;
    }
  }
  for (const key of ["destination", "source", "attacker", "target"]) {
    const ref = state.selection[key];
    const item = getDigit(ref);
    if (!item || !item.digit.alive) state.selection[key] = null;
  }
}

function chooseDigit(ref) {
  if (!isMyTurn()) return;
  if (isSumStep() && canPickDestination(ref)) {
    state.selection.destination = ref;
    state.selection.attacker = null;
    state.selection.target = null;
    render();
    return;
  }
  if (isSumStep() && canPickSource(ref)) {
    state.selection.source = ref;
    render();
    return;
  }
  if (isSkillStep() && state.selection.skillType !== "none" && canPickTarget(ref)) {
    state.selection.target = ref;
    render();
  }
}

function setSkill(type) {
  if (!canUseSkill(type)) return;
  state.selection.skillType = type;
  state.selection.attacker = pendingAttackerRef();
  state.selection.target = null;
  render();
}

function confirmSum() {
  const { destination, source } = state.selection;
  if (!destination || !source) {
    showToast("请先完成求和选择。");
    return;
  }
  send("confirmSum", { destination, source });
  state.selection.destination = null;
  state.selection.source = null;
}

function finishSkill() {
  const { skillType, target } = state.selection;
  const attacker = pendingAttackerRef();
  const skill = skillType === "none" ? { type: "none" } : { type: skillType, attacker, target };
  if (skillType === "execute") skill.target = target;
  if (skillType !== "none" && !target) {
    showToast("请补全技能目标。");
    return;
  }
  send("finishSkill", { skill });
  state.selection = { destination: null, source: null, skillType: "none", attacker: null, target: null };
}

function consumeEvent(event) {
  if (!event || event.id === state.seenEventId) return;
  state.seenEventId = event.id;
  state.effect = event;
  setTimeout(() => {
    if (state.effect?.id === event.id) {
      state.effect = null;
      render();
    }
  }, 1700);
}

function render() {
  const authed = state.authenticated;
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="mark">DD</div>
          <div>
            <h1>双数对决</h1>
            <p class="subtitle">双人对战 / 四人 2V2 联机数字战术桌游</p>
          </div>
        </div>
        <div class="room-actions">
          ${renderWalletWidget()}
          <div class="action-row create-row">
            <select class="mode-select" title="选择游戏人数">
              <option value="2" ${state.playerCount === 2 ? "selected" : ""}>双人对战</option>
              <option value="4" ${state.playerCount === 4 ? "selected" : ""}>四人 2V2</option>
            </select>
            <button class="primary" data-action="create" ${authed ? "" : "disabled"}>创建房间</button>
          </div>
          <div class="action-row join-row">
            <input class="join-code" placeholder="房间码" value="${escapeHtml(state.formCode || "")}" ${authed ? "" : "disabled"} />
            <button data-action="join" ${authed ? "" : "disabled"}>加入</button>
          </div>
          <button class="rules-button" data-action="rules">查看规则</button>
        </div>
      </header>
      <section class="layout">
        ${renderLobbyPanel()}
        ${renderBoard()}
        ${renderControlPanel()}
      </section>
    </div>
    ${renderRulesModal()}
    ${renderEffect()}
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
  `;
  bindEvents();
}

function shortWallet(address) {
  if (!address) return "未连接";
  if (address.length <= 12) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function renderWalletWidget() {
  const hasPhantom = Boolean(getPhantom());
  const sessionPending = state.session?.token && !state.authenticated;

  if (state.authenticated) {
    return `
      <div class="wallet-widget connected">
        <span class="wallet-pill" title="${escapeHtml(state.wallet || "")}">
          <span class="phantom-icon">👻</span>
          <span class="wallet-addr">${escapeHtml(shortWallet(state.wallet))}</span>
        </span>
        <button class="wallet-logout" data-action="logout" title="退出登录">退出</button>
      </div>
    `;
  }

  const label = state.authLoading ? "连接中…" : sessionPending ? "恢复中…" : "连接钱包";
  const disabled = !hasPhantom || state.authLoading || sessionPending;
  return `
    <div class="wallet-widget">
      <button class="primary connect-wallet" data-action="phantom-login" ${disabled ? "disabled" : ""}>
        <span class="phantom-icon">👻</span> ${label}
      </button>
      ${!hasPhantom ? `<a class="wallet-hint warning" href="https://phantom.app/" target="_blank" rel="noopener">未检测到 Phantom，点此安装</a>` : ""}
      ${state.authError ? `<span class="wallet-hint warning">${escapeHtml(state.authError)}</span>` : ""}
    </div>
  `;
}

function renderLobbyPanel() {
  const room = state.room;
  const online = state.ws?.readyState === WebSocket.OPEN;
  const statusText = online ? "在线" : state.authenticated ? "重连中" : "未连接";
  const emptyHint = state.authenticated
    ? `先选择双人或四人模式，再创建房间。部署到服务器后，大家访问同一个网页地址，用房间码加入。`
    : `点击右上角“连接钱包”，登录后即可创建或加入房间。`;
  return `
    <aside class="panel">
      <div class="panel-head">
        <h2>房间</h2>
        <span class="status-pill"><span class="dot ${online ? "on" : ""}"></span>${statusText}</span>
      </div>
      <div class="panel-body">
        <div class="field">
          <label>你的昵称</label>
          <input class="name-input" maxlength="16" value="${escapeHtml(state.name)}" placeholder="输入昵称" />
        </div>
        <div class="field">
          <label>当前房间</label>
          <div class="code">${room ? room.code : "-----"}</div>
        </div>
        ${room ? renderSeats(room) : `<p class="hint">${emptyHint}</p>`}
        <div class="mini-actions" style="margin-top: 14px;">
          <button class="primary" data-action="start" ${!room || room.phase !== "lobby" || activePlayers(room).some((p) => !p.occupied) ? "disabled" : ""}>开始</button>
          <button data-action="stand" ${!room || room.phase !== "lobby" || !myPlayer() ? "disabled" : ""}>离座</button>
          <button data-action="reset" ${!room ? "disabled" : ""}>重置</button>
        </div>
      </div>
    </aside>
  `;
}

function renderSeats(room) {
  return `
    <div class="rules">
      <p>模式：${room.playerCount === 2 ? "双人对战" : "四人 2V2"}。</p>
      <p>队伍：${room.playerCount === 2 ? "1 号位对战 2 号位。" : "1、3 号位为曜石队；2、4 号位为流光队。"}</p>
      <p>求和：只能改变自己的数字，加数可选择任意其他玩家的存活数字。</p>
      <p>技能：可以攻击任意其他玩家的数字，四人模式下也包括队友。</p>
      ${room.playerCount === 4 ? `<p>开局限制：每位玩家前两次行动不能发动技能；第三次行动只能使用普通攻击。</p>` : ""}
    </div>
    <div style="display:grid; gap:8px; margin-top:14px;">
      ${activePlayers(room)
        .map(
          (player) => `
        <button class="choice ${player.mine ? "active" : ""}" data-action="sit" data-slot="${player.slot}" ${player.occupied && !player.mine ? "disabled" : ""}>
          ${player.slot + 1} 号位 · ${teamName(player.team, room.playerCount)} · ${player.occupied ? escapeHtml(player.name) : "空位"}
        </button>
      `
        )
        .join("")}
    </div>
  `;
}

function renderBoard() {
  const room = state.room;
  if (!room) {
    const count = state.playerCount;
    return `
      <section class="panel board">
        <div class="arena">
          <div class="versus">VS</div>
          <div class="players ${count === 2 ? "players-two" : ""}">${Array.from({ length: count }, (_, i) => renderEmptyPlayer(i, count)).join("")}</div>
        </div>
      </section>
    `;
  }
  return `
    <section class="panel board">
      <div class="arena">
        <div class="versus">VS</div>
        <div class="players ${room.playerCount === 2 ? "players-two" : ""}">
          ${activePlayers(room).map((player) => renderPlayer(player)).join("")}
        </div>
      </div>
    </section>
  `;
}

function renderEmptyPlayer(index, playerCount = 4) {
  return `
    <article class="player-card">
      <div class="player-top">
        <div class="player-name"><span>${index + 1} 号位</span><span class="team team-${index % 2}">${teamName(playerCount === 2 ? index : index % 2, playerCount)}</span></div>
        <p class="hint">等待入座</p>
      </div>
      <div class="digits"><div class="digit dead">?</div><div class="digit dead">?</div></div>
    </article>
  `;
}

function renderPlayer(player) {
  const turn = state.room.turn === player.slot && state.room.phase === "playing";
  return `
    <article class="player-card ${turn ? "turn" : ""} ${player.mine ? "mine" : ""}">
      <div class="player-top">
        <div class="player-name">
          <span>${escapeHtml(player.name)}</span>
          <span class="team team-${player.team}">${teamName(player.team, state.room.playerCount)}</span>
        </div>
        <p class="hint">${player.mine ? "你的位置" : player.connected ? "已连接" : player.occupied ? "离线，可等待重连" : "空位"}${turn ? " · 当前回合" : ""}</p>
      </div>
      <div class="digits">
        ${player.digits.map((digit, digitIndex) => renderDigit(player, digit, digitIndex)).join("")}
      </div>
    </article>
  `;
}

function renderDigit(player, digit, digitIndex) {
  const ref = { player: player.slot, digit: digitIndex };
  const selected = ["destination", "source", "attacker", "target"].some((key) => sameRef(state.selection[key], ref));
  const pending = sameRef(pendingAttackerRef(), ref);
  const selectable =
    canPickDestination(ref) ||
    canPickSource(ref) ||
    canPickAttacker(ref) ||
    canPickTarget(ref);
  const preview = sameRef(state.selection.destination, ref) && sumPreview() !== null ? sumPreview() : null;
  return `
    <button class="digit ${digit.alive ? "" : "dead"} ${selected ? "selected" : ""} ${pending ? "pending" : ""} ${selectable ? "selectable" : ""}" data-action="digit" data-player="${player.slot}" data-digit="${digitIndex}" ${!selectable ? "disabled" : ""}>
      <small>#${digitIndex + 1}</small>
      ${digit.alive ? preview ?? digit.value : "×"}
    </button>
  `;
}

function renderControlPanel() {
  const room = state.room;
  const me = myPlayer();
  const current = currentPlayer();
  return `
    <aside class="panel">
      <div class="panel-head">
        <h2>行动</h2>
        <span class="status-pill">${room ? (room.phase === "playing" ? `${escapeHtml(current?.name || "")} · ${room.turnStep === "sum" ? "求和" : "技能"}` : room.phase === "ended" ? "已结束" : "大厅") : "未入房"}</span>
      </div>
      <div class="panel-body">
        ${room?.phase === "ended" ? `<div class="winner"><h3>${teamName(room.winnerTeam, room.playerCount)} 获胜</h3><p class="hint">可以重置房间再来一局。</p></div>` : ""}
        ${renderMoveControls(me)}
        <div class="step">
          <h3>战报</h3>
          <div class="log">${room ? room.log.map((item) => `<div class="log-item">${escapeHtml(item.text)}</div>`).join("") : `<div class="log-item">暂无战报。</div>`}</div>
        </div>
      </div>
    </aside>
  `;
}

function renderMoveControls(me) {
  if (!state.room) return `<p class="hint">创建或加入房间后开始。</p>`;
  if (!me) return `<p class="hint">选择一个空座位后即可参与游戏。</p>`;
  if (!isMyTurn()) return `<p class="hint">等待当前玩家行动。你可以观察双方数字，提前计划求和路线。</p>`;
  if (state.room.turnStep === "skill") return renderSkillControls();
  return `
    <div class="controls">
      <div class="step">
        <h3>1. 求和</h3>
        <p class="hint">先点自己的一个数字，再点任意其他玩家的一个存活数字。确认前可以随时改选。</p>
        <div class="pick-grid" style="margin-top:10px;">
          <button class="choice active">目标：${escapeHtml(labelDigit(state.selection.destination))}</button>
          <button class="choice active">加数：${escapeHtml(labelDigit(state.selection.source))}</button>
        </div>
        <p class="hint" style="margin-top:8px;">结果：${sumPreview() ?? "待选择"}${killerFresh() ? ` · ${collaborativeKillerPreview() ? "队友协同必杀" : "可必杀"}` : ""}</p>
      </div>
      <button class="primary" data-action="confirm-sum">确认求和</button>
    </div>
  `;
}

function renderSkillControls() {
  const attacker = pendingAttackerRef();
  const value = pendingAttackerValue();
  const me = myPlayer();
  const roundHint = state.room.playerCount === 4
    ? me.turnsTaken <= 1
      ? "本局你的前两次行动不能发动技能。"
      : me.turnsTaken === 2
        ? "本局你的第三次行动只能使用普通攻击。"
        : ""
    : "";
  return `
    <div class="controls">
      <div class="step">
        <h3>2. 技能</h3>
        <p class="hint">技能来源固定为刚刚求和得到的数字：${escapeHtml(labelDigit(attacker))}。选择技能后只需要点一个目标。</p>
        ${roundHint ? `<p class="hint warning">${roundHint}</p>` : ""}
        <div class="pick-grid" style="margin-top:10px;">
          ${[
            ["none", "不发动"],
            ["strike", `普通攻击${value === 10 ? " -2" : ""}`],
            ["execute", "必杀"],
            ["mutual", "同归于尽"]
          ]
            .map(([type, text]) => `<button class="choice ${state.selection.skillType === type ? "active" : ""}" data-action="skill" data-skill="${type}" ${!canUseSkill(type) ? "disabled" : ""}>${text}</button>`)
            .join("")}
        </div>
        ${renderSkillHint()}
      </div>
      <button class="primary" data-action="finish-skill">提交技能</button>
    </div>
  `;
}

function renderSkillHint() {
  const type = state.selection.skillType;
  if (type === "none") return `<p class="hint" style="margin-top:10px;">直接结束回合。</p>`;
  if (type === "execute") {
    return `<p class="hint" style="margin-top:10px;">选择任意其他玩家的一个存活数字使其阵亡。目标：${escapeHtml(labelDigit(state.selection.target))}</p>`;
  }
  if (type === "strike") return `<p class="hint" style="margin-top:10px;">选择一个比 ${pendingAttackerValue()} 小的其他玩家数字。目标：${escapeHtml(labelDigit(state.selection.target))}</p>`;
  return `<p class="hint" style="margin-top:10px;">选择一个与 ${pendingAttackerValue()} 相同的其他玩家数字，双方同时阵亡。目标：${escapeHtml(labelDigit(state.selection.target))}</p>`;
}

function renderRulesModal() {
  if (!state.showRules) return "";
  return `
    <div class="modal-backdrop" data-action="close-rules">
      <section class="modal" role="dialog" aria-modal="true" aria-label="游戏规则">
        <div class="panel-head">
          <h2>基本规则</h2>
          <button data-action="close-rules">关闭</button>
        </div>
        <div class="panel-body rules-list">
          <p>每位玩家有两个数字，初始都是 1。数字降到 0 或以下立即阵亡。</p>
          <p>每回合必须先求和：选择自己的一个数字，再选择任意其他玩家的一个存活数字作为加数；结果大于 10 时减 10。</p>
          <p>求和后可以选择一个技能，也可以不发动。普通攻击和同归于尽只能使用刚刚求和得到的数字。</p>
          <p>求和后如果没有任何可发动技能，系统会自动跳过技能阶段。</p>
          <p>普通攻击：刚求和数字不小于 5 时，可让一个比它小的其他玩家数字 -1；若该数字为 10，则目标 -2，自己变为 9。</p>
          <p>必杀：求和后立刻形成 (5,6)、(5,7)、(5,8)、(2,9) 时，可令其他玩家一个数字阵亡。</p>
          <p>同归于尽：刚求和数字不小于 5 时，可选择一个相同数值的其他玩家数字，双方同时阵亡。</p>
          <p>四人 2V2 中，每位玩家前两次行动不能发动任何技能；第三次行动只能发动普通攻击；第四次行动起技能全部开放。</p>
          <p>四人 2V2 中，如果自己和队友都只剩一个数字，可以把队友的唯一存活数字视作自己的另一个数字来满足必杀组合。</p>
          <p>双人模式中对手两个数字全灭即获胜；四人 2V2 中一队所有存活数字全灭即失败。</p>
        </div>
      </section>
    </div>
  `;
}

function renderEffect() {
  if (!state.effect) return "";
  const labels = {
    gameStart: "游戏开始",
    sum: "求和",
    strike: "普通攻击",
    execute: "必杀",
    mutual: "同归于尽",
    death: "阵亡",
    gameEnd: "胜负已分",
    skip: "回合结束",
    reset: "重新整备"
  };
  return `<div class="battle-effect effect-${state.effect.type}"><strong>${labels[state.effect.type] || "行动"}</strong><span>${escapeHtml(state.effect.text || "")}</span></div>`;
}

function bindEvents() {
  app.querySelectorAll("[data-action]").forEach((element) => {
    element.addEventListener("click", (event) => {
      const action = element.dataset.action;
      if (action === "close-rules" && element.classList.contains("modal-backdrop") && event.target !== element) return;
      if (action === "phantom-login") loginWithPhantom();
      if (action === "create") send("create", { playerCount: state.playerCount });
      if (action === "join") send("join", { code: state.formCode });
      if (action === "sit") send("sit", { slot: Number(element.dataset.slot), name: state.name });
      if (action === "stand") send("stand");
      if (action === "start") send("start");
      if (action === "reset") send("reset");
      if (action === "skill") setSkill(element.dataset.skill);
      if (action === "digit") chooseDigit({ player: Number(element.dataset.player), digit: Number(element.dataset.digit) });
      if (action === "confirm-sum") confirmSum();
      if (action === "finish-skill") finishSkill();
      if (action === "rules") {
        state.showRules = true;
        render();
      }
      if (action === "close-rules") {
        state.showRules = false;
        render();
      }
      if (action === "logout") logout();
    });
  });
  const codeInput = app.querySelector(".join-code");
  if (codeInput) {
    codeInput.addEventListener("input", (event) => {
      state.formCode = event.target.value.toUpperCase();
    });
  }
  const nameInput = app.querySelector(".name-input");
  if (nameInput) {
    nameInput.addEventListener("input", (event) => {
      state.name = event.target.value;
      localStorage.setItem("dual-digits-name", state.name);
    });
    nameInput.addEventListener("change", () => send("rename", { name: state.name }));
  }
  const modeSelect = app.querySelector(".mode-select");
  if (modeSelect) {
    modeSelect.addEventListener("change", (event) => {
      state.playerCount = Number(event.target.value) === 2 ? 2 : 4;
      localStorage.setItem("dual-digits-player-count", String(state.playerCount));
      render();
    });
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function init() {
  const stored = state.session;
  if (stored?.token) {
    state.wallet = stored.wallet;
    if (!state.name && stored.name) state.name = stored.name;
    connect();
  }
  render();
}

init();
