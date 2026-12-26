// Minimal in-memory data layer with a drizzle-like query surface.
//
// The original Muse Space version used drizzle-orm over SQLite. This
// standalone port keeps the game logic (actions.ts) unchanged and swaps
// the storage underneath: tables are plain arrays, optionally persisted
// to a JSON file (DATA_FILE env var) so rooms survive a restart on
// hosts with a persistent disk. Without DATA_FILE everything is
// in-memory only and rooms disappear when the process restarts.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface Column {
  table: string;
  key: string;
}
export interface Table {
  name: string;
  columns: Record<string, Column>;
  defaults: Record<string, unknown>;
}

function table(name: string, defaults: Record<string, unknown>): Table & Record<string, Column> {
  const t = { name, columns: {} as Record<string, Column>, defaults } as Table & Record<string, Column>;
  for (const key of Object.keys(defaults)) {
    const col: Column = { table: name, key };
    t.columns[key] = col;
    // "name" is also a column (players.name); keep Table.name intact and
    // let column access go through t.columns for that one.
    if (key !== "name") t[key] = col;
  }
  return t;
}

// Column defaults double as the column list; `id` is auto-assigned.
export const schema = {
  rooms: table("rooms", {
    id: 0, code: "", phase: "lobby", day: 0, deadlineMs: null,
    aiFill: 0, stateJson: "{}", createdAt: 0, updatedAt: 0,
  }),
  players: table("players", {
    id: 0, roomId: 0, seat: 0, name: "", tokenHash: "", museId: null,
    isHost: 0, isAi: 0, lastSeenMs: 0, voiceSession: null, voiceSeenMs: 0,
  }),
  messages: table("messages", {
    id: 0, roomId: 0, seat: null, channel: "system", targetSeat: null,
    text: "", createdAt: 0,
  }),
  voiceSignals: table("voiceSignals", {
    id: 0, roomId: 0, fromSeat: 0, toSeat: 0, fromSession: "",
    kind: "", payload: "", createdAt: 0,
  }),
};

type Row = Record<string, unknown>;
type Cond = (row: Row) => boolean;

const DATA_FILE = process.env.DATA_FILE || "";
const store: Record<string, Row[]> = { rooms: [], players: [], messages: [], voiceSignals: [] };
const counters: Record<string, number> = { rooms: 1, players: 1, messages: 1, voiceSignals: 1 };

if (DATA_FILE) {
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8")) as {
      store: Record<string, Row[]>; counters: Record<string, number>;
    };
    for (const k of Object.keys(store)) store[k] = parsed.store[k] ?? [];
    Object.assign(counters, parsed.counters);
    console.log(`[db] loaded ${DATA_FILE}`);
  } catch {
    console.log(`[db] starting fresh (no readable ${DATA_FILE})`);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave() {
  if (!DATA_FILE || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      mkdirSync(dirname(DATA_FILE), { recursive: true });
      writeFileSync(DATA_FILE, JSON.stringify({ store, counters }));
    } catch (e) {
      console.error("[db] save failed", e);
    }
  }, 250);
}

export const eq = (col: Column, val: unknown): Cond => (row) => row[col.key] === val;
export const gt = (col: Column, val: number): Cond => (row) => (row[col.key] as number) > val;
export const lt = (col: Column, val: number): Cond => (row) => (row[col.key] as number) < val;
export const and = (...conds: Cond[]): Cond => (row) => conds.every((c) => c(row));
export const asc = (col: Column) => ({ col, dir: 1 as const });
export const desc = (col: Column) => ({ col, dir: -1 as const });
type Order = ReturnType<typeof asc>;

class SelectQuery implements PromiseLike<Row[]> {
  private cond: Cond | null = null;
  private order: Order | null = null;
  private lim: number | null = null;
  constructor(private t: Table, private projection: Record<string, Column> | null) {}
  where(cond: Cond) { this.cond = cond; return this; }
  orderBy(order: Order) { this.order = order; return this; }
  limit(n: number) { this.lim = n; return this; }
  private run(): Row[] {
    let rows = store[this.t.name]!.filter((r) => !this.cond || this.cond(r));
    if (this.order) {
      const { col, dir } = this.order;
      rows = [...rows].sort((a, b) => dir * (((a[col.key] as number) ?? 0) - ((b[col.key] as number) ?? 0)));
    }
    if (this.lim != null) rows = rows.slice(0, this.lim);
    if (this.projection) {
      const proj = this.projection;
      return rows.map((r) => Object.fromEntries(Object.entries(proj).map(([k, c]) => [k, r[c.key]])));
    }
    return rows.map((r) => ({ ...r }));
  }
  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }
}

export const db = {
  select(projection?: Record<string, Column>) {
    return { from: (t: Table) => new SelectQuery(t, projection ?? null) };
  },
  insert(t: Table) {
    return {
      values(v: Row | Row[]) {
        const list = Array.isArray(v) ? v : [v];
        const inserted = list.map((item) => {
          const row: Row = { ...t.defaults, ...item, id: counters[t.name]!++ };
          store[t.name]!.push(row);
          return { ...row };
        });
        scheduleSave();
        return {
          returning: async () => inserted,
          then: (res: (v: Row[]) => unknown, rej?: (e: unknown) => unknown) =>
            Promise.resolve(inserted).then(res, rej),
        };
      },
    };
  },
  update(t: Table) {
    return {
      set(patch: Row) {
        return {
          where: async (cond: Cond) => {
            for (const row of store[t.name]!) if (cond(row)) Object.assign(row, patch);
            scheduleSave();
          },
        };
      },
    };
  },
  delete(t: Table) {
    return {
      where: async (cond: Cond) => {
        store[t.name] = store[t.name]!.filter((r) => !cond(r));
        scheduleSave();
      },
    };
  },
};

// Periodic cleanup so a long-lived process does not accumulate rooms.
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const deadRooms = new Set(
    store.rooms!.filter((r) => (r.updatedAt as number) < cutoff).map((r) => r.id),
  );
  if (deadRooms.size === 0) return;
  store.rooms = store.rooms!.filter((r) => !deadRooms.has(r.id));
  store.players = store.players!.filter((r) => !deadRooms.has(r.roomId));
  store.messages = store.messages!.filter((r) => !deadRooms.has(r.roomId));
  store.voiceSignals = store.voiceSignals!.filter((r) => !deadRooms.has(r.roomId));
  scheduleSave();
}, 60 * 60 * 1000).unref?.();
