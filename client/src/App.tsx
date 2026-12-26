import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { newId, storage } from "./safe";

// Standalone port: FIELDS only carried form-field metadata in the Space
// version; plain inputs work the same here.
const FIELDS: Record<string, Record<string, Record<string, never>>> = new Proxy(
  {},
  { get: () => new Proxy({}, { get: () => ({}) }) },
);
import { VillageScene, SEAT_COLORS, type ScenePlayer } from "./scene";
import { useVoiceChat } from "./voice";



type State = NonNullable<ApiResponse<typeof api, "getState">["state"]>;
type Player = State["players"][number];

const ROLE_INFO: Record<string, { name: string; desc: string; cls: string }> = {
  wolf: { name: "人狼", desc: "夜に村人を襲撃する。相方と協力し、村を滅ぼそう。夜は相方とだけ会話できる。", cls: "text-red-300" },
  seer: { name: "占い師", desc: "夜に一人を占い、人狼かどうかが分かる。結果をいつ公表するかが鍵。", cls: "text-sky-300" },
  knight: { name: "騎士", desc: "夜に一人を護衛し、人狼の襲撃から守る（自分は守れない）。", cls: "text-emerald-300" },
  hunter: { name: "ハンター", desc: "襲撃・処刑で死亡したとき、生存者一人を道連れに撃つことができる。", cls: "text-amber-300" },
  madman: { name: "狂人", desc: "人狼陣営。人狼が誰かは知らないが、村を混乱させて人狼の勝利を目指す。占いでは人間と出る。", cls: "text-purple-300" },
  villager: { name: "村人", desc: "能力はない。議論と投票で人狼を見つけ出そう。", cls: "text-stone-200" },
};

function getToken(): string {
  let t = storage.get("werewolf-token");
  if (!t) {
    t = newId();
    storage.set("werewolf-token", t);
  }
  return t;
}

export function App() {
  const queryClient = useQueryClient();
  const [token] = useState(getToken);
  const [name, setName] = useState(() => storage.get("werewolf-name") ?? "");
  const [codeInput, setCodeInput] = useState("");
  const [code, setCode] = useState<string | null>(() => storage.get("werewolf-room"));
  const [notice, setNotice] = useState("");
  const [pendingTarget, setPendingTarget] = useState<number | null>(null);
  const [chatText, setChatText] = useState("");
  const [claimTarget, setClaimTarget] = useState<number | "">("");
  const [claimResult, setClaimResult] = useState<"wolf" | "human">("wolf");
  const [showClaim, setShowClaim] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());
  const sceneHostRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<VillageScene | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const lastPhaseRef = useRef<string>("");
  const lastMsgIdRef = useRef(0);

  const stateQuery = useQuery({
    queryKey: ["room", code, token],
    queryFn: () => api.getState({ code: code as string, token }),
    enabled: !!code,
    refetchInterval: 2000,
  });
  const state: State | null = stateQuery.data?.state ?? null;
  const phase = state?.phase ?? "lobby";
  const me = state?.you ?? null;
  const myPlayer = state?.players.find((p) => p.seat === me?.seat) ?? null;

  // Voice chat: who may hear whom follows the same rules as text chat.
  const voicePeers = useMemo(
    () => (state?.players ?? []).map((p) => ({ seat: p.seat, voiceOn: p.voiceOn, session: p.voiceSession })),
    [state],
  );
  const canTalkTo = (seat: number): boolean => {
    if (!state || !me || seat === me.seat) return false;
    const other = state.players.find((p) => p.seat === seat);
    if (!other || other.isAi) return false;
    if (phase === "lobby" || phase === "ended") return true;
    if (myPlayer && !myPlayer.alive) return !other.alive;
    if (phase === "night") return me.role === "wolf" && seat === me.wolfPartner;
    return other.alive;
  };
  const voice = useVoiceChat({
    code,
    token,
    mySeat: me?.seat ?? null,
    peers: voicePeers,
    canTalkTo,
    talkKey: `${phase}|${me?.seat}|${me?.role}|${me?.wolfPartner}|${state?.players.map((p) => (p.alive ? 1 : 0)).join("")}`,
  });
  const voiceChannelLabel = phase === "lobby" || phase === "ended"
    ? "全員と通話できます"
    : myPlayer && !myPlayer.alive
      ? "霊界：死亡した人同士で話せます"
      : phase === "night"
        ? me?.role === "wolf" ? "人狼同士の夜会話" : "夜の間は誰の声も聞こえません"
        : "生存者同士で議論できます";

  const applyResult = (res: ApiResponse<typeof api, "getState">) => {
    if (res.error) setNotice(res.error);
    else setNotice("");
    if (res.state) {
      queryClient.setQueryData(["room", res.state.code, token], res);
      setCode(res.state.code);
      storage.set("werewolf-room", res.state.code);
    }
  };
  const mut = <T,>(fn: (args: T) => Promise<ApiResponse<typeof api, "getState">>) =>
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useMutation({ mutationFn: fn, onSuccess: applyResult, onError: () => setNotice("通信に失敗しました。") });

  const createRoom = mut((n: string) => api.createRoom({ name: n, token }));
  const joinRoom = mut((c: string) => api.joinRoom({ code: c, name: name.trim(), token }));
  const startGame = mut(() => api.startGame({ code: code as string, token }));
  const backToLobby = mut(() => api.backToLobby({ code: code as string, token }));
  const leaveRoom = useMutation({
    mutationFn: () => api.leaveRoom({ code: code as string, token }),
    onSuccess: (res) => {
      if (res.ok) {
        setCode(null);
        storage.remove("werewolf-room");
        setNotice("");
      } else applyResult(res);
    },
  });
  const setAiFill = mut((v: boolean) => api.setAiFill({ code: code as string, token, aiFill: v }));
  const kick = mut((seat: number) => api.kickPlayer({ code: code as string, token, seat }));
  const nightAction = mut((target: number) => api.nightAction({ code: code as string, token, target }));
  const vote = mut((target: number) => api.vote({ code: code as string, token, target }));
  const hunterShot = mut((target: number) => api.hunterShot({ code: code as string, token, target }));
  const hostAdvance = mut(() => api.hostAdvance({ code: code as string, token }));
  const chat = useMutation({
    mutationFn: (text: string) => api.chat({ code: code as string, token, text }),
    onSuccess: (res) => { applyResult(res); if (res.ok) setChatText(""); },
    onError: () => setNotice("送信に失敗しました。"),
  });
  const claimSeer = mut(() => api.claimSeer({
    code: code as string, token, target: claimTarget as number, result: claimResult,
  }));
  const claimHunter = mut(() => api.claimHunter({ code: code as string, token }));

  useEffect(() => { clearTimeout((window as unknown as { __bootTimer?: number }).__bootTimer); }, []);

  // Heartbeat + deadline ticking
  useEffect(() => {
    if (!code) return;
    const id = setInterval(() => { void api.heartbeat({ code, token }).catch(() => {}); }, 8000);
    void api.heartbeat({ code, token }).catch(() => {});
    return () => clearInterval(id);
  }, [code, token]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, []);

  const serverOffset = state ? state.serverNow - nowMs : 0;
  const remainSec = state?.deadlineMs
    ? Math.max(0, Math.ceil((state.deadlineMs - (nowMs + serverOffset)) / 1000))
    : null;
  useEffect(() => {
    if (code && remainSec === 0 && state?.deadlineMs) {
      void api.heartbeat({ code, token }).then(() =>
        queryClient.invalidateQueries({ queryKey: ["room", code, token] })).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remainSec === 0, code]);

  // Phase change: reset pending, vibrate
  useEffect(() => {
    if (phase !== lastPhaseRef.current) {
      if (lastPhaseRef.current) navigator.vibrate?.(120);
      lastPhaseRef.current = phase;
      setPendingTarget(null);
      setShowClaim(false);
    }
  }, [phase]);

  // 3D scene lifecycle
  useEffect(() => {
    if (!sceneHostRef.current || sceneRef.current) return;
    try {
      const scene = new VillageScene(sceneHostRef.current);
      scene.onSelect = (seat) => setPendingTarget(seat);
      sceneRef.current = scene;
    } catch {
      setNotice("3D描画を開始できませんでした。下のパネルだけで遊べます。");
    }
    return () => {
      sceneRef.current?.dispose();
      sceneRef.current = null;
    };
  }, []);

  const scenePlayers: ScenePlayer[] = useMemo(() => {
    const bySeat = new Map((state?.players ?? []).map((p) => [p.seat, p]));
    return Array.from({ length: 9 }, (_, seat) => {
      const p = bySeat.get(seat);
      const revealed = p?.revealedRole ? ROLE_INFO[p.revealedRole]?.name : null;
      const sub = !p ? ""
        : phase !== "lobby" && !p.alive ? (revealed ?? "✕")
        : revealed ?? (me?.seat === seat ? "★あなた" : p.isAi ? "AI" : "");
      const wolfEars = !!me && me.role === "wolf" && (seat === me.seat || seat === me.wolfPartner)
        || p?.revealedRole === "wolf";
      return {
        seat, name: p?.name ?? "", sub,
        present: !!p, alive: p?.alive ?? true, wolfEars: !!wolfEars,
      };
    });
  }, [state, me, phase]);

  const lastMsg = state?.messages[state.messages.length - 1];
  useEffect(() => {
    const talking = lastMsg && lastMsg.id !== lastMsgIdRef.current ? lastMsg.seat : null;
    if (lastMsg) lastMsgIdRef.current = lastMsg.id;
    sceneRef.current?.update(
      scenePlayers,
      phase === "night" || phase === "lobby" || phase === "ended",
      pendingTarget ?? -1,
      talking,
    );
  }, [scenePlayers, phase, pendingTarget, lastMsg]);

  // Chat autoscroll
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages.length]);

  const aliveCount = state?.players.filter((p) => p.alive).length ?? 0;
  const phaseLabel = !state ? "人狼の村"
    : phase === "lobby" ? `ロビー ${state.players.length}/9人`
    : phase === "night" ? `${state.day === 1 ? "初日" : `${state.day}日目`}の夜`
    : phase === "day" ? `${state.day}日目の昼・議論`
    : phase === "vote" ? `${state.day}日目・投票`
    : phase === "runoff" ? "決選投票"
    : phase === "hunter" ? "ハンターの反撃"
    : state.winner === "village" ? "村人陣営の勝利" : "人狼陣営の勝利";

  const canChat = !!me && (phase === "lobby" || phase === "ended" || !myPlayer?.alive
    || phase !== "night" || me.role === "wolf");
  const chatPlaceholder = !me ? "入室すると発言できます"
    : phase === "lobby" ? "ロビーで話そう"
    : phase === "ended" ? "感想戦どうぞ"
    : myPlayer && !myPlayer.alive ? "霊界の会話（死亡者だけに見えます）"
    : phase === "night" ? (me.role === "wolf" ? "相方の人狼だけに見える会話" : "夜は眠っています")
    : "議論しよう";

  const submitName = (fn: () => void) => {
    if (!name.trim()) { setNotice("名前を入力してください。"); return; }
    storage.set("werewolf-name", name.trim());
    fn();
  };

  const targetGrid = (opts: {
    candidates?: number[] | null;
    excludeSelf?: boolean;
    excludeWolfPartner?: boolean;
    current: number | null;
  }) => (
    <div className="grid grid-cols-3 gap-2">
      {(state?.players ?? [])
        .filter((p) => p.alive)
        .filter((p) => !opts.candidates || opts.candidates.includes(p.seat))
        .map((p) => {
          const disabled = (opts.excludeSelf !== false && p.seat === me?.seat)
            || (opts.excludeWolfPartner && p.seat === me?.wolfPartner);
          const selected = pendingTarget === p.seat;
          const submitted = opts.current === p.seat;
          return (
            <button
              key={p.seat}
              type="button"
              disabled={disabled}
              aria-label={`${p.seat + 1}番 ${p.name}を選ぶ`}
              onClick={() => setPendingTarget(p.seat)}
              className={`flex min-h-11 items-center gap-1.5 rounded-xl border px-2 py-1.5 text-left text-sm transition ${
                selected ? "border-amber-300 bg-amber-300/20" : "border-white/15 bg-white/5"
              } ${disabled ? "opacity-35" : "active:bg-white/15"}`}
            >
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-black text-[#0b1026]"
                style={{ background: SEAT_COLORS[p.seat] }}
              >{p.seat + 1}</span>
              <span className="min-w-0 flex-1 truncate font-bold">{p.name}</span>
              {submitted && <span className="shrink-0 text-xs text-amber-300">選択中</span>}
            </button>
          );
        })}
    </div>
  );

  const playerChip = (p: Player) => (
    <div
      key={p.seat}
      className={`flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs ${
        voice.speaking.has(p.seat)
          ? "bg-emerald-400/25 ring-1 ring-emerald-300"
          : p.alive ? "bg-white/5" : "bg-black/30 opacity-55"
      }`}
    >
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-black text-[#0b1026]"
        style={{ background: SEAT_COLORS[p.seat] }}
      >{p.seat + 1}</span>
      <span className="min-w-0 flex-1 truncate font-bold">
        {p.name}
        
      </span>
      {p.isHost && <span className="shrink-0 rounded bg-amber-300/20 px-1 text-[10px] font-bold text-amber-200" title="ホスト">主</span>}
      {p.isAi && <span className="shrink-0 rounded bg-sky-300/20 px-1 text-[10px] text-sky-200">AI</span>}
      {p.voiceOn && (
        <span className={`shrink-0 rounded px-1 text-[10px] font-bold ${
          voice.speaking.has(p.seat) ? "bg-emerald-400 text-[#0b1026]" : "bg-emerald-400/20 text-emerald-200"
        }`} title="ボイスチャット参加中">声</span>
      )}
      {phase !== "lobby" && !p.alive && <span className="shrink-0 text-red-300">✕</span>}
      {p.revealedRole && (
        <span className={`shrink-0 font-bold ${ROLE_INFO[p.revealedRole]?.cls ?? ""}`}>
          {ROLE_INFO[p.revealedRole]?.name}
        </span>
      )}
      {!p.isAi && me?.seat !== p.seat && (
        <span className={`h-2 w-2 shrink-0 rounded-full ${p.online ? "bg-emerald-400" : "bg-stone-600"}`}
          aria-label={p.online ? "オンライン" : "オフライン"} />
      )}
      {phase === "lobby" && me?.isHost && p.seat !== me.seat && (
        <button
          type="button"
          aria-label={`${p.name}を退室させる`}
          onClick={() => kick.mutate(p.seat)}
          className="shrink-0 rounded px-1 text-stone-400"
        >✕</button>
      )}
    </div>
  );

  const voicePanel = () => {
    if (!state || !me) return null;
    // Include yourself as soon as the mic is on locally, even before the
    // server state echoes it back.
    const inVoice = state.players.filter(
      (p) => p.voiceOn || (voice.joined && p.seat === me.seat));
    return (
      <section
        aria-label="ボイスチャット"
        className="space-y-2.5 rounded-2xl border border-emerald-300/25 bg-emerald-400/5 p-3.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          <svg viewBox="0 0 24 24" className="h-5 w-5 text-emerald-300" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" x2="12" y1="19" y2="22" />
          </svg>
          <h2 className="font-black">ボイスチャット</h2>
          <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs text-stone-200">
            {voiceChannelLabel}
          </span>
          <span className="flex-1" />
          <span className="text-xs text-stone-400">参加中 {inVoice.length}人</span>
        </div>

        {inVoice.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {inVoice.map((p) => (
              <span
                key={p.seat}
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-bold ${
                  voice.speaking.has(p.seat)
                    ? "bg-emerald-400 text-[#0b1026]"
                    : "bg-white/10 text-stone-200"
                }`}
              >
                <span
                  className="flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-black text-[#0b1026]"
                  style={{ background: SEAT_COLORS[p.seat] }}
                >{p.seat + 1}</span>
                {p.name}
                {p.seat === me.seat
                  ? <span className="font-normal opacity-80">（あなた{voice.muted ? "・ミュート中" : ""}）</span>
                  : voice.joined && !voice.connected.has(p.seat)
                    ? <span className="font-normal opacity-70">接続中…</span>
                    : null}
              </span>
            ))}
          </div>
        )}

        {voice.error && (
          <p role="alert" className="rounded-xl border border-red-400/40 bg-red-500/10 px-3 py-2 text-sm leading-relaxed text-red-100">
            {voice.error}
          </p>
        )}
        {!voice.joined && voice.micBlocked && !voice.error && (
          <p role="status" className="rounded-xl border border-amber-300/40 bg-amber-300/10 px-3 py-2 text-sm leading-relaxed text-amber-100">
            この表示方法（アプリ内の埋め込み表示）ではマイクがブロックされていて、
            ブラウザで許可しても有効になりません。公開リンクをブラウザ（ChromeやSafari）で
            直接開くとボイスチャットに参加できます。この画面ではテキストチャットで遊べます。
          </p>
        )}
        {voice.notice && (
          <p role="status" className="rounded-xl border border-amber-300/40 bg-amber-300/10 px-3 py-2 text-sm text-amber-100">
            {voice.notice}
          </p>
        )}
        {voice.joined && (
          <p role="status" className={`text-xs font-bold ${voice.micLive ? "text-emerald-300" : "text-amber-200"}`}>
            {voice.muted
              ? "マイクは有効です（ミュート中）"
              : voice.micLive
                ? "マイクは有効です。話すとあなたの名前が光ります。"
                : "マイク信号が届いていません。マイクの接続やOS側のミュートを確認してください。"}
          </p>
        )}

        {!voice.joined ? (
          <>
            <button
              type="button"
              disabled={voice.joining}
              onClick={() => void voice.join()}
              className="min-h-12 w-full rounded-2xl bg-emerald-400 text-base font-black text-[#0b1026] disabled:opacity-50"
            >
              {voice.joining
                ? "マイクを準備しています…"
                : voice.error
                  ? "もう一度ボイスチャットに参加する"
                  : "ボイスチャットに参加する"}
            </button>
            {voice.joining && (
              <button
                type="button"
                onClick={voice.cancelJoin}
                className="min-h-11 w-full rounded-xl border border-white/20 text-sm font-bold text-stone-200"
              >
                キャンセルする
              </button>
            )}
            <p className="text-xs leading-relaxed text-stone-400">
              マイクの許可が必要です。許可ダイアログが出ないときは、このページを
              開いた状態でアドレスバーのアイコンからサイト設定を開き、マイクを
              許可してください（許可すると自動で有効になります）。
              許可済みなのに使えないときは、OSのマイク許可
              （スマホではこのアプリ自体のマイク許可）も確認してください。
              聞こえる相手は自動で切り替わります：
              昼は生存者同士、夜は人狼同士だけ、死亡後は霊界（死亡者同士）で話せます。
              イヤホンの使用がおすすめです。
            </p>
          </>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              aria-pressed={voice.muted}
              onClick={voice.toggleMute}
              className={`min-h-11 rounded-xl text-sm font-black ${
                voice.muted ? "bg-red-400 text-[#0b1026]" : "bg-white/10 text-stone-100"
              }`}
            >
              {voice.muted ? "ミュート中" : "ミュートする"}
            </button>
            <button
              type="button"
              aria-pressed={voice.deafened}
              onClick={voice.toggleDeafen}
              className={`min-h-11 rounded-xl text-sm font-black ${
                voice.deafened ? "bg-red-400 text-[#0b1026]" : "bg-white/10 text-stone-100"
              }`}
            >
              {voice.deafened ? "音声オフ中" : "音声を切る"}
            </button>
            <button
              type="button"
              onClick={voice.leave}
              className="min-h-11 rounded-xl border border-white/20 text-sm font-bold text-stone-200"
            >
              退出する
            </button>
          </div>
        )}
      </section>
    );
  };

  const actionPanel = () => {
    if (!state) return null;
    if (!me) {
      return (
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4 text-sm">
          <p className="font-bold">観戦中です</p>
          <p className="mt-1 text-stone-300">
            {phase === "lobby" ? "名前を入れて入室すると参加できます。" : "対戦中です。次のゲームから参加できます。"}
          </p>
          {phase === "lobby" && (
            <div className="mt-3 flex gap-2">
              <input
                aria-label="名前" {...FIELDS.joinRoom.name} value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="名前"
                className="min-h-11 flex-1 rounded-xl border border-white/15 bg-black/30 px-3"
              />
              <button type="button" className="min-h-11 rounded-xl bg-amber-400 px-4 font-black text-[#0b1026]"
                onClick={() => submitName(() => joinRoom.mutate(state.code))}>
                入室する
              </button>
            </div>
          )}
        </div>
      );
    }

    if (phase === "lobby") {
      const count = state.players.length;
      const canStart = count === 9 || state.aiFill;
      return (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2 rounded-2xl border border-amber-300/30 bg-amber-300/10 px-4 py-3">
            <div>
              <p className="text-xs text-amber-200">ルームコード（友達に伝えよう）</p>
              <p className="text-3xl font-black tracking-[0.3em]">{state.code}</p>
            </div>
            <button
              type="button"
              className="min-h-11 rounded-xl bg-white/10 px-3 text-sm font-bold"
              onClick={() => {
                void navigator.clipboard?.writeText(state.code).then(
                  () => setNotice("コードをコピーしました。"),
                  () => setNotice("コピーできませんでした。コードを直接伝えてください。"),
                );
              }}
            >コードをコピー</button>
          </div>
          <p className="text-sm text-stone-300">
            9人集まったらホストが開始できます（現在 {count}/9人）。
            構成は人狼2・占い師1・騎士1・ハンター1・狂人1・村人3。
          </p>
          {me.isHost ? (
            <>
              <label className="flex min-h-11 cursor-pointer items-center justify-between rounded-xl border border-white/10 bg-white/5 px-3 text-sm">
                <span>足りない席をAIで補充して開始できるようにする</span>
                <input
                  type="checkbox" checked={state.aiFill} aria-label="AI補充"
                  onChange={(e) => setAiFill.mutate(e.target.checked)}
                  className="h-6 w-6 accent-amber-400"
                />
              </label>
              <button
                type="button" disabled={!canStart || startGame.isPending}
                onClick={() => startGame.mutate(undefined)}
                className="min-h-12 w-full rounded-2xl bg-amber-400 text-lg font-black text-[#0b1026] disabled:opacity-40"
              >
                {canStart ? "ゲーム開始" : `あと${9 - count}人必要です`}
              </button>
            </>
          ) : (
            <p className="rounded-xl bg-white/5 px-3 py-2 text-sm text-stone-300">
              ホストの開始を待っています…
            </p>
          )}
          <button type="button" onClick={() => leaveRoom.mutate()}
            className="min-h-11 w-full rounded-xl border border-white/15 text-sm text-stone-300">
            退室する
          </button>
        </div>
      );
    }

    if (phase === "ended") {
      return (
        <div className="space-y-3">
          <div className={`rounded-2xl border p-4 text-center ${
            state.winner === "village" ? "border-sky-300/40 bg-sky-400/10" : "border-red-400/40 bg-red-500/10"}`}>
            <p className="text-2xl font-black">
              {state.winner === "village" ? "村人陣営の勝利" : "人狼陣営の勝利"}
            </p>
            <p className="mt-1 text-sm text-stone-300">
              {state.winner === "village" ? "村に平和が戻った。" : "村は人狼に支配された……"}
            </p>
          </div>
          {me.isHost && (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => startGame.mutate(undefined)}
                className="min-h-12 rounded-2xl bg-amber-400 font-black text-[#0b1026]">
                同じメンバーでもう一戦
              </button>
              <button type="button" onClick={() => backToLobby.mutate(undefined)}
                className="min-h-12 rounded-2xl border border-white/20 font-bold">
                ロビーに戻る
              </button>
            </div>
          )}
        </div>
      );
    }

    const dead = myPlayer && !myPlayer.alive;
    if (dead && phase !== "hunter") {
      return (
        <p className="rounded-2xl border border-white/10 bg-white/5 p-4 text-sm text-stone-300">
          あなたは死亡しました。霊界チャットで見守りましょう（生存者には見えません）。
        </p>
      );
    }

    if (phase === "night") {
      const role = me.role;
      const isActor = role === "seer" || (state.day > 1 && (role === "knight" || role === "wolf"));
      if (!isActor) {
        return (
          <p className="rounded-2xl border border-white/10 bg-white/5 p-4 text-sm text-stone-300">
            {state.day === 1 && role === "wolf"
              ? `初日の夜は襲撃できません。相方の人狼は ${me.wolfPartner != null ? `${me.wolfPartner + 1}番 ${state.players.find((p) => p.seat === me.wolfPartner)?.name}` : "—"} です。下のチャットで作戦を立てよう。`
              : "夜が明けるのを待っています……"}
            <span className="mt-1 block text-xs text-stone-400">
              行動済み {state.progress.done}/{state.progress.required}人
            </span>
          </p>
        );
      }
      const prompt = role === "seer" ? "占い師の力：誰を占いますか？"
        : role === "knight" ? "騎士の護衛：今夜、誰を守りますか？"
        : "人狼の襲撃：今夜、誰を襲いますか？（相方と多数決）";
      return (
        <div className="space-y-3">
          <p className="font-bold">{prompt}</p>
          {targetGrid({ current: me.nightChoice, excludeWolfPartner: role === "wolf" })}
          <button
            type="button" disabled={pendingTarget == null || nightAction.isPending}
            onClick={() => pendingTarget != null && nightAction.mutate(pendingTarget)}
            className="min-h-12 w-full rounded-2xl bg-indigo-400 font-black text-[#0b1026] disabled:opacity-40"
          >
            {me.nightChoice != null ? "選択を変更する" : "決定する"}
          </button>
          <p className="text-xs text-stone-400">
            行動済み {state.progress.done}/{state.progress.required}人。全員決まると夜が明けます。3Dの人物をタップしても選べます。
          </p>
        </div>
      );
    }

    if (phase === "day") {
      return (
        <div className="space-y-3">
          <p className="text-sm text-stone-300">
            議論の時間です。占い結果の公表や疑いをチャットで伝え合おう。
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setShowClaim((v) => !v)}
              className="min-h-11 rounded-xl bg-sky-400/20 px-3 text-sm font-bold text-sky-200">
              占い師CO・結果公表
            </button>
            <button type="button" onClick={() => claimHunter.mutate(undefined)}
              className="min-h-11 rounded-xl bg-amber-400/20 px-3 text-sm font-bold text-amber-200">
              ハンターCO
            </button>
            {me.isHost && (
              <button type="button" onClick={() => hostAdvance.mutate(undefined)}
                className="min-h-11 rounded-xl bg-amber-400 px-3 text-sm font-black text-[#0b1026]">
                議論を終えて投票へ
              </button>
            )}
          </div>
          {showClaim && (
            <div className="space-y-2 rounded-2xl border border-sky-300/30 bg-sky-400/10 p-3">
              <div className="flex gap-2">
                <select
                  aria-label="占った相手" value={claimTarget}
                  onChange={(e) => setClaimTarget(e.target.value === "" ? "" : Number(e.target.value))}
                  className="min-h-11 flex-1 rounded-xl border border-white/15 bg-[#141a33] px-2"
                >
                  <option value="">占った相手を選ぶ</option>
                  {state.players.filter((p) => p.seat !== me.seat).map((p) => (
                    <option key={p.seat} value={p.seat}>{p.seat + 1}番 {p.name}</option>
                  ))}
                </select>
                <select
                  aria-label="占い結果" value={claimResult}
                  onChange={(e) => setClaimResult(e.target.value as "wolf" | "human")}
                  className="min-h-11 rounded-xl border border-white/15 bg-[#141a33] px-2"
                >
                  <option value="wolf">人狼だった</option>
                  <option value="human">人間だった</option>
                </select>
              </div>
              <button
                type="button" disabled={claimTarget === ""}
                onClick={() => { claimSeer.mutate(undefined); setShowClaim(false); }}
                className="min-h-11 w-full rounded-xl bg-sky-400 font-black text-[#0b1026] disabled:opacity-40"
              >
                公表する
              </button>
              <p className="text-xs text-stone-400">本物の占い師でなくても公表できます（偽CO）。</p>
            </div>
          )}
        </div>
      );
    }

    if (phase === "vote" || phase === "runoff") {
      const amCandidate = phase === "runoff" && state.runoff?.includes(me.seat);
      const nonCandidates = state.players.filter((p) => p.alive && !state.runoff?.includes(p.seat));
      if (amCandidate && nonCandidates.length) {
        return (
          <p className="rounded-2xl border border-white/10 bg-white/5 p-4 text-sm text-stone-300">
            あなたは決選投票の候補者です。他の人の投票を待っています（{state.progress.done}/{state.progress.required}人）。
          </p>
        );
      }
      return (
        <div className="space-y-3">
          <p className="font-bold">
            {phase === "runoff" ? "決選投票：候補から処刑する人を選んでください" : "誰に投票しますか？"}
          </p>
          {targetGrid({ candidates: phase === "runoff" ? state.runoff : null, current: me.voteChoice })}
          <button
            type="button" disabled={pendingTarget == null || vote.isPending}
            onClick={() => pendingTarget != null && vote.mutate(pendingTarget)}
            className="min-h-12 w-full rounded-2xl bg-red-400 font-black text-[#0b1026] disabled:opacity-40"
          >
            {me.voteChoice != null ? "投票先を変更する" : "投票する"}
          </button>
          <p className="text-xs text-stone-400">
            投票済み {state.progress.done}/{state.progress.required}人。全員投票すると結果が出ます。
          </p>
        </div>
      );
    }

    if (phase === "hunter") {
      if (state.hunterSeat !== me.seat) {
        const hunter = state.players.find((p) => p.seat === state.hunterSeat);
        return (
          <p className="rounded-2xl border border-amber-300/30 bg-amber-300/10 p-4 text-sm">
            {hunter ? `${hunter.seat + 1}番 ${hunter.name}` : "ハンター"}が最後の一発を構えている……
          </p>
        );
      }
      return (
        <div className="space-y-3">
          <p className="font-bold">ハンターの道連れ：誰を撃ちますか？</p>
          {targetGrid({ current: null })}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button" disabled={pendingTarget == null || hunterShot.isPending}
              onClick={() => pendingTarget != null && hunterShot.mutate(pendingTarget)}
              className="min-h-12 rounded-2xl bg-amber-400 font-black text-[#0b1026] disabled:opacity-40"
            >
              撃つ
            </button>
            <button
              type="button" disabled={hunterShot.isPending}
              onClick={() => hunterShot.mutate(-1)}
              className="min-h-12 rounded-2xl border border-white/20 font-bold"
            >
              撃たない
            </button>
          </div>
        </div>
      );
    }
    return null;
  };

  const onChatSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!chatText.trim()) return;
    chat.mutate(chatText.trim());
  };

  return (
    <div className="min-h-screen bg-[#0b1026] text-stone-100">
      
      <main className="mx-auto max-w-6xl px-3 pb-safe-offset-4">
        {/* Phase bar */}
        <div className="flex items-center gap-2 py-2.5">
          <span className={`rounded-full px-3 py-1 text-sm font-black ${
            phase === "night" ? "bg-indigo-500/30 text-indigo-100"
            : phase === "day" ? "bg-sky-400/30 text-sky-100"
            : phase === "vote" || phase === "runoff" ? "bg-red-500/30 text-red-100"
            : "bg-white/10"}`}>
            {phaseLabel}
          </span>
          {state && phase !== "lobby" && (
            <span className="rounded-full bg-white/10 px-3 py-1 text-sm">生存 {aliveCount}人</span>
          )}
          {state && <span className="rounded-full bg-white/10 px-3 py-1 text-sm tracking-widest">{state.code}</span>}
          <span className="flex-1" />
          {remainSec != null && (
            <span className={`rounded-full px-3 py-1 text-sm font-black tabular-nums ${
              remainSec <= 10 ? "bg-red-500/40 text-red-100" : "bg-white/10"}`}>
              残り {Math.floor(remainSec / 60)}:{String(remainSec % 60).padStart(2, "0")}
            </span>
          )}
        </div>

        <div className="grid gap-3 lg:grid-cols-[1.15fr_1fr]">
          <div className="space-y-3">
            {/* 3D village */}
            <div
              ref={sceneHostRef}
              className="relative h-[42vh] min-h-72 overflow-hidden rounded-3xl border border-white/10 lg:h-[54vh]"
              aria-label="3Dの村。ドラッグで回転、人物タップで選択"
            />
            {/* Role card */}
            {me?.role && phase !== "lobby" && (
              <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
                <p className="text-sm">
                  あなたの役職は{" "}
                  <span className={`text-xl font-black ${ROLE_INFO[me.role]?.cls}`}>
                    {ROLE_INFO[me.role]?.name}
                  </span>
                  {me.role === "wolf" && me.wolfPartner != null && (
                    <span className="ml-2 text-red-200">
                      相方：{me.wolfPartner + 1}番 {state?.players.find((p) => p.seat === me.wolfPartner)?.name}
                    </span>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-stone-400">{ROLE_INFO[me.role]?.desc}</p>
                {me.seerResults.length > 0 && (
                  <p className="mt-1.5 text-sm text-sky-200">
                    占い結果：
                    {me.seerResults.map((r) => (
                      <span key={`${r.day}-${r.target}`} className="mr-2">
                        {r.target + 1}番 {state?.players.find((p) => p.seat === r.target)?.name}
                        ＝{r.isWolf ? "人狼" : "人間"}
                      </span>
                    ))}
                  </p>
                )}
              </div>
            )}
            {/* Players */}
            {state && (
              <div className="grid grid-cols-3 gap-1.5">
                {state.players.map(playerChip)}
                {phase === "lobby" && Array.from({ length: 9 - state.players.length }, (_, i) => (
                  <div key={`empty-${i}`} className="flex items-center gap-1.5 rounded-lg border border-dashed border-white/10 px-1.5 py-1 text-xs text-stone-500">
                    空席
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex min-h-0 flex-col gap-3">
            {notice && (
              <p role="status" className="rounded-xl border border-amber-300/40 bg-amber-300/10 px-3 py-2 text-sm text-amber-100">
                {notice}
              </p>
            )}

            {!code ? (
              <div className="space-y-4 rounded-3xl border border-white/10 bg-white/5 p-5">
                <div>
                  <h1 className="text-2xl font-black">人狼の村オンライン</h1>
                  <p className="mt-1 text-sm text-stone-300">
                    9人の友達で同じ部屋に入って対戦する3D人狼。ボイスチャット対応で、
                    昼の議論も夜の人狼会話も声で話せます。
                    人狼2・占い師1・騎士1・ハンター1・狂人1・村人3のハンター入りレギュレーションです。
                  </p>
                </div>
                <div>
                  <label htmlFor="player-name" className="text-sm font-bold">あなたの名前</label>
                  <input
                    id="player-name" {...FIELDS.createRoom.name} value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例：おがわ"
                    className="mt-1 min-h-12 w-full rounded-xl border border-white/15 bg-black/30 px-3 text-lg"
                  />
                </div>
                <button
                  type="button" disabled={createRoom.isPending}
                  onClick={() => submitName(() => createRoom.mutate(name.trim()))}
                  className="min-h-12 w-full rounded-2xl bg-amber-400 text-lg font-black text-[#0b1026] disabled:opacity-50"
                >
                  部屋を作る（ホスト）
                </button>
                <div className="flex items-center gap-3 text-xs text-stone-500">
                  <span className="h-px flex-1 bg-white/10" />または<span className="h-px flex-1 bg-white/10" />
                </div>
                <div className="flex gap-2">
                  <input
                    aria-label="ルームコード" {...FIELDS.joinRoom.code} value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                    placeholder="ルームコード"
                    className="min-h-12 flex-1 rounded-xl border border-white/15 bg-black/30 px-3 text-center text-lg font-black tracking-[0.3em]"
                  />
                  <button
                    type="button" disabled={joinRoom.isPending || codeInput.trim().length < 4}
                    onClick={() => submitName(() => joinRoom.mutate(codeInput.trim()))}
                    className="min-h-12 rounded-2xl bg-sky-400 px-5 font-black text-[#0b1026] disabled:opacity-50"
                  >
                    入室する
                  </button>
                </div>
                <p className="text-xs leading-relaxed text-stone-400">
                  遊び方：ホストが部屋を作り、コードを友達8人に伝えます。全員がこのページを開いてコードで入室し、
                  9人揃ったらホストが開始。入室したら「ボイスチャットに参加する」で声でも話せます
                  （夜は人狼同士、死亡後は霊界だけに聞こえるよう自動で切り替わります）。
                  夜は占い・護衛・襲撃、昼は議論して投票で処刑。
                  人狼を全員処刑すれば村人陣営、人狼が村人側以上になれば人狼陣営の勝利です。
                </p>
              </div>
            ) : !state ? (
              <div className="rounded-3xl border border-white/10 bg-white/5 p-5 text-sm">
                {stateQuery.isPending ? "部屋に接続しています…" : "部屋が見つかりませんでした。"}
                <button
                  type="button"
                  className="mt-3 block min-h-11 rounded-xl border border-white/20 px-4 font-bold"
                  onClick={() => { setCode(null); storage.remove("werewolf-room"); }}
                >
                  トップに戻る
                </button>
              </div>
            ) : (
              <>
                {actionPanel()}
                {voicePanel()}
                {me?.isHost && ["night", "vote", "runoff"].includes(phase) && (
                  <button type="button" onClick={() => hostAdvance.mutate(undefined)}
                    className="min-h-11 rounded-xl border border-white/15 text-sm text-stone-300">
                    ホスト：待たずに次のフェーズへ進める
                  </button>
                )}
                {/* Chat log */}
                <div
                  ref={logRef}
                  className="min-h-48 flex-1 space-y-1.5 overflow-y-auto rounded-2xl border border-white/10 bg-black/25 p-3 lg:max-h-[46vh]"
                  aria-label="チャットログ"
                >
                  {state.messages.map((m) => {
                    const speaker = m.seat != null ? state.players.find((p) => p.seat === m.seat) : null;
                    if (m.channel === "system") {
                      return (
                        <p key={m.id} className="py-0.5 text-center text-[13px] font-bold text-amber-200/90">
                          {m.text}
                        </p>
                      );
                    }
                    if (m.channel === "private") {
                      return (
                        <p key={m.id} className="rounded-lg bg-indigo-500/20 px-2.5 py-1.5 text-sm text-indigo-100">
                          <span className="mr-1.5 rounded bg-indigo-400/30 px-1 text-[10px] font-bold">あなた宛</span>
                          {m.text}
                        </p>
                      );
                    }
                    return (
                      <p key={m.id} className="text-sm leading-relaxed">
                        {speaker && (
                          <span className="mr-1.5 inline-flex items-center gap-1 font-bold"
                            style={{ color: SEAT_COLORS[speaker.seat] }}>
                            <span className="flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-black text-[#0b1026]"
                              style={{ background: SEAT_COLORS[speaker.seat] }}>
                              {speaker.seat + 1}
                            </span>
                            {speaker.name}
                          </span>
                        )}
                        {m.channel === "wolf" && (
                          <span className="mr-1.5 rounded bg-red-500/30 px-1 text-[10px] font-bold text-red-100">人狼</span>
                        )}
                        {m.channel === "dead" && (
                          <span className="mr-1.5 rounded bg-stone-500/40 px-1 text-[10px] font-bold text-stone-200">霊界</span>
                        )}
                        <span className={m.channel === "dead" ? "text-stone-400" : ""}>{m.text}</span>
                      </p>
                    );
                  })}
                  {state.messages.length === 0 && (
                    <p className="text-sm text-stone-500">まだ発言はありません。</p>
                  )}
                </div>
                <form onSubmit={onChatSubmit} className="flex gap-2">
                  <input
                    aria-label="チャット入力" {...FIELDS.chat.text} value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    placeholder={chatPlaceholder}
                    disabled={!canChat}
                    className="min-h-12 flex-1 rounded-xl border border-white/15 bg-black/30 px-3 disabled:opacity-40"
                  />
                  <button
                    type="submit" disabled={!canChat || !chatText.trim() || chat.isPending}
                    className="min-h-12 shrink-0 rounded-xl bg-amber-400 px-5 font-black text-[#0b1026] disabled:opacity-40"
                  >
                    送る
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
