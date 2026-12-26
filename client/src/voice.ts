// Voice chat for 人狼の村オンライン.
//
// Audio flows peer-to-peer over WebRTC (full mesh, at most 8 peers).
// The server actions only relay signaling messages and voice presence.
// Game secrecy is enforced by the sender: each client only sends its
// microphone track to seats `canTalkTo` allows for the current phase
// (everyone in the lobby, alive players by day, wolves only at night,
// dead players among themselves), and also mutes incoming audio from
// seats it should not hear.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { newId } from "./safe";

export interface VoicePeer {
  seat: number;
  voiceOn: boolean;
  session: string | null;
}

interface Options {
  code: string | null;
  token: string;
  mySeat: number | null;
  peers: VoicePeer[];
  canTalkTo: (seat: number) => boolean;
  /** Changes whenever channel membership may have changed. */
  talkKey: string;
}

interface Conn {
  pc: RTCPeerConnection;
  sender: RTCRtpSender | null;
  audio: HTMLAudioElement;
  analyser: AnalyserNode | null;
  session: string;
  pendingIce: RTCIceCandidateInit[];
  lastRetryMs: number;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  { urls: ["stun:stun.cloudflare.com:3478"] },
  // Free public TURN relay (OpenRelay) so voice can connect across
  // strict NATs. It is a shared public service: fine for casual play,
  // replace with your own TURN (e.g. coturn / a paid provider) for
  // reliability. See README.
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:443",
      "turn:openrelay.metered.ca:443?transport=tcp",
    ],
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

export function useVoiceChat(opts: Options) {
  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [micLive, setMicLive] = useState(false);
  const [speaking, setSpeaking] = useState<ReadonlySet<number>>(new Set());
  const [connected, setConnected] = useState<ReadonlySet<number>>(new Set());

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const joinedRef = useRef(false);
  const joiningRef = useRef(false);
  // The user pressed "join" but the microphone was denied. If they then
  // allow it in the browser's site settings, retry automatically instead
  // of leaving the app stuck in the not-joined state.
  const wantJoinRef = useRef(false);
  // Bumped on cancel so a getUserMedia promise that settles late (the
  // permission prompt can hang indefinitely in embedded webviews) is
  // discarded instead of joining after the user gave up.
  const attemptRef = useRef(0);
  const micLiveRef = useRef(false);
  const joinedForRef = useRef<{ code: string; seat: number } | null>(null);
  const sessionRef = useRef("");
  const cursorRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const connsRef = useRef(new Map<number, Conn>());
  const audioCtxRef = useRef<AudioContext | null>(null);
  const localAnalyserRef = useRef<AnalyserNode | null>(null);
  const mutedRef = useRef(false);
  const deafenedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const pollingRef = useRef(false);

  const micTrack = () => streamRef.current?.getAudioTracks()[0] ?? null;

  const sendSignal = useCallback((toSeat: number, kind: "hello" | "offer" | "answer" | "ice" | "bye", payload: string) => {
    const { code, token } = optsRef.current;
    if (!code || !sessionRef.current) return;
    void api.voiceSignal({ code, token, session: sessionRef.current, toSeat, kind, payload }).catch(() => {});
  }, []);

  const applyGating = useCallback(() => {
    const track = micTrack();
    for (const [seat, conn] of connsRef.current) {
      const allowed = optsRef.current.canTalkTo(seat);
      if (conn.sender) {
        const want = allowed ? track : null;
        if (conn.sender.track !== want) {
          void conn.sender.replaceTrack(want).catch(() => {});
        }
      }
      conn.audio.muted = deafenedRef.current || !allowed;
    }
  }, []);

  const refreshConnected = useCallback(() => {
    const seats = new Set<number>();
    for (const [seat, conn] of connsRef.current) {
      if (conn.pc.connectionState === "connected") seats.add(seat);
    }
    setConnected((prev) =>
      prev.size === seats.size && [...seats].every((s) => prev.has(s)) ? prev : seats);
  }, []);

  const closeConn = useCallback((seat: number) => {
    const conn = connsRef.current.get(seat);
    if (!conn) return;
    connsRef.current.delete(seat);
    conn.pc.onicecandidate = null;
    conn.pc.ontrack = null;
    conn.pc.onconnectionstatechange = null;
    conn.pc.close();
    conn.audio.srcObject = null;
    conn.audio.remove();
    refreshConnected();
  }, [refreshConnected]);

  const makeAnalyser = useCallback((stream: MediaStream): AnalyserNode | null => {
    const ctx = audioCtxRef.current;
    if (!ctx) return null;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      return analyser;
    } catch {
      return null;
    }
  }, []);

  const createConn = useCallback((seat: number, session: string): Conn => {
    closeConn(seat);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const audio = document.createElement("audio");
    audio.autoplay = true;
    audio.setAttribute("playsinline", "");
    audio.style.display = "none";
    document.body.appendChild(audio);
    const conn: Conn = {
      pc, sender: null, audio, analyser: null, session,
      pendingIce: [], lastRetryMs: Date.now(),
    };
    const track = micTrack();
    if (track && streamRef.current) {
      conn.sender = pc.addTrack(track, streamRef.current);
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal(seat, "ice", JSON.stringify(e.candidate.toJSON()));
    };
    pc.ontrack = (e) => {
      const stream = e.streams[0];
      if (!stream) return;
      audio.srcObject = stream;
      void audio.play().catch(() => {});
      conn.analyser = makeAnalyser(stream);
      applyGating();
    };
    pc.onconnectionstatechange = () => refreshConnected();
    connsRef.current.set(seat, conn);
    applyGating();
    return conn;
  }, [applyGating, closeConn, makeAnalyser, refreshConnected, sendSignal]);

  const makeOffer = useCallback(async (seat: number, session: string) => {
    if (!joinedRef.current) return;
    try {
      const conn = createConn(seat, session);
      const offer = await conn.pc.createOffer();
      await conn.pc.setLocalDescription(offer);
      sendSignal(seat, "offer", JSON.stringify(conn.pc.localDescription));
    } catch {
      /* retry loop will try again */
    }
  }, [createConn, sendSignal]);

  const flushIce = useCallback(async (conn: Conn) => {
    const queued = conn.pendingIce.splice(0);
    for (const candidate of queued) {
      await conn.pc.addIceCandidate(candidate).catch(() => {});
    }
  }, []);

  const handleSignal = useCallback(async (sig: {
    fromSeat: number; fromSession: string; kind: string; payload: string;
  }) => {
    const mySeat = optsRef.current.mySeat;
    if (mySeat == null || sig.fromSeat === mySeat || !joinedRef.current) return;
    const seat = sig.fromSeat;
    const existing = connsRef.current.get(seat);
    if (sig.kind === "hello") {
      if (existing && existing.session === sig.fromSession
        && existing.pc.connectionState !== "failed"
        && existing.pc.connectionState !== "closed") return;
      if (mySeat < seat) await makeOffer(seat, sig.fromSession);
      else closeConn(seat); // initiator will send an offer
    } else if (sig.kind === "offer") {
      const conn = existing && existing.session === sig.fromSession
        ? existing
        : createConn(seat, sig.fromSession);
      try {
        await conn.pc.setRemoteDescription(JSON.parse(sig.payload) as RTCSessionDescriptionInit);
        await flushIce(conn);
        const answer = await conn.pc.createAnswer();
        await conn.pc.setLocalDescription(answer);
        sendSignal(seat, "answer", JSON.stringify(conn.pc.localDescription));
      } catch {
        closeConn(seat);
      }
    } else if (sig.kind === "answer") {
      if (existing && existing.session === sig.fromSession
        && existing.pc.signalingState === "have-local-offer") {
        try {
          await existing.pc.setRemoteDescription(JSON.parse(sig.payload) as RTCSessionDescriptionInit);
          await flushIce(existing);
        } catch {
          closeConn(seat);
        }
      }
    } else if (sig.kind === "ice") {
      if (!existing || existing.session !== sig.fromSession) return;
      let candidate: RTCIceCandidateInit;
      try {
        candidate = JSON.parse(sig.payload) as RTCIceCandidateInit;
      } catch {
        return;
      }
      if (existing.pc.remoteDescription) {
        await existing.pc.addIceCandidate(candidate).catch(() => {});
      } else {
        existing.pendingIce.push(candidate);
      }
    } else if (sig.kind === "bye") {
      if (existing && existing.session === sig.fromSession) closeConn(seat);
    }
  }, [closeConn, createConn, flushIce, makeOffer, sendSignal]);

  const teardown = useCallback((notifyServer: boolean) => {
    const wasJoined = joinedRef.current;
    joinedRef.current = false;
    for (const seat of [...connsRef.current.keys()]) {
      if (wasJoined && notifyServer) sendSignal(seat, "bye", "");
      closeConn(seat);
    }
    for (const id of timersRef.current) window.clearInterval(id);
    timersRef.current = [];
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    localAnalyserRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (wasJoined && notifyServer && joinedForRef.current) {
      const { code } = joinedForRef.current;
      void api.voiceLeave({ code, token: optsRef.current.token, session: sessionRef.current }).catch(() => {});
    }
    joinedForRef.current = null;
    sessionRef.current = "";
    wantJoinRef.current = false;
    micLiveRef.current = false;
    setMicLive(false);
    setJoined(false);
    setSpeaking(new Set());
    setConnected(new Set());
  }, [closeConn, sendSignal]);

  const poll = useCallback(async () => {
    if (!joinedRef.current || pollingRef.current || !joinedForRef.current) return;
    pollingRef.current = true;
    try {
      const res = await api.voicePoll({
        code: joinedForRef.current.code,
        token: optsRef.current.token,
        session: sessionRef.current,
        afterId: cursorRef.current,
      });
      if (!joinedRef.current) return;
      if (!res.ok) {
        setError("ボイスチャットの接続が切れました。もう一度参加してください。");
        teardown(false);
        return;
      }
      for (const sig of res.signals) {
        cursorRef.current = Math.max(cursorRef.current, sig.id);
        await handleSignal(sig);
      }
    } catch {
      /* transient network error: next poll retries */
    } finally {
      pollingRef.current = false;
    }
  }, [handleSignal, teardown]);

  const checkSpeaking = useCallback(() => {
    if (!joinedRef.current) return;
    const level = (analyser: AnalyserNode | null): number => {
      if (!analyser) return 0;
      const data = new Uint8Array(analyser.fftSize);
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) {
        const d = (v - 128) / 128;
        sum += d * d;
      }
      return Math.sqrt(sum / data.length);
    };
    const track = micTrack();
    const live = !!track && track.readyState === "live" && !track.muted;
    if (live !== micLiveRef.current) {
      micLiveRef.current = live;
      setMicLive(live);
    }
    const seats = new Set<number>();
    const mySeat = optsRef.current.mySeat;
    if (mySeat != null && !mutedRef.current && level(localAnalyserRef.current) > 0.02) {
      seats.add(mySeat);
    }
    for (const [seat, conn] of connsRef.current) {
      if (optsRef.current.canTalkTo(seat) && level(conn.analyser) > 0.02) seats.add(seat);
    }
    setSpeaking((prev) =>
      prev.size === seats.size && [...seats].every((s) => prev.has(s)) ? prev : seats);
  }, []);

  /** Re-offer / re-greet peers whose connection never came up. */
  const retryStuck = useCallback(() => {
    if (!joinedRef.current) return;
    const { mySeat, peers } = optsRef.current;
    if (mySeat == null) return;
    const nowMs = Date.now();
    for (const peer of peers) {
      if (!peer.voiceOn || peer.seat === mySeat || !peer.session) continue;
      const conn = connsRef.current.get(peer.seat);
      if (conn && conn.session === peer.session
        && (conn.pc.connectionState === "connected" || conn.pc.connectionState === "connecting")) continue;
      if (conn && nowMs - conn.lastRetryMs < 8_000) continue;
      if (mySeat < peer.seat) {
        void makeOffer(peer.seat, peer.session);
      } else {
        if (conn) conn.lastRetryMs = nowMs;
        sendSignal(peer.seat, "hello", "");
      }
    }
  }, [makeOffer, sendSignal]);

  const queryMicPermission = useCallback(async (): Promise<PermissionState | null> => {
    try {
      const status = await navigator.permissions.query(
        { name: "microphone" } as unknown as PermissionDescriptor);
      return status.state;
    } catch {
      return null;
    }
  }, []);

  /**
   * True when the embedding page (app webview / iframe) has not delegated
   * microphone access to this document via Permissions-Policy. In that
   * case getUserMedia always rejects with NotAllowedError no matter what
   * the user allows in the browser's site settings, so retrying here can
   * never succeed; the user has to open the page in a browser directly.
   */
  const micPolicyBlocked = useCallback((): boolean => {
    const doc = document as unknown as {
      permissionsPolicy?: { allowsFeature?: (feature: string) => boolean };
      featurePolicy?: { allowsFeature?: (feature: string) => boolean };
    };
    try {
      const policy = doc.permissionsPolicy ?? doc.featurePolicy;
      return policy?.allowsFeature?.("microphone") === false;
    } catch {
      return false;
    }
  }, []);

  const join = useCallback(async (auto = false) => {
    const { code, token, mySeat, peers } = optsRef.current;
    if (!code || mySeat == null || joinedRef.current || joiningRef.current) return;
    setError("");
    setNotice("");
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
      setError(window.isSecureContext
        ? "このブラウザではボイスチャットを使えません。テキストチャットで遊んでください。"
        : "安全な接続（HTTPS）で開いた場合のみマイクを使えます。テキストチャットで遊んでください。");
      return;
    }
    if (micPolicyBlocked()) {
      // The embedder never delegated the microphone to this page, so the
      // browser prompt cannot even appear and site settings cannot help.
      wantJoinRef.current = false;
      setError("この表示方法（アプリ内の埋め込み表示）ではマイクの使用がブロックされています。"
        + "ブラウザのサイト設定で許可しても有効になりません。"
        + "公開リンクをブラウザ（ChromeやSafari）で直接開いて、そちらでボイスチャットに参加してください。"
        + "この画面ではテキストチャットで遊べます。");
      return;
    }
    const attempt = ++attemptRef.current;
    const stale = () => attemptRef.current !== attempt;
    joiningRef.current = true;
    setJoining(true);
    let stream: MediaStream;
    try {
      // The permission prompt can take a while (or never appear in an
      // embedded webview, leaving this promise pending forever). Surface
      // that state instead of looking frozen; if the user then allows
      // the microphone in the browser, this same attempt completes and
      // voice turns on by itself.
      const waitTimer = window.setTimeout(() => {
        if (!stale() && joiningRef.current) {
          setNotice("マイクの許可待ちです。ブラウザのダイアログで「許可」を選ぶと自動で有効になります。"
            + "ダイアログが出ない場合は、アドレスバーのマイクアイコンやサイト設定でマイクを許可してください。");
        }
      }, 5_000);
      try {
        // Ask for plain audio first: some browsers/devices reject the
        // whole request (even as NotAllowedError) when processing
        // constraints are attached, which looks exactly like the user
        // denying permission. Apply echo cancellation etc. afterwards,
        // best-effort, once the microphone is actually open.
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const track = stream.getAudioTracks()[0];
        if (track) {
          void track.applyConstraints({
            echoCancellation: true, noiseSuppression: true, autoGainControl: true,
          }).catch(() => {});
        }
      } finally {
        window.clearTimeout(waitTimer);
      }
    } catch (e) {
      if (stale()) return; // cancelled while waiting; cancelJoin reset state
      joiningRef.current = false;
      setJoining(false);
      setNotice("");
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        const permission = await queryMicPermission();
        if (stale()) return;
        if (micPolicyBlocked()) {
          wantJoinRef.current = false;
          setError("この表示方法（アプリ内の埋め込み表示）ではマイクの使用がブロックされています。"
            + "ブラウザのサイト設定で許可しても有効になりません。"
            + "公開リンクをブラウザ（ChromeやSafari）で直接開いて、そちらでボイスチャットに参加してください。");
        } else if (auto) {
          // The automatic retry after a settings change has no user
          // gesture, which some browsers (Safari) reject even when the
          // microphone is allowed. Stop auto-retrying and ask for a tap,
          // which always counts as a gesture.
          wantJoinRef.current = false;
          setError("マイクは許可されています。もう一度「ボイスチャットに参加する」を押してください。");
        } else if (permission === "granted") {
          // Site permission is granted yet capture was refused: the block
          // is outside the site setting (OS privacy switch, the app
          // itself lacking microphone permission, or another app holding
          // the device).
          wantJoinRef.current = false;
          setError("ブラウザではマイクが許可されていますが、開始できませんでした。"
            + "OSのマイク許可（Windows：設定→プライバシー→マイク、Mac：システム設定→プライバシーとセキュリティ→マイク、"
            + "スマホ：このアプリ自体のマイク許可）がオンか確認して、もう一度お試しください。");
        } else {
          // Remember the intent: when the user flips the browser setting
          // to "allow", the permission watcher retries on its own.
          wantJoinRef.current = true;
          setError("マイクの使用が許可されませんでした。"
            + "このページを開いた状態で、アドレスバーのアイコン（鍵／マイク）からサイト設定を開き、"
            + "マイクを「許可」に変更してください。許可すると自動でボイスチャットが有効になります。"
            + "すでに許可済みの場合は、OSのマイク許可（Windows：設定→プライバシー→マイク、"
            + "スマホ：このアプリ自体のマイク許可）も確認してください。");
        }
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setError("マイクが見つかりませんでした。マイク付きのイヤホンやヘッドセットを接続してください。");
      } else if (name === "NotReadableError" || name === "AbortError") {
        setError("マイクを開始できませんでした。他のアプリがマイクを使っていないか、"
          + "OSのマイク許可がオンか確認して、もう一度お試しください。");
      } else {
        setError("マイクを開始できませんでした。もう一度お試しください。"
          + (name ? `（${name}）` : ""));
      }
      return;
    }
    if (stale()) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    try {
      const session = newId();
      const res = await api.voiceJoin({ code, token, session });
      if (!res.ok) throw new Error("voiceJoin failed");
      if (stale()) {
        stream.getTracks().forEach((t) => t.stop());
        void api.voiceLeave({ code, token, session }).catch(() => {});
        return;
      }
      cursorRef.current = res.cursor;
      sessionRef.current = session;
      streamRef.current = stream;
      joinedForRef.current = { code, seat: mySeat };
      joinedRef.current = true;
      wantJoinRef.current = false;
      const track = stream.getAudioTracks()[0];
      if (track) {
        track.enabled = !mutedRef.current;
        micLiveRef.current = track.readyState === "live" && !track.muted;
        setMicLive(micLiveRef.current);
        track.onended = () => {
          if (streamRef.current !== stream) return;
          setError("マイクが切断されました。接続を確認して、もう一度参加してください。");
          teardown(true);
        };
      }
      try {
        audioCtxRef.current = new AudioContext();
        void audioCtxRef.current.resume().catch(() => {});
        localAnalyserRef.current = makeAnalyser(stream);
      } catch {
        audioCtxRef.current = null;
      }
      setJoined(true);
      setNotice("");
      timersRef.current = [
        window.setInterval(() => void poll(), 900),
        window.setInterval(checkSpeaking, 160),
        window.setInterval(retryStuck, 4_000),
      ];
      void poll();
      for (const peer of peers) {
        if (!peer.voiceOn || peer.seat === mySeat || !peer.session) continue;
        sendSignal(peer.seat, "hello", "");
        if (mySeat < peer.seat) void makeOffer(peer.seat, peer.session);
      }
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      if (!stale()) {
        setError("ボイスチャットに参加できませんでした。通信を確認してもう一度お試しください。");
      }
    } finally {
      // Whatever happened above, never leave the join button stuck in
      // its disabled "preparing" state.
      if (!stale()) {
        joiningRef.current = false;
        setJoining(false);
      }
    }
  }, [checkSpeaking, makeAnalyser, makeOffer, micPolicyBlocked, poll, queryMicPermission, retryStuck, sendSignal, teardown]);

  const joinRef = useRef(join);
  joinRef.current = join;

  /** Abandon a join attempt whose permission prompt never resolves. */
  const cancelJoin = useCallback(() => {
    attemptRef.current++;
    joiningRef.current = false;
    wantJoinRef.current = false;
    setJoining(false);
    setNotice("");
  }, []);

  // If joining was denied and the user then allows the microphone in
  // the browser's site settings, turn voice on without another tap.
  useEffect(() => {
    let status: PermissionStatus | null = null;
    let disposed = false;
    const maybeRetry = async () => {
      if (!wantJoinRef.current || joinedRef.current || joiningRef.current) return;
      if ((await queryMicPermission()) === "granted") void joinRef.current(true);
    };
    void (async () => {
      try {
        status = await navigator.permissions.query(
          { name: "microphone" } as unknown as PermissionDescriptor);
        if (disposed) return;
        status.onchange = () => {
          if (status?.state === "granted") void maybeRetry();
        };
      } catch {
        /* Permissions API unavailable: focus retry below still applies */
      }
    })();
    const onVisible = () => void maybeRetry();
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      if (status) status.onchange = null;
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [queryMicPermission]);

  const leave = useCallback(() => teardown(true), [teardown]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      mutedRef.current = next;
      const track = micTrack();
      if (track) track.enabled = !next;
      return next;
    });
  }, []);

  const toggleDeafen = useCallback(() => {
    setDeafened((prev) => {
      const next = !prev;
      deafenedRef.current = next;
      return next;
    });
    // applyGating reads deafenedRef; run after the state flip above.
    window.setTimeout(applyGating, 0);
  }, [applyGating]);

  // Connect to peers who turn voice on later; drop peers who turn it off.
  useEffect(() => {
    if (!joined || opts.mySeat == null) return;
    for (const peer of opts.peers) {
      if (peer.seat === opts.mySeat) continue;
      const conn = connsRef.current.get(peer.seat);
      if (!peer.voiceOn || !peer.session) {
        if (conn) closeConn(peer.seat);
      } else if (conn && conn.session !== peer.session) {
        closeConn(peer.seat);
        if (opts.mySeat < peer.seat) void makeOffer(peer.seat, peer.session);
      } else if (!conn && opts.mySeat < peer.seat) {
        void makeOffer(peer.seat, peer.session);
      }
    }
  }, [joined, opts.mySeat, opts.peers, closeConn, makeOffer]);

  // Phase / alive changes re-route who hears whom.
  useEffect(() => {
    if (joined) applyGating();
  }, [joined, opts.talkKey, applyGating]);

  // Leaving the room (or being kicked / reseated) ends voice too.
  useEffect(() => {
    const joinedFor = joinedForRef.current;
    if (joinedRef.current && joinedFor
      && (opts.code !== joinedFor.code || opts.mySeat !== joinedFor.seat)) {
      teardown(true);
    }
  }, [opts.code, opts.mySeat, teardown]);

  useEffect(() => () => teardown(true), [teardown]);

  return {
    joined, joining, muted, deafened, error, notice, micLive, speaking, connected,
    /** Embedding page blocks the microphone; joining here cannot succeed. */
    micBlocked: micPolicyBlocked(),
    join, cancelJoin, leave, toggleMute, toggleDeafen,
  };
}
