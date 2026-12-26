// 人狼の村オンライン — authoritative multiplayer werewolf engine.
//
// 9 seats, hunter regulation (人狼2・占い師1・騎士1・ハンター1・狂人1・村人3),
// the same composition as the original single-player 3D game. Humans join a
// room by code; the host may optionally fill empty seats with AI so a game
// can start with fewer than nine friends. Roles are only ever sent to the
// seat that owns them (wolves also learn their partner); everything else is
// resolved here on the server.
import { z } from "zod";
import { and, asc, desc, eq, gt, lt, schema } from "./db";

// Standalone port: defineAction/Ctx were provided by the Muse Space SDK.
// Here an action is just { request schema, handler }; server.ts dispatches
// POST /actions { action, args } to these handlers with a local ctx.
export interface Ctx {
  db: <T>() => typeof import("./db").db;
  invalidateQueries: () => void;
  viewer?: { source: string; museId?: string } | null;
}
type ActionsModule = Record<string, unknown>;
function defineAction<A, R>(def: {
  description?: string;
  request: z.ZodType<A>;
  response: z.ZodType<R>;
  handler: (ctx: Ctx, args: A) => Promise<R>;
}) {
  return def;
}

type Role = "wolf" | "seer" | "knight" | "hunter" | "madman" | "villager";
type Phase = "lobby" | "night" | "day" | "vote" | "runoff" | "hunter" | "ended";
type Channel = "system" | "day" | "wolf" | "dead" | "private";

const ROLE_POOL: Role[] = ["wolf", "wolf", "seer", "knight", "hunter", "madman", "villager", "villager", "villager"];
const ROLE_NAMES: Record<Role, string> = {
  wolf: "人狼", seer: "占い師", knight: "騎士", hunter: "ハンター", madman: "狂人", villager: "村人",
};
const AI_NAMES = ["アオイ", "レン", "サクラ", "カイト", "ユキ", "ハル", "ソラ", "ミオ", "リン"];
const DURATIONS: Record<string, number> = {
  night: 90_000, day: 240_000, vote: 90_000, runoff: 60_000, hunter: 60_000,
};

interface Claim { claimer: number; target: number; result: "wolf" | "human"; day: number }
interface GameState {
  roles: (Role | null)[];
  alive: boolean[];
  revealed: (Role | null)[];
  night: { seerTarget: number | null; knightTarget: number | null; wolfVotes: Record<string, number> };
  votes: Record<string, number>;
  runoff: number[] | null;
  hunterSeat: number | null;
  hunterNext: "day" | "night" | null;
  seerResults: { seat: number; day: number; target: number; isWolf: boolean }[];
  claims: Claim[];
  claimedHunter: number[];
  winner: "village" | "wolf" | null;
  suspicion: number[];
  aiFakeClaimed: number[];
}

function freshState(): GameState {
  return {
    roles: Array(9).fill(null),
    alive: Array(9).fill(true),
    revealed: Array(9).fill(null),
    night: { seerTarget: null, knightTarget: null, wolfVotes: {} },
    votes: {},
    runoff: null,
    hunterSeat: null,
    hunterNext: null,
    seerResults: [],
    claims: [],
    claimedHunter: [],
    winner: null,
    suspicion: Array(9).fill(0),
    aiFakeClaimed: [],
  };
}

type RoomRow = Record<string, any>;
type PlayerRow = Record<string, any>;
interface NewMsg { seat: number | null; channel: Channel; targetSeat: number | null; text: string }
interface RC {
  room: RoomRow;
  players: PlayerRow[];
  state: GameState;
  msgs: NewMsg[];
}

// cyrb53 double-hash: tokens are random UUIDs, this just avoids storing them raw.
function hashToken(token: string): string {
  const mix = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < token.length; i++) {
      const ch = token.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  };
  return mix(1) + mix(2);
}
const randomInt = (max: number) => Math.floor(Math.random() * max);
const now = () => Date.now();
const pick = <T,>(arr: T[]): T | undefined => arr[randomInt(arr.length)];
function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = a[i] as T; a[i] = a[j] as T; a[j] = tmp;
  }
  return a;
}

function sys(rc: RC, text: string) { rc.msgs.push({ seat: null, channel: "system", targetSeat: null, text }); }
function say(rc: RC, seat: number, channel: Channel, text: string) {
  rc.msgs.push({ seat, channel, targetSeat: null, text });
}
function priv(rc: RC, targetSeat: number, text: string) {
  rc.msgs.push({ seat: null, channel: "private", targetSeat, text });
}
const nameOf = (rc: RC, seat: number) => rc.players.find((p) => p.seat === seat)?.name ?? `${seat + 1}番`;
const label = (rc: RC, seat: number) => `${seat + 1}番 ${nameOf(rc, seat)}`;
const aliveSeats = (rc: RC) => rc.state.alive.map((a, i) => (a ? i : -1)).filter((i) => i >= 0);
const isAiSeat = (rc: RC, seat: number) => rc.players.find((p) => p.seat === seat)?.isAi === 1;

async function loadRoom(ctx: Ctx, code: string): Promise<RC | null> {
  const db = ctx.db<typeof schema>();
  const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.code, code.toUpperCase()));
  if (!room) return null;
  const players = await db.select().from(schema.players)
    .where(eq(schema.players.roomId, room.id)).orderBy(asc(schema.players.seat));
  let state = freshState();
  try { state = { ...freshState(), ...(JSON.parse(room.stateJson) as GameState) }; } catch { /* keep fresh */ }
  return { room, players, state, msgs: [] };
}

async function persist(ctx: Ctx, rc: RC) {
  const db = ctx.db<typeof schema>();
  await db.update(schema.rooms).set({
    phase: rc.room.phase,
    day: rc.room.day,
    deadlineMs: rc.room.deadlineMs,
    aiFill: rc.room.aiFill,
    stateJson: JSON.stringify(rc.state),
    updatedAt: now(),
  }).where(eq(schema.rooms.id, rc.room.id));
  if (rc.msgs.length) {
    await db.insert(schema.messages).values(rc.msgs.map((m) => ({
      roomId: rc.room.id, seat: m.seat, channel: m.channel,
      targetSeat: m.targetSeat, text: m.text, createdAt: now(),
    })));
    rc.msgs = [];
  }
  ctx.invalidateQueries();
}

function meOf(rc: RC, token: string): PlayerRow | null {
  const h = hashToken(token);
  return rc.players.find((p) => p.tokenHash === h) ?? null;
}

function setPhase(rc: RC, phase: Phase) {
  rc.room.phase = phase;
  const dur = DURATIONS[phase];
  rc.room.deadlineMs = dur ? now() + dur : null;
}

function checkWin(rc: RC): boolean {
  const alive = aliveSeats(rc);
  const wolves = alive.filter((s) => rc.state.roles[s] === "wolf").length;
  if (wolves === 0) rc.state.winner = "village";
  else if (wolves >= alive.length - wolves) rc.state.winner = "wolf";
  if (!rc.state.winner) return false;
  rc.state.revealed = [...rc.state.roles];
  setPhase(rc, "ended");
  sys(rc, rc.state.winner === "village"
    ? "人狼は全滅した。村人陣営の勝利！"
    : "人狼の数が村人を上回った。人狼陣営の勝利！");
  return true;
}

/** Kill a seat. Returns true if the hunter's last shot must resolve first. */
function kill(rc: RC, seat: number, reveal: boolean): boolean {
  rc.state.alive[seat] = false;
  if (reveal) rc.state.revealed[seat] = rc.state.roles[seat] ?? null;
  if (rc.state.roles[seat] === "hunter" && aliveSeats(rc).length > 0) {
    rc.state.revealed[seat] = "hunter";
    rc.state.hunterSeat = seat;
    return true;
  }
  return false;
}

function afterDeaths(rc: RC, next: "day" | "night") {
  if (rc.state.hunterSeat != null) {
    rc.state.hunterNext = next;
    setPhase(rc, "hunter");
    sys(rc, `${label(rc, rc.state.hunterSeat)}はハンターだった！ 最後の一発を放つ——`);
    if (isAiSeat(rc, rc.state.hunterSeat)) {
      const target = aiHunterTarget(rc, rc.state.hunterSeat);
      resolveHunter(rc, target);
    }
    return;
  }
  if (checkWin(rc)) return;
  if (next === "day") startDay(rc); else startNight(rc);
}

function resolveHunter(rc: RC, target: number | null) {
  const hunter = rc.state.hunterSeat;
  const next = rc.state.hunterNext ?? "day";
  rc.state.hunterSeat = null;
  rc.state.hunterNext = null;
  if (hunter != null && target != null && rc.state.alive[target]) {
    sys(rc, `${label(rc, hunter)}の銃弾が${label(rc, target)}を貫いた。${label(rc, target)}は${ROLE_NAMES[rc.state.roles[target] as Role]}だった。`);
    const chained = kill(rc, target, true);
    if (chained) { afterDeaths(rc, next); return; }
  } else if (hunter != null) {
    sys(rc, `${label(rc, hunter)}は銃を下ろした。誰も撃たなかった。`);
  }
  if (checkWin(rc)) return;
  if (next === "day") startDay(rc); else startNight(rc);
}

// ---------- AI ----------
function aiNightActions(rc: RC) {
  const st = rc.state;
  for (const seat of aliveSeats(rc)) {
    if (!isAiSeat(rc, seat)) continue;
    const role = st.roles[seat];
    const others = aliveSeats(rc).filter((s) => s !== seat);
    if (role === "seer" && st.night.seerTarget == null) {
      const known = new Set(st.seerResults.filter((r) => r.seat === seat).map((r) => r.target));
      const cands = others.filter((s) => !known.has(s));
      st.night.seerTarget = pick(cands.length ? cands : others) ?? null;
    } else if (role === "knight" && rc.room.day > 1 && st.night.knightTarget == null) {
      const claimed = st.claims.map((c) => c.claimer).filter((s) => s !== seat && st.alive[s]);
      st.night.knightTarget = (claimed.length && randomInt(100) < 60 ? pick(claimed) : pick(others)) ?? null;
    } else if (role === "wolf" && rc.room.day > 1 && st.night.wolfVotes[String(seat)] == null) {
      const prey = others.filter((s) => st.roles[s] !== "wolf");
      const claimed = st.claims.map((c) => c.claimer).filter((s) => prey.includes(s));
      st.night.wolfVotes[String(seat)] =
        (claimed.length && randomInt(100) < 55 ? pick(claimed) : pick(prey)) ?? prey[0] ?? seat;
    }
  }
}

function aiVoteChoice(rc: RC, seat: number, candidates: number[] | null): number | null {
  const st = rc.state;
  const role = st.roles[seat];
  let pool = aliveSeats(rc).filter((s) => s !== seat);
  if (candidates) pool = pool.filter((s) => candidates.includes(s));
  if (!pool.length) return null;
  if (role === "wolf") {
    const prey = pool.filter((s) => st.roles[s] !== "wolf");
    if (prey.length) pool = prey;
  }
  if (role === "seer") {
    const black = st.seerResults.find((r) => r.seat === seat && r.isWolf && pool.includes(r.target));
    if (black) return black.target;
  }
  const blackClaims = st.claims.filter((c) => c.result === "wolf" && pool.includes(c.target) && c.claimer !== seat);
  if (blackClaims.length && role !== "wolf" && randomInt(100) < 75) {
    return pick(blackClaims)?.target ?? null;
  }
  if (role === "madman" && blackClaims.length && randomInt(100) < 60) {
    return pick(blackClaims)?.target ?? null;
  }
  const weighted = pool.flatMap((s) => Array(1 + Math.max(0, Math.round(st.suspicion[s] ?? 0))).fill(s) as number[]);
  return pick(weighted) ?? pool[0] ?? null;
}

function aiHunterTarget(rc: RC, seat: number): number | null {
  const pool = aliveSeats(rc).filter((s) => s !== seat);
  if (!pool.length) return null;
  const black = rc.state.claims.find((c) => c.result === "wolf" && pool.includes(c.target));
  if (black && randomInt(100) < 70) return black.target;
  return [...pool].sort((a, b) => (rc.state.suspicion[b] ?? 0) - (rc.state.suspicion[a] ?? 0))[0] ?? null;
}

const AI_LINES = [
  "{t}、さっきから様子がおかしくない？ 人狼なんじゃないかな。",
  "消去法でいくと{t}が残る。{t}に投票するつもりだよ。",
  "{t}は村人だと思う。発言に一貫性がある。",
  "まだ情報が少ないな……。占い結果が欲しいところだ。",
  "昨日の投票の動きを思い出してる。誰が誰を守ったか、だね。",
  "人狼は議論に紛れてるはず。発言の少ない人が気になるな。",
  "{t}の言い訳、ちょっと苦しくない？",
  "今日は{t}を吊るのが丸いと思う。",
];

function aiDayChat(rc: RC) {
  const st = rc.state;
  for (const seat of aliveSeats(rc)) {
    if (!isAiSeat(rc, seat)) continue;
    const role = st.roles[seat];
    // Real seer claims when holding a black result (or from day 3).
    if (role === "seer") {
      const mine = st.seerResults.filter((r) => r.seat === seat);
      const unclaimed = mine.filter((r) => !st.claims.some((c) => c.claimer === seat && c.target === r.target));
      const black = unclaimed.find((r) => r.isWolf);
      if (black || (rc.room.day >= 3 && unclaimed.length)) {
        say(rc, seat, "day", "私が占い師です。結果を公表します。");
        for (const r of unclaimed) {
          st.claims.push({ claimer: seat, target: r.target, result: r.isWolf ? "wolf" : "human", day: rc.room.day });
          say(rc, seat, "day", `${label(rc, r.target)}は${r.isWolf ? "人狼でした！" : "人間でした。"}`);
        }
        continue;
      }
    }
    // Wolf / madman fake-claims once, with a fake black on a villager-side seat.
    if ((role === "wolf" || role === "madman") && rc.room.day >= 2
      && !st.aiFakeClaimed.includes(seat) && randomInt(100) < 45) {
      const prey = aliveSeats(rc).filter((s) => s !== seat && st.roles[s] !== "wolf");
      const target = pick(prey);
      if (target != null) {
        st.aiFakeClaimed.push(seat);
        st.claims.push({ claimer: seat, target, result: "wolf", day: rc.room.day });
        say(rc, seat, "day", "COします。私が本物の占い師です。");
        say(rc, seat, "day", `${label(rc, target)}は人狼でした！`);
        continue;
      }
    }
    if (randomInt(100) < 65) {
      const others = aliveSeats(rc).filter((s) => s !== seat);
      const t = pick(others);
      const line = pick(AI_LINES);
      if (t != null && line) say(rc, seat, "day", line.replaceAll("{t}", label(rc, t)));
    }
  }
}

// ---------- phase transitions ----------
function startNight(rc: RC) {
  rc.room.day += 1;
  rc.state.night = { seerTarget: null, knightTarget: null, wolfVotes: {} };
  rc.state.votes = {};
  rc.state.runoff = null;
  setPhase(rc, "night");
  sys(rc, rc.room.day === 1
    ? "—— 初日の夜 —— 人狼はまだ動かない。占い師だけが目を覚ます。"
    : `—— ${rc.room.day}日目の夜 —— 村は眠りについた……`);
  aiNightActions(rc);
  maybeAdvance(rc);
}

function startDay(rc: RC) {
  setPhase(rc, "day");
  sys(rc, `—— ${rc.room.day}日目の昼 —— 議論の時間。投票で処刑する一人を決めよう。`);
  aiDayChat(rc);
}

function nightRequired(rc: RC): { required: number[]; done: number[] } {
  const st = rc.state;
  const required: number[] = [];
  const done: number[] = [];
  for (const seat of aliveSeats(rc)) {
    if (isAiSeat(rc, seat)) continue;
    const role = st.roles[seat];
    if (role === "seer") { required.push(seat); if (st.night.seerTarget != null) done.push(seat); }
    else if (role === "knight" && rc.room.day > 1) { required.push(seat); if (st.night.knightTarget != null) done.push(seat); }
    else if (role === "wolf" && rc.room.day > 1) { required.push(seat); if (st.night.wolfVotes[String(seat)] != null) done.push(seat); }
  }
  return { required, done };
}

function resolveNight(rc: RC) {
  const st = rc.state;
  // Seer result (private).
  const seerSeat = aliveSeats(rc).find((s) => st.roles[s] === "seer");
  if (seerSeat != null && st.night.seerTarget != null && st.alive[st.night.seerTarget]) {
    const target = st.night.seerTarget;
    const isWolf = st.roles[target] === "wolf";
    st.seerResults.push({ seat: seerSeat, day: rc.room.day, target, isWolf });
    priv(rc, seerSeat, `占いの結果：${label(rc, target)}は${isWolf ? "人狼でした！" : "人間でした。"}`);
  }
  let victim: number | null = null;
  if (rc.room.day > 1) {
    const tally = new Map<number, number>();
    for (const [seatStr, target] of Object.entries(st.night.wolfVotes)) {
      const seat = Number(seatStr);
      if (st.alive[seat] && st.alive[target] && st.roles[target] !== "wolf") {
        tally.set(target, (tally.get(target) ?? 0) + 1);
      }
    }
    if (tally.size) {
      const max = Math.max(...tally.values());
      victim = pick([...tally.entries()].filter(([, n]) => n === max).map(([s]) => s)) ?? null;
    }
  }
  if (victim != null && st.night.knightTarget === victim) {
    const knightSeat = aliveSeats(rc).find((s) => st.roles[s] === "knight");
    if (knightSeat != null) priv(rc, knightSeat, "護衛が成功した！ 人狼の襲撃を防いだ。");
    for (const s of aliveSeats(rc).filter((x) => st.roles[x] === "wolf")) {
      priv(rc, s, "襲撃は騎士に阻まれた……。");
    }
    victim = null;
  }
  if (victim == null) {
    sys(rc, rc.room.day === 1 ? "夜が明けた。初日の夜は平和だった。" : "穏やかな朝を迎えた。昨夜は誰も襲われていない。");
    afterDeaths(rc, "day");
    return;
  }
  sys(rc, `${label(rc, victim)}が人狼に襲われ、命を落とした。`);
  kill(rc, victim, false);
  afterDeaths(rc, "day");
}

function voteRequired(rc: RC): { required: number[]; done: number[] } {
  const st = rc.state;
  let voters = aliveSeats(rc);
  if (rc.room.phase === "runoff" && st.runoff) {
    const nonCandidates = voters.filter((s) => !st.runoff?.includes(s));
    if (nonCandidates.length) voters = nonCandidates;
  }
  const required = voters.filter((s) => !isAiSeat(rc, s));
  const done = required.filter((s) => st.votes[String(s)] != null);
  return { required, done };
}

function resolveVote(rc: RC) {
  const st = rc.state;
  const isRunoff = rc.room.phase === "runoff";
  // Fill AI votes now so they react to the day's claims.
  let voters = aliveSeats(rc);
  if (isRunoff && st.runoff) {
    const nonCandidates = voters.filter((s) => !st.runoff?.includes(s));
    if (nonCandidates.length) voters = nonCandidates;
  }
  for (const seat of voters) {
    if (isAiSeat(rc, seat) && st.votes[String(seat)] == null) {
      const choice = aiVoteChoice(rc, seat, isRunoff ? st.runoff : null);
      if (choice != null) st.votes[String(seat)] = choice;
    }
  }
  const tally = new Map<number, number>();
  const lines: string[] = [];
  for (const seat of voters) {
    const target = st.votes[String(seat)];
    if (target == null || !st.alive[target] || target === seat) continue;
    if (isRunoff && st.runoff && !st.runoff.includes(target)) continue;
    tally.set(target, (tally.get(target) ?? 0) + 1);
    st.suspicion[target] = (st.suspicion[target] ?? 0) + 1;
    lines.push(`${label(rc, seat)} → ${label(rc, target)}`);
  }
  sys(rc, lines.length ? `投票結果：${lines.join("、")}` : "投票結果：誰も投票しなかった。");
  st.votes = {};
  if (!tally.size) {
    sys(rc, "処刑は行われなかった。");
    st.runoff = null;
    afterDeaths(rc, "night");
    return;
  }
  const max = Math.max(...tally.values());
  const top = [...tally.entries()].filter(([, n]) => n === max).map(([s]) => s);
  if (top.length > 1 && !isRunoff) {
    st.runoff = top;
    setPhase(rc, "runoff");
    sys(rc, `同票のため決選投票を行います。候補：${top.map((s) => label(rc, s)).join("、")}`);
    maybeAdvance(rc);
    return;
  }
  st.runoff = null;
  if (top.length > 1) {
    sys(rc, "決選投票も同票のため、処刑は行われなかった。");
    afterDeaths(rc, "night");
    return;
  }
  const executed = top[0] as number;
  sys(rc, `${label(rc, executed)}が処刑された。${label(rc, executed)}は${ROLE_NAMES[st.roles[executed] as Role]}だった。`);
  kill(rc, executed, true);
  afterDeaths(rc, "night");
}

function maybeAdvance(rc: RC) {
  const phase = rc.room.phase as Phase;
  if (phase === "night") {
    const { required, done } = nightRequired(rc);
    if (done.length >= required.length) resolveNight(rc);
  } else if (phase === "vote" || phase === "runoff") {
    const { required, done } = voteRequired(rc);
    if (done.length >= required.length) resolveVote(rc);
  }
}

function forceAdvance(rc: RC) {
  const phase = rc.room.phase as Phase;
  if (phase === "night") resolveNight(rc);
  else if (phase === "day") { setPhase(rc, "vote"); sys(rc, "—— 投票 —— 処刑する人を一人選んでください。"); maybeAdvance(rc); }
  else if (phase === "vote" || phase === "runoff") resolveVote(rc);
  else if (phase === "hunter") resolveHunter(rc, null);
}

function forceIfExpired(rc: RC): boolean {
  if (rc.room.deadlineMs != null && now() > rc.room.deadlineMs
    && ["night", "day", "vote", "runoff", "hunter"].includes(rc.room.phase)) {
    forceAdvance(rc);
    return true;
  }
  return false;
}

// ---------- views ----------
const playerView = z.object({
  seat: z.number(), name: z.string(), isHost: z.boolean(), isAi: z.boolean(),
  alive: z.boolean(), online: z.boolean(), revealedRole: z.string().nullable(),
  voiceOn: z.boolean(), voiceSession: z.string().nullable(),
});
const messageView = z.object({
  id: z.number(), seat: z.number().nullable(), channel: z.string(), text: z.string(),
});
const stateView = z.object({
  code: z.string(), phase: z.string(), day: z.number(),
  deadlineMs: z.number().nullable(), serverNow: z.number(),
  aiFill: z.boolean(), winner: z.string().nullable(),
  players: z.array(playerView),
  you: z.object({
    seat: z.number(), isHost: z.boolean(), role: z.string().nullable(),
    wolfPartner: z.number().nullable(),
    seerResults: z.array(z.object({ day: z.number(), target: z.number(), isWolf: z.boolean() })),
    nightChoice: z.number().nullable(), voteChoice: z.number().nullable(),
  }).nullable(),
  messages: z.array(messageView),
  runoff: z.array(z.number()).nullable(),
  hunterSeat: z.number().nullable(),
  claimedHunter: z.array(z.number()),
  progress: z.object({ done: z.number(), required: z.number() }),
});

async function buildView(ctx: Ctx, rc: RC, token: string): Promise<z.infer<typeof stateView>> {
  const db = ctx.db<typeof schema>();
  const me = meOf(rc, token);
  const st = rc.state;
  const phase = rc.room.phase as Phase;
  const myRole = me ? st.roles[me.seat] ?? null : null;
  const wolfPartner = me && myRole === "wolf"
    ? st.roles.findIndex((r, i) => r === "wolf" && i !== me.seat)
    : -1;

  const rows = await db.select().from(schema.messages)
    .where(eq(schema.messages.roomId, rc.room.id))
    .orderBy(desc(schema.messages.id)).limit(300);
  const visible = rows.reverse().filter((m) => {
    if (m.channel === "system" || m.channel === "day") return true;
    if (phase === "ended") return true;
    if (!me) return false;
    if (m.channel === "private") return m.targetSeat === me.seat;
    if (m.channel === "wolf") return myRole === "wolf";
    if (m.channel === "dead") return !st.alive[me.seat];
    return false;
  });

  let progress = { done: 0, required: 0 };
  if (phase === "night") { const r = nightRequired(rc); progress = { done: r.done.length, required: r.required.length }; }
  if (phase === "vote" || phase === "runoff") { const r = voteRequired(rc); progress = { done: r.done.length, required: r.required.length }; }

  const nightChoice = !me ? null
    : myRole === "seer" ? st.night.seerTarget
    : myRole === "knight" ? st.night.knightTarget
    : myRole === "wolf" ? st.night.wolfVotes[String(me.seat)] ?? null
    : null;

  return {
    code: rc.room.code,
    phase,
    day: rc.room.day,
    deadlineMs: rc.room.deadlineMs,
    serverNow: now(),
    aiFill: rc.room.aiFill === 1,
    winner: st.winner,
    players: rc.players.map((p) => ({
      seat: p.seat, name: p.name, isHost: p.isHost === 1, isAi: p.isAi === 1,
      alive: phase === "lobby" ? true : st.alive[p.seat] ?? true,
      online: p.isAi === 1 || now() - p.lastSeenMs < 30_000,
      revealedRole: st.revealed[p.seat] ?? null,
      voiceOn: p.voiceSession != null && now() - p.voiceSeenMs < 15_000,
      voiceSession: p.voiceSession != null && now() - p.voiceSeenMs < 15_000 ? p.voiceSession : null,
    })),
    you: me ? {
      seat: me.seat, isHost: me.isHost === 1, role: myRole,
      wolfPartner: wolfPartner >= 0 ? wolfPartner : null,
      seerResults: st.seerResults.filter((r) => r.seat === me.seat)
        .map((r) => ({ day: r.day, target: r.target, isWolf: r.isWolf })),
      nightChoice,
      voteChoice: st.votes[String(me.seat)] ?? null,
    } : null,
    messages: visible.map((m) => ({ id: m.id, seat: m.seat, channel: m.channel, text: m.text })),
    runoff: st.runoff,
    hunterSeat: st.hunterSeat,
    claimedHunter: st.claimedHunter,
    progress,
  };
}

const codeArg = z.string().trim().min(4).max(8);
const tokenArg = z.string().min(8).max(128);
const nameArg = z.string().trim().min(1).max(12);
const okState = z.object({ ok: z.boolean(), error: z.string().nullable(), state: stateView.nullable() });

// Serialize mutations per room so simultaneous votes/night actions from
// nine players cannot clobber each other's state_json writes.
const roomLocks = new Map<string, Promise<unknown>>();
function withRoomLock<T>(code: string, fn: () => Promise<T>): Promise<T> {
  const key = code.toUpperCase();
  const prev = roomLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  roomLocks.set(key, run.catch(() => {}));
  return run;
}

async function withRoom(
  ctx: Ctx, code: string, token: string,
  fn: (rc: RC, me: PlayerRow | null) => string | null | Promise<string | null>,
): Promise<z.infer<typeof okState>> {
  return withRoomLock(code, async () => {
    const rc = await loadRoom(ctx, code);
    if (!rc) return { ok: false, error: "部屋が見つかりません。コードを確認してください。", state: null };
    const error = await fn(rc, meOf(rc, token));
    await persist(ctx, rc);
    return { ok: !error, error, state: await buildView(ctx, rc, token) };
  });
}

export const Actions = {
  createRoom: defineAction({
    description: "人狼の新しい部屋を作り、ホストとして入室する",
    request: z.object({ name: nameArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      let code = "";
      for (let attempt = 0; attempt < 20 && !code; attempt++) {
        const candidate = Array.from({ length: 6 }, () => chars[randomInt(chars.length)]).join("");
        const [existing] = await db.select().from(schema.rooms).where(eq(schema.rooms.code, candidate));
        if (!existing) code = candidate;
      }
      if (!code) return { ok: false, error: "部屋を作れませんでした。もう一度お試しください。", state: null };
      const [room] = await db.insert(schema.rooms).values({
        code, phase: "lobby", day: 0, deadlineMs: null, aiFill: 0,
        stateJson: JSON.stringify(freshState()), createdAt: now(), updatedAt: now(),
      }).returning();
      if (!room) return { ok: false, error: "部屋を作れませんでした。", state: null };
      await db.insert(schema.players).values({
        roomId: room.id, seat: 0, name: args.name, tokenHash: hashToken(args.token),
        museId: ctx.viewer?.source === "peer" ? ctx.viewer.museId : null,
        isHost: 1, isAi: 0, lastSeenMs: now(),
      });
      const rc = await loadRoom(ctx, code);
      if (!rc) return { ok: false, error: "部屋を作れませんでした。", state: null };
      sys(rc, `${args.name}が部屋を作りました。コードを友達に伝えて、9人集まったら開始しましょう。`);
      await persist(ctx, rc);
      return { ok: true, error: null, state: await buildView(ctx, rc, args.token) };
    },
  }),

  joinRoom: defineAction({
    description: "ルームコードで部屋に入室する（再入室も可）",
    request: z.object({ code: codeArg, name: nameArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (me) {
          await db.update(schema.players).set({ lastSeenMs: now() }).where(eq(schema.players.id, me.id));
          me.lastSeenMs = now();
          return null;
        }
        if (rc.room.phase !== "lobby") return "この部屋は対戦中です。終わるまで待ってください。";
        const taken = new Set(rc.players.map((p) => p.seat));
        const seat = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((s) => !taken.has(s));
        if (seat == null) return "部屋は満員です（9人）。";
        const [inserted] = await db.insert(schema.players).values({
          roomId: rc.room.id, seat, name: args.name, tokenHash: hashToken(args.token),
          museId: ctx.viewer?.source === "peer" ? ctx.viewer.museId : null,
          isHost: 0, isAi: 0, lastSeenMs: now(),
        }).returning();
        if (inserted) rc.players.push(inserted);
        rc.players.sort((a, b) => a.seat - b.seat);
        sys(rc, `${label(rc, seat)}が入室しました（${rc.players.length}/9人）。`);
        return null;
      });
    },
  }),

  getState: defineAction({
    description: "部屋の現在の状態を取得する（自分の役職など秘匿情報は本人分のみ）",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      if (!rc) return { ok: false, error: "部屋が見つかりません。", state: null };
      return { ok: true, error: null, state: await buildView(ctx, rc, args.token) };
    },
  }),

  heartbeat: defineAction({
    description: "オンライン状態を更新し、期限切れフェーズを進める",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      if (!rc) return { ok: false };
      const me = meOf(rc, args.token);
      if (me) {
        const db = ctx.db<typeof schema>();
        await db.update(schema.players).set({ lastSeenMs: now() }).where(eq(schema.players.id, me.id));
      }
      await withRoomLock(args.code, async () => {
        const fresh = await loadRoom(ctx, args.code);
        if (fresh && forceIfExpired(fresh)) await persist(ctx, fresh);
      });
      return { ok: true };
    },
  }),

  setAiFill: defineAction({
    description: "ホストがAI補充のオン・オフを切り替える",
    request: z.object({ code: codeArg, token: tokenArg, aiFill: z.boolean() }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (!me?.isHost) return "ホストだけが変更できます。";
        if (rc.room.phase !== "lobby") return "対戦中は変更できません。";
        rc.room.aiFill = args.aiFill ? 1 : 0;
        sys(rc, args.aiFill ? "AI補充がオンになりました。9人に満たなくても開始できます。" : "AI補充がオフになりました。9人揃ったら開始できます。");
        return null;
      });
    },
  }),

  startGame: defineAction({
    description: "ホストがゲームを開始する（役職を配り初日の夜へ）",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (!me?.isHost) return "ホストだけが開始できます。";
        if (rc.room.phase !== "lobby" && rc.room.phase !== "ended") return "すでに開始しています。";
        // Remove AI seats from a previous game before re-filling.
        const aiPlayers = rc.players.filter((p) => p.isAi === 1);
        for (const p of aiPlayers) await db.delete(schema.players).where(eq(schema.players.id, p.id));
        rc.players = rc.players.filter((p) => p.isAi !== 1);
        const humans = rc.players.length;
        if (humans < 9 && rc.room.aiFill !== 1) {
          return `あと${9 - humans}人必要です。9人揃うか、AI補充をオンにしてください。`;
        }
        if (humans < 9) {
          const taken = new Set(rc.players.map((p) => p.seat));
          const usedNames = new Set(rc.players.map((p) => p.name));
          const names = AI_NAMES.filter((n) => !usedNames.has(n));
          let ni = 0;
          for (let seat = 0; seat < 9; seat++) {
            if (taken.has(seat)) continue;
            const [inserted] = await db.insert(schema.players).values({
              roomId: rc.room.id, seat, name: names[ni++] ?? `AI${seat + 1}`,
              tokenHash: hashToken(`ai-${rc.room.id}-${seat}-${now()}-${randomInt(1e9)}`),
              museId: null, isHost: 0, isAi: 1, lastSeenMs: now(),
            }).returning();
            if (inserted) rc.players.push(inserted);
          }
          rc.players.sort((a, b) => a.seat - b.seat);
        }
        rc.state = freshState();
        rc.state.roles = shuffle(ROLE_POOL);
        rc.room.day = 0;
        sys(rc, "9人の村に、人狼が2人紛れ込んでいる。ハンターも村にいる。");
        sys(rc, "構成：人狼2・占い師1・騎士1・ハンター1・狂人1・村人3。自分の役職を確認しよう。");
        startNight(rc);
        return null;
      });
    },
  }),

  backToLobby: defineAction({
    description: "ホストが終了したゲームをロビーに戻す",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (!me?.isHost) return "ホストだけが戻せます。";
        if (rc.room.phase !== "ended") return "ゲーム終了後に戻せます。";
        const aiPlayers = rc.players.filter((p) => p.isAi === 1);
        for (const p of aiPlayers) await db.delete(schema.players).where(eq(schema.players.id, p.id));
        rc.players = rc.players.filter((p) => p.isAi !== 1);
        rc.state = freshState();
        rc.room.day = 0;
        setPhase(rc, "lobby");
        sys(rc, "ロビーに戻りました。もう一度遊ぶなら、ホストが開始してください。");
        return null;
      });
    },
  }),

  leaveRoom: defineAction({
    description: "ロビーから退室する",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (!me) return "入室していません。";
        if (rc.room.phase !== "lobby") return "対戦中は退室できません（そのまま閉じて大丈夫です）。";
        await db.delete(schema.players).where(eq(schema.players.id, me.id));
        rc.players = rc.players.filter((p) => p.id !== me.id);
        sys(rc, `${me.name}が退室しました（${rc.players.length}/9人）。`);
        if (me.isHost && rc.players.length) {
          const next = rc.players.find((p) => p.isAi !== 1) ?? rc.players[0];
          if (next) {
            await db.update(schema.players).set({ isHost: 1 }).where(eq(schema.players.id, next.id));
            next.isHost = 1;
            sys(rc, `${next.name}が新しいホストになりました。`);
          }
        }
        return null;
      });
    },
  }),

  kickPlayer: defineAction({
    description: "ホストがロビーのプレイヤーを退室させる",
    request: z.object({ code: codeArg, token: tokenArg, seat: z.number().int().min(0).max(8) }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (!me?.isHost) return "ホストだけが実行できます。";
        if (rc.room.phase !== "lobby") return "対戦中は実行できません。";
        const target = rc.players.find((p) => p.seat === args.seat);
        if (!target || target.id === me.id) return "対象が見つかりません。";
        await db.delete(schema.players).where(eq(schema.players.id, target.id));
        rc.players = rc.players.filter((p) => p.id !== target.id);
        sys(rc, `${target.name}が退室しました（${rc.players.length}/9人）。`);
        return null;
      });
    },
  }),

  rename: defineAction({
    description: "ロビーで表示名を変更する",
    request: z.object({ code: codeArg, token: tokenArg, name: nameArg }),
    response: okState,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return withRoom(ctx, args.code, args.token, async (rc, me) => {
        if (!me) return "入室していません。";
        if (rc.room.phase !== "lobby") return "対戦中は変更できません。";
        await db.update(schema.players).set({ name: args.name }).where(eq(schema.players.id, me.id));
        me.name = args.name;
        return null;
      });
    },
  }),

  nightAction: defineAction({
    description: "夜の行動（占い・護衛・襲撃先）を選ぶ",
    request: z.object({ code: codeArg, token: tokenArg, target: z.number().int().min(0).max(8) }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (forceIfExpired(rc)) return null;
        if (!me) return "入室していません。";
        if (rc.room.phase !== "night") return "今は夜ではありません。";
        const st = rc.state;
        if (!st.alive[me.seat]) return "死亡しているため行動できません。";
        if (!st.alive[args.target] || args.target === me.seat) return "その相手は選べません。";
        const role = st.roles[me.seat];
        if (role === "seer") st.night.seerTarget = args.target;
        else if (role === "knight" && rc.room.day > 1) st.night.knightTarget = args.target;
        else if (role === "wolf" && rc.room.day > 1) {
          if (st.roles[args.target] === "wolf") return "相方の人狼は襲えません。";
          st.night.wolfVotes[String(me.seat)] = args.target;
        } else return "今夜、あなたの行動はありません。";
        maybeAdvance(rc);
        return null;
      });
    },
  }),

  vote: defineAction({
    description: "投票・決選投票で処刑候補を選ぶ",
    request: z.object({ code: codeArg, token: tokenArg, target: z.number().int().min(0).max(8) }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (forceIfExpired(rc)) return null;
        if (!me) return "入室していません。";
        if (rc.room.phase !== "vote" && rc.room.phase !== "runoff") return "今は投票の時間ではありません。";
        const st = rc.state;
        if (!st.alive[me.seat]) return "死亡しているため投票できません。";
        if (!st.alive[args.target] || args.target === me.seat) return "その相手は選べません。";
        if (rc.room.phase === "runoff" && st.runoff) {
          if (!st.runoff.includes(args.target)) return "決選投票の候補から選んでください。";
          const nonCandidates = aliveSeats(rc).filter((s) => !st.runoff?.includes(s));
          if (nonCandidates.length && st.runoff.includes(me.seat)) return "候補者は決選投票に参加できません。";
        }
        st.votes[String(me.seat)] = args.target;
        maybeAdvance(rc);
        return null;
      });
    },
  }),

  hunterShot: defineAction({
    description: "ハンターが道連れにする相手を選ぶ（-1で撃たない）",
    request: z.object({ code: codeArg, token: tokenArg, target: z.number().int().min(-1).max(8) }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (forceIfExpired(rc)) return null;
        if (!me) return "入室していません。";
        if (rc.room.phase !== "hunter" || rc.state.hunterSeat !== me.seat) return "今はあなたの出番ではありません。";
        if (args.target >= 0 && !rc.state.alive[args.target]) return "その相手は選べません。";
        resolveHunter(rc, args.target >= 0 ? args.target : null);
        return null;
      });
    },
  }),

  hostAdvance: defineAction({
    description: "ホストが現在のフェーズを強制的に進める",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (!me?.isHost) return "ホストだけが実行できます。";
        if (!["night", "day", "vote", "runoff", "hunter"].includes(rc.room.phase)) return "進められるフェーズではありません。";
        forceAdvance(rc);
        return null;
      });
    },
  }),

  chat: defineAction({
    description: "チャットを送る（昼の議論／人狼の夜会話／霊界は自動で振り分け）",
    request: z.object({ code: codeArg, token: tokenArg, text: z.string().trim().min(1).max(300) }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (!me) return "入室していません。";
        const phase = rc.room.phase as Phase;
        const st = rc.state;
        if (phase === "lobby" || phase === "ended") {
          say(rc, me.seat, "day", args.text);
          return null;
        }
        if (!st.alive[me.seat]) {
          say(rc, me.seat, "dead", args.text);
          return null;
        }
        if (phase === "night") {
          if (st.roles[me.seat] !== "wolf") return "夜は眠っています。発言できません。";
          say(rc, me.seat, "wolf", args.text);
          return null;
        }
        say(rc, me.seat, "day", args.text);
        return null;
      });
    },
  }),

  claimSeer: defineAction({
    description: "占い師COして結果を公表する（偽COも可）",
    request: z.object({
      code: codeArg, token: tokenArg,
      target: z.number().int().min(0).max(8),
      result: z.enum(["wolf", "human"]),
    }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (!me) return "入室していません。";
        if (!["day", "vote", "runoff"].includes(rc.room.phase)) return "昼の議論中に公表できます。";
        if (!rc.state.alive[me.seat]) return "死亡しているため公表できません。";
        if (args.target === me.seat) return "自分自身は選べません。";
        const already = rc.state.claims.some((c) => c.claimer === me.seat);
        if (!already) say(rc, me.seat, "day", "私が占い師です。結果を公表します。");
        rc.state.claims.push({ claimer: me.seat, target: args.target, result: args.result, day: rc.room.day });
        say(rc, me.seat, "day", `${label(rc, args.target)}は${args.result === "wolf" ? "人狼でした！" : "人間でした。"}`);
        return null;
      });
    },
  }),

  claimHunter: defineAction({
    description: "ハンターCOする",
    request: z.object({ code: codeArg, token: tokenArg }),
    response: okState,
    async handler(ctx, args) {
      return withRoom(ctx, args.code, args.token, (rc, me) => {
        if (!me) return "入室していません。";
        if (!["day", "vote", "runoff"].includes(rc.room.phase)) return "昼の議論中に公表できます。";
        if (!rc.state.alive[me.seat]) return "死亡しているため公表できません。";
        if (!rc.state.claimedHunter.includes(me.seat)) rc.state.claimedHunter.push(me.seat);
        say(rc, me.seat, "day", "私がハンターです。吊るなら、道連れを覚悟してください。");
        return null;
      });
    },
  }),

  // ---------- voice chat (WebRTC signaling relay) ----------
  // Audio itself flows peer-to-peer; the server only relays the small
  // offer/answer/ICE messages and tracks who currently has voice on.
  // Which peers may hear each other (day discussion / wolf night talk /
  // dead channel) is enforced by each sender's client, which only sends
  // its microphone track to seats the game rules allow.
  voiceJoin: defineAction({
    description: "ボイスチャットに参加し、自分のボイス状態を公開する",
    request: z.object({ code: codeArg, token: tokenArg, session: z.string().min(8).max(64) }),
    response: z.object({ ok: z.boolean(), cursor: z.number() }),
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      const me = rc ? meOf(rc, args.token) : null;
      if (!rc || !me || me.isAi === 1) return { ok: false, cursor: 0 };
      const db = ctx.db<typeof schema>();
      await db.update(schema.players)
        .set({ voiceSession: args.session, voiceSeenMs: now(), lastSeenMs: now() })
        .where(eq(schema.players.id, me.id));
      // Drop stale signals: anything addressed to me from before this
      // session, and anything in the room older than ten minutes.
      await db.delete(schema.voiceSignals).where(and(
        eq(schema.voiceSignals.roomId, rc.room.id),
        eq(schema.voiceSignals.toSeat, me.seat),
      ));
      await db.delete(schema.voiceSignals).where(and(
        eq(schema.voiceSignals.roomId, rc.room.id),
        lt(schema.voiceSignals.createdAt, now() - 600_000),
      ));
      const [latest] = await db.select({ id: schema.voiceSignals.id }).from(schema.voiceSignals)
        .where(eq(schema.voiceSignals.roomId, rc.room.id))
        .orderBy(desc(schema.voiceSignals.id)).limit(1);
      ctx.invalidateQueries();
      return { ok: true, cursor: latest?.id ?? 0 };
    },
  }),

  voiceLeave: defineAction({
    description: "ボイスチャットから退出する",
    request: z.object({ code: codeArg, token: tokenArg, session: z.string().min(8).max(64) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      const me = rc ? meOf(rc, args.token) : null;
      if (!rc || !me) return { ok: false };
      if (me.voiceSession === args.session) {
        const db = ctx.db<typeof schema>();
        await db.update(schema.players)
          .set({ voiceSession: null, voiceSeenMs: 0 })
          .where(eq(schema.players.id, me.id));
        ctx.invalidateQueries();
      }
      return { ok: true };
    },
  }),

  voiceSignal: defineAction({
    description: "ボイスチャットの接続メッセージ（offer/answer/ICE）を相手へ中継する",
    request: z.object({
      code: codeArg, token: tokenArg, session: z.string().min(8).max(64),
      toSeat: z.number().int().min(0).max(8),
      kind: z.enum(["hello", "offer", "answer", "ice", "bye"]),
      payload: z.string().max(30_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      const me = rc ? meOf(rc, args.token) : null;
      if (!rc || !me || me.isAi === 1 || me.voiceSession !== args.session) return { ok: false };
      const target = rc.players.find((p) => p.seat === args.toSeat);
      if (!target || target.isAi === 1 || target.id === me.id) return { ok: false };
      const db = ctx.db<typeof schema>();
      await db.insert(schema.voiceSignals).values({
        roomId: rc.room.id, fromSeat: me.seat, toSeat: args.toSeat,
        fromSession: args.session, kind: args.kind, payload: args.payload,
        createdAt: now(),
      });
      return { ok: true };
    },
  }),

  voicePoll: defineAction({
    description: "自分宛てのボイス接続メッセージを受け取る（在席確認も兼ねる）",
    request: z.object({
      code: codeArg, token: tokenArg, session: z.string().min(8).max(64),
      afterId: z.number().int().min(0),
    }),
    response: z.object({
      ok: z.boolean(),
      signals: z.array(z.object({
        id: z.number(), fromSeat: z.number(), fromSession: z.string(),
        kind: z.string(), payload: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const rc = await loadRoom(ctx, args.code);
      const me = rc ? meOf(rc, args.token) : null;
      if (!rc || !me || me.voiceSession !== args.session) return { ok: false, signals: [] };
      const db = ctx.db<typeof schema>();
      if (now() - me.voiceSeenMs > 4_000) {
        await db.update(schema.players)
          .set({ voiceSeenMs: now() })
          .where(eq(schema.players.id, me.id));
      }
      const rows = await db.select().from(schema.voiceSignals).where(and(
        eq(schema.voiceSignals.roomId, rc.room.id),
        eq(schema.voiceSignals.toSeat, me.seat),
        gt(schema.voiceSignals.id, args.afterId),
      )).orderBy(asc(schema.voiceSignals.id)).limit(100);
      return {
        ok: true,
        signals: rows.map((r) => ({
          id: r.id, fromSeat: r.fromSeat, fromSession: r.fromSession,
          kind: r.kind, payload: r.payload,
        })),
      };
    },
  }),
} satisfies ActionsModule;
