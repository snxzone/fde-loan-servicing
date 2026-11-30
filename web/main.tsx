import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Result } from "../shared/answer.ts";
import type { Trace } from "../server/store.ts";
import "./style.css";
import { Icon, Mark, type IconName } from "./icons.tsx";
import { protectPlayback } from "./playback.ts";
import { Visual } from "./answer-visual.tsx";
import { VoiceTranscript, type VoiceReply } from "../shared/voice-transcript.ts";

type Session = {
  id: string;
  name: string;
  hasPreviousQuestion?: boolean;
  reviewedAction?: string | null;
};
type ReadbackAttempt = {
  action: string;
  controller: AbortController;
  playbackId?: string;
};
type Message = { prompt: string; value: Result; ms?: number; spoken?: boolean };
function unfinishedPrompt(prompt: string, text: string): Message {
  return { prompt, spoken: true, value: { title: "Voice turn", text, sources: [], conversational: true } };
}
const suggestions: { text: string; icon: IconName }[] = [
  { text: "Why did my EMI change?", icon: "quote" },
  { text: "Prepay ₹50,000", icon: "calendar" },
  { text: "Show my failed payments", icon: "payments" },
  { text: "Dispute PAY-804", icon: "document" },
  { text: "Dispute a card charge", icon: "payments" },
  { text: "Tell me about your servicing policies", icon: "document" },
  { text: "Show my contact details", icon: "document" },
  { text: "Show my interaction history", icon: "calendar" },
  { text: "Escalate my dispute", icon: "payments" },
];
function conversationFetch(id: string | null, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (id) headers.set("X-Conversation-Id", id);
  return fetch(path, { ...init, headers });
}
async function requestJson(id: string | null, path: string, method = "GET", body?: unknown) {
  const res = await conversationFetch(id, path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw Error(data.error ?? "Request failed");
  return data;
}
function App() {
  const [session, setSession] = useState<Session | null>(null),
    [input, setInput] = useState(""),
    [items, setItems] = useState<Message[]>([]);
  function api(path: string, method = "GET", body?: unknown, expectedId = session?.id) {
    if (!expectedId) return Promise.reject(Error("Select a borrower to start."));
    return requestJson(expectedId, path, method, body);
  }
  const [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [voice, setVoice] = useState("Off"),
    [traces, setTraces] = useState<Trace[] | null>(null);
  const [traceSource, setTraceSource] = useState("This conversation");
  const [traceError, setTraceError] = useState("");
  const [pending, setPending] = useState("");
  const [liveWords, setLiveWords] = useState("");
  const [sidebar, setSidebar] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [options, setOptions] = useState(false);
  const [ready, setReady] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [persona, setPersona] = useState("asha");
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const automaticScrollTop = useRef(-1);
  const reviewText = useRef<HTMLParagraphElement>(null);
  const acknowledgedReview = useRef("");
  const reviewAtMic = useRef<string | null>(null);
  const draft = useRef<HTMLTextAreaElement>(null);
  const traceDialog = useRef<HTMLDialogElement>(null);
  const optionsBox = useRef<HTMLDivElement>(null);
  const signing = useRef<Promise<Session> | null>(null);
  const voiceEpoch = useRef(0);
  const voiceAttempt = useRef<{ id: string; conversation: string } | undefined>(undefined);
  const transcript = useRef(new VoiceTranscript());
  const streamId = useRef<string | undefined>(undefined);
  const name = session?.name ?? (persona === "dev" ? "Dev" : "Asha");
  const inThread = Boolean(
    items.length || pending || liveWords || voice !== "Off",
  );
  useEffect(() => {
    if (!traces) setTraceError("");
    if (traces && !traceDialog.current?.open) traceDialog.current?.showModal();
  }, [traces]);
  useEffect(() => {
    if (!sidebar) return;
    const mq = window.matchMedia("(max-width: 740px)");
    const resize = () => {
      if (!mq.matches) setSidebar(false);
    };
    mq.addEventListener("change", resize);
    document.querySelector<HTMLButtonElement>(".mobile-close")?.focus();
    return () => {
      mq.removeEventListener("change", resize);
      document.querySelector<HTMLButtonElement>(".topbar .icon")?.focus();
    };
  }, [sidebar]);
  useEffect(() => {
    if (!options) return;
    const outside = (e: PointerEvent) => {
      if (!optionsBox.current?.contains(e.target as Node)) setOptions(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOptions(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [options]);
  useEffect(() => {
    const pane = scroll.current;
    if (!follow.current || !pane) return;
    const reply =
      !pending && !liveWords && !busy
        ? pane.querySelector<HTMLElement>(".exchange:last-child .reply")
        : null;
    // Start long replies at their first answer, including on short phone screens.
    if (reply && reply.offsetHeight > pane.clientHeight - 24)
      pane.scrollTop +=
        reply.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
    else pane.scrollTop = pane.scrollHeight;
    automaticScrollTop.current = pane.scrollTop;
  }, [items, pending, liveWords, notice, busy]);
  const pc = useRef<RTCPeerConnection | null>(null),
    mic = useRef<MediaStream | null>(null),
    audio = useRef<HTMLAudioElement>(null),
    sequence = useRef(0);
  const voicePlayback = useRef<Awaited<
    ReturnType<typeof protectPlayback>
  > | null>(null);
  const readbackAttempt = useRef<ReadbackAttempt | null>(null);
  const voiceDeadline = useRef<number | undefined>(undefined);
  useEffect(() => {
    requestJson(null, "/api/session")
      .then(async (s: Session) => {
        reviewAtMic.current = s.reviewedAction ?? null;
        setSession(s);
        setPersona(s.name.toLowerCase());
        try {
          const saved = JSON.parse(
            sessionStorage.getItem("servicing.chat") ?? "null",
          );
          if (saved?.id !== s.id || !Array.isArray(saved.items)) return;
          const messages: Message[] = saved.items.filter(
            (m: Message) =>
              typeof m?.prompt === "string" &&
              typeof m.value?.text === "string" &&
              Array.isArray(m.value.sources),
          );
          setItems(messages);
          if (!s.hasPreviousQuestion) {
            const previous = messages.findLast(
              (m) =>
                m.prompt.trim() &&
                m.prompt.length <= 1600 &&
                !["Voice message", "Voice request", "Confirm dispute", "Confirm escalation"].includes(
                  m.prompt,
                ) &&
                ![
                  "No saved estimate",
                  "Your last question",
                  "Previous answer",
                ].includes(m.value.title),
            );
            if (previous)
              await api("/api/session", "PATCH", { question: previous.prompt }, s.id);
          }
        } catch {
          /* Storage is optional in private browsing. */
        }
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);
  useEffect(() => {
    if (session) {
      try {
        sessionStorage.setItem(
          "servicing.chat",
          JSON.stringify({ id: session.id, items: items.slice(-50) }),
        );
      } catch {
        /* Keep the current conversation usable if storage is full. */
      }
    }
  }, [session?.id, items]);
  useEffect(() => {
    if (!session) return;
    let active = true;
    const stream = new EventSource(
      "/api/conversations/" + session.id + "/events",
    );
    stream.onmessage = (e) => {
      if (!active) return;
      const value = JSON.parse(e.data) as VoiceReply;
      if (value.voiceStreamId && value.voiceStreamId !== streamId.current) return;
      const prior = Number.isFinite(value.voiceEndMs)
        ? transcript.current.acknowledge(value.voiceStartMs, value.voiceEndMs)
        : [];
      if (!prior) return;
      const remaining = transcript.current.prompts().join(" ");
      if (!remaining) window.clearTimeout(voiceDeadline.current);
      const action = value.readback
        ? (value.action ?? value.filedAction)
        : undefined;
      const current = readbackAttempt.current;
      observeReview(value);
      if (
        !current ||
        (!action && (value.reviewCleared || value.receipt || value.actionKind === "escalation")) ||
        value.title === "Dispute request"
      ) {
        cancelReadback();
        setNotice("");
      }
      if (value.receipt && !value.readback) voicePlayback.current?.allowReply();
      setItems((old) => [
        ...old,
        ...prior.map((prompt) => unfinishedPrompt(prompt, "You started another question before I finished answering this one.")),
        {
          prompt:
            value.voicePrompt || "Voice message",
          value,
          spoken: true,
        },
      ]);
      setLiveWords(remaining);
      if (action && action !== current?.action)
        void playReadback(action, Boolean(value.filedAction));
    };
    return () => {
      active = false;
      stream.close();
    };
  }, [session?.id]);
  function observeReview(value: Result) {
    if (value.actionKind === "escalation" && value.action) {
      reviewAtMic.current = value.action;
    } else if ((value.reviewCleared && !value.receipt) ||
        (value.readback && value.action && reviewAtMic.current !== value.action)) {
      reviewAtMic.current = null;
    }
  }
  function cancelReadback() {
    const attempt = readbackAttempt.current;
    if (!attempt) return false;
    readbackAttempt.current = null;
    attempt.controller.abort();
    voicePlayback.current?.setReadback(false);
    if (attempt.playbackId) {
      void api("/api/actions/" + attempt.action + "/readback", "DELETE", {
        playbackId: attempt.playbackId,
      }).catch(() => {});
    }
    return true;
  }
  async function playReadback(action: string, filed = false) {
    const player = voicePlayback.current;
    if (!player || !session) return;
    cancelReadback();
    const attempt: ReadbackAttempt = {
      action,
      controller: new AbortController(),
    };
    readbackAttempt.current = attempt;
    player.setReadback(true);
    setNotice(
      filed
        ? "Preparing the payment details from your filed dispute."
        : "Preparing the payment read-back. If you’ve reviewed the details on screen, you can say “I confirm” now.",
    );
    const path = "/api/actions/" + action + "/readback";
    try {
      const response = await conversationFetch(session.id, path + "/audio", {
        method: filed ? "GET" : "POST",
        signal: attempt.controller.signal,
      });
      const playbackId = response.headers.get("x-readback-playback");
      if (!response.ok || (!filed && !playbackId))
        throw new Error("Read-back audio unavailable");
      attempt.playbackId = playbackId ?? undefined;
      await player.playReadback(
        await response.arrayBuffer(),
        attempt.controller.signal,
        () => {
          setNotice("Reading the verified payment details…");
        },
      );
      if (!filed) {
        const delivered = await conversationFetch(session.id, path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playbackId }),
          signal: attempt.controller.signal,
        });
        if (!delivered.ok) throw new Error("The payment review changed");
      }
      if (readbackAttempt.current === attempt) {
        readbackAttempt.current = null;
        reviewAtMic.current = action;
        player.setReadback(false);
        setNotice(
          filed
            ? "That was the payment on your filed dispute."
            : "Read-back complete. Say “I confirm” or use the button.",
        );
      }
    } catch {
      if (readbackAttempt.current === attempt) {
        cancelReadback();
        setNotice(
          filed
            ? "Audio is unavailable. The payment details from your filed dispute are in chat."
            : "Audio is unavailable. You can review the payment details on screen and say “I confirm”, or ask me to read them again.",
        );
      }
    }
  }
  async function signIn(person: string): Promise<Session> {
    if (signing.current) return signing.current;
    setSwitching(true);
    const task = requestJson(null, "/api/demo/session", "POST", { persona: person });
    signing.current = task;
    try {
      const next = await task;
      reviewAtMic.current = null;
      acknowledgedReview.current = "";
      setItems([]);
      setSession(next);
      setPersona(person);
      return next;
    } finally {
      signing.current = null;
      setSwitching(false);
    }
  }
  async function newChat(person: string) {
    if (switching) return;
    setSidebar(false);
    setOptions(false);
    const closed = stop();
    sequence.current++;
    setBusy(false);
    setPending("");
    setNotice("");
    try {
      await closed;
      await signIn(person);
      setItems([]);
      setInput("");
      setTraces(null);
      follow.current = true;
    } catch (e) {
      setNotice(String(e));
    }
  }
  async function turn(prompt: string, action?: string) {
    if (!ready || switching || busy) return;
    cancelReadback();
    setSidebar(false);
    setOptions(false);
    setPending(prompt);
    follow.current = true;
    const order = ++sequence.current;
    setBusy(true);
    setNotice("");
    setInput("");
    const start = performance.now();
    try {
      const active = session ?? await signIn(persona);
      const value = action
        ? await api("/api/actions/" + action + "/confirm", "POST", undefined, active.id)
        : await api("/api/turns", "POST", { text: prompt }, active.id);
      if (order !== sequence.current) return;
      observeReview(value);
      setItems((old) => [...old, { prompt, value }]);
      const playback = value.action ?? value.filedAction;
      if (playback && value.readback && voice === "Connected")
        void playReadback(playback, Boolean(value.filedAction));
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const ms = Math.round(performance.now() - start);
          setItems((old) =>
            old.map((i) => (i.value === value ? { ...i, ms } : i)),
          );
        }),
      );
    } catch (e) {
      if (order === sequence.current) setNotice((e as Error).message);
    } finally {
      if (order === sequence.current) {
        setBusy(false);
        setPending("");
      }
    }
  }
  function stop() {
    voiceEpoch.current++;
    const attempt = voiceAttempt.current;
    voiceAttempt.current = undefined;
    const unfinished = transcript.current.prompts();
    if (unfinished.length) setItems((old) => [...old, ...unfinished.map((prompt) =>
      unfinishedPrompt(prompt, "Voice ended before I could finish this answer. You can ask again here."),
    )]);
    transcript.current = new VoiceTranscript();
    streamId.current = undefined;
    setLiveWords("");
    window.clearTimeout(voiceDeadline.current);
    cancelReadback();
    voicePlayback.current?.close();
    voicePlayback.current = null;
    pc.current?.close();
    pc.current = null;
    mic.current?.getTracks().forEach((t) => t.stop());
    mic.current = null;
    if (audio.current) {
      audio.current.srcObject = null;
      audio.current.muted = true;
    }
    setVoice("Off");
    if (attempt) return api("/api/voice/sessions", "DELETE", { attemptId: attempt.id }, attempt.conversation).catch(() => {});
  }
  async function toggleVoice() {
    if (voice !== "Off") {
      await stop();
      return;
    }
    setNotice("");
    setVoice("Connecting");
    const epoch = ++voiceEpoch.current;
    let interruptKey: string | undefined;
    let utterance = 0;
    let connected = false;
    try {
      const active = session ?? await signIn(persona);
      if (epoch !== voiceEpoch.current) return;
      const media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (epoch !== voiceEpoch.current) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      mic.current = media;
      const player =
        audio.current &&
        (await protectPlayback(
          media,
          audio.current,
          () => {
            utterance++;
            if (interruptKey)
              void api("/api/voice/sessions/interrupt", "POST", {
                interruptKey,
                reviewAction: reviewAtMic.current,
                utterance,
              }, active.id).catch(() => {});
            if (cancelReadback())
              setNotice("Read-back paused. You can speak now.");
            transcript.current.start();
          },
          () => {
            if (interruptKey)
              void api("/api/voice/sessions/interrupt", "POST", {
                interruptKey,
                utterance,
                phase: "end",
              }, active.id).catch(() => {});
          },
        ));
      if (epoch !== voiceEpoch.current) {
        player?.close();
        return;
      }
      voicePlayback.current = player;
      const peer = new RTCPeerConnection();
      pc.current = peer;
      peer.ontrack = (e) => {
        if (peer === pc.current && audio.current) {
          const stream = e.streams[0] ?? new MediaStream([e.track]);
          player?.setSpeaker(stream);
          audio.current.srcObject = stream;
          void audio.current
            .play()
            .catch(() => setNotice("Allow audio playback in your browser."));
        }
      };
      const upstream = player?.microphone ?? media;
      upstream.getTracks().forEach((t) => peer.addTrack(t, upstream));
      const channel = peer.createDataChannel("oai-events");
      channel.onmessage = (e) => {
        if (peer !== pc.current) return;
        const event = JSON.parse(e.data);
        if (event.type === "session.commentary.appended") player?.allowReply();
        if (
          event.type === "session.input_transcript.delta" &&
          typeof event.delta === "string"
        ) {
          transcript.current.add(event.start_ms ?? 0, event.end_ms ?? event.start_ms ?? 0, event.delta);
          const words = transcript.current.prompts().join(" ");
          setLiveWords(words);
          if (words) {
            window.clearTimeout(voiceDeadline.current);
            voiceDeadline.current = window.setTimeout(() =>
              setNotice("I’m still waiting for a verified answer. Your question is in the chat."), 12000);
          }
        }
        if (event.type === "session.started" && !connected) {
          connected = true;
          setVoice("Connected");
          // The opening greeting is model audio, before any delegated answer.
          if (utterance === 0) player?.allowReply();
        }
        if (event.type === "session.closed") {
          stop();
          setNotice("Voice session ended.");
        }
      };
      peer.onconnectionstatechange = () => {
        if (peer !== pc.current) return;
        if (["disconnected", "failed"].includes(peer.connectionState)) {
          stop();
          setNotice("Voice disconnected. Your text session is available.");
        }
      };
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      if (peer.iceGatheringState !== "complete")
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            peer.removeEventListener("icegatheringstatechange", ready);
            reject(Error("Voice network setup timed out."));
          }, 10000);
          function ready() {
            if (peer.iceGatheringState === "complete") {
              clearTimeout(timeout);
              peer.removeEventListener("icegatheringstatechange", ready);
              resolve();
            }
          }
          peer.addEventListener("icegatheringstatechange", ready);
          ready();
        });
      if (epoch !== voiceEpoch.current) return;
      const attemptId = crypto.randomUUID();
      voiceAttempt.current = { id: attemptId, conversation: active.id };
      const answer = await api("/api/voice/sessions", "POST", {
        attemptId,
        sdp: peer.localDescription?.sdp,
      }, active.id);
      if (peer !== pc.current) {
        await api("/api/voice/sessions", "DELETE", { attemptId }, active.id).catch(() => {});
        return;
      }
      interruptKey = answer.interruptKey;
      streamId.current = answer.voiceStreamId;
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (e) {
      if (epoch !== voiceEpoch.current) return;
      stop();
      setNotice(
        (e as Error).name === "NotAllowedError"
          ? "Microphone permission was denied. Enable it in the browser or type below."
          : (e as Error).message,
      );
    }
  }
  const controlsDisabled = !ready || switching;
  const lastAction = items.findLastIndex(
    ({ value }) =>
      value.action ||
      value.reviewCleared ||
      value.title === "Dispute received" ||
      value.title === "Already confirmed" ||
      value.title === "Dispute request",
  );
  const reviewAction = items[lastAction]?.value.readback
    ? items[lastAction]?.value.action
    : undefined;
  useEffect(() => {
    const node = reviewText.current;
    if (!session || !node || !reviewAction || acknowledgedReview.current === reviewAction)
      return;
    let visible = false,
      disposed = false,
      sending = false,
      retries = 0;
    let retry: number | undefined;
    const acknowledge = async () => {
      if (
        disposed ||
        sending ||
        !visible ||
        document.visibilityState !== "visible" ||
        acknowledgedReview.current === reviewAction ||
        traceDialog.current?.open ||
        node.closest("[inert]")
      )
        return;
      sending = true;
      reviewAtMic.current = reviewAction;
      try {
        const response = await conversationFetch(session.id,
          "/api/actions/" + reviewAction + "/displayed",
          { method: "POST" },
        );
        if (response.ok) acknowledgedReview.current = reviewAction;
        else if (response.status >= 500)
          throw Error("Review acknowledgement unavailable");
      } catch {
        if (!disposed && retries++ < 2)
          retry = window.setTimeout(acknowledge, 500);
      } finally {
        sending = false;
      }
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting && entry.intersectionRatio >= 0.99;
        void acknowledge();
      },
      { threshold: [0, 0.99] },
    );
    observer.observe(node);
    document.addEventListener("visibilitychange", acknowledge);
    const dialog = traceDialog.current;
    dialog?.addEventListener("close", acknowledge);
    return () => {
      disposed = true;
      observer.disconnect();
      window.clearTimeout(retry);
      document.removeEventListener("visibilitychange", acknowledge);
      dialog?.removeEventListener("close", acknowledge);
    };
  }, [session?.id, reviewAction, lastAction, sidebar]);
  const toggleSidebar = () => {
    if (window.matchMedia("(max-width: 740px)").matches) setSidebar(!sidebar);
    else setCollapsed(!collapsed);
  };
  const showTrace = async () => {
    setSidebar(false);
    try {
      const active = session ?? await signIn(persona);
      setTraceSource("This conversation");
      setTraces(await api("/api/traces", "GET", undefined, active.id));
    } catch (e) {
      setNotice(String(e));
    }
  };
  return (
    <div
      className={
        "workspace" +
        (sidebar ? " nav-open" : "") +
        (collapsed ? " nav-small" : "")
      }
    >
      {sidebar && (
        <button
          className="shade"
          aria-label="Close navigation"
          onClick={() => setSidebar(false)}
        />
      )}
      <aside
        className="rail"
        aria-label="Workspace navigation"
        onKeyDown={(e) => {
          if (e.key === "Escape") setSidebar(false);
        }}
      >
        <div className="brand">
          <Mark /> Servicing desk
          <button
            className="icon mobile-close"
            aria-label="Close sidebar"
            onClick={() => setSidebar(false)}
          >
            <Icon name="close" />
          </button>
        </div>
        <button
          className="new-chat"
          disabled={controlsDisabled}
          onClick={() => void newChat(persona)}
        >
          <Icon name="plus" />
          New chat
        </button>
        <div className="rail-label">Conversation</div>
        <button
          className="current-chat"
          onClick={() => {
            setSidebar(false);
            draft.current?.focus();
          }}
        >
          <Icon name="chat" />
          <span>{items[0]?.prompt || pending || "Loan enquiries"}</span>
        </button>
        <div className="rail-bottom">
          <button
            className="nav-tool"
            disabled={controlsDisabled}
            onClick={() => void showTrace()}
          >
            <Icon name="trace" />
            View request trace
          </button>
          <a className="nav-tool" href="/docs" target="_blank" rel="noreferrer">
            <Icon name="code" />
            API reference
          </a>
          <label className="account">
            <span className="avatar">{name.slice(0, 1)}</span>
            <span>
              <b>{name}</b>
              <small>Demo borrower</small>
            </span>
            <Icon name="chevron" />
            <select
              aria-label="Borrower"
              value={persona}
              disabled={controlsDisabled}
              onChange={(e) => void newChat(e.target.value)}
            >
              <option value="asha">Asha</option>
              <option value="dev">Dev</option>
            </select>
          </label>
        </div>
      </aside>
      <main inert={sidebar}>
        <header className="topbar">
          <div>
            <button
              className="icon"
              onClick={toggleSidebar}
              aria-label="Toggle sidebar"
            >
              <Icon name="menu" />
            </button>
            <span className="top-divider" />
            Loan assistant
          </div>
          <span className="demo">
            <i />
            Demo workspace
          </span>
        </header>
        <div className={"chat-body" + (inThread ? " has-thread" : " welcome")}>
          {!inThread && (
            <div className="intro">
              <Mark large />
              <h1>How can I help, {name}?</h1>
              <p>Ask about your loan, a payment, or a prepayment estimate.</p>
            </div>
          )}
          {inThread && (
            <div
              className="messages"
              ref={scroll}
              onScroll={(e) => {
                const el = e.currentTarget;
                if (Math.abs(el.scrollTop - automaticScrollTop.current) < 1) return;
                follow.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 90;
              }}
            >
              {!items.length && !pending && !liveWords && voice !== "Off" && (
                <div className="listening-intro">
                  <Mark large />
                  <h1>
                    {voice === "Connected"
                      ? "Listening, " + name + "."
                      : "Connecting voice…"}
                  </h1>
                  <p>
                    {voice === "Connected"
                      ? "Ask your question aloud or type below."
                      : "Allow microphone access to start talking."}
                  </p>
                </div>
              )}
              <div
                className="thread"
                role="log"
                aria-label="Conversation"
                aria-live="polite"
              >
                {items.map((item, i) => (
                  <div className="exchange" key={i}>
                    <div className="user-msg">
                      {item.spoken && <Icon name="voice" size={15} />}
                      {item.prompt}
                    </div>
                    <article className="reply">
                      <div className="byline">
                        <Mark />
                        Loan assistant
                      </div>
                      <h2
                        className={
                          item.value.conversational
                            ? "screen-reader-only"
                            : undefined
                        }
                      >
                        {item.value.title}
                      </h2>
                      {(item.value.parts ?? [item.value]).map((part, index) => (
                        <div className="answer-part" key={index}>
                          <p
                            className="reply-text"
                            ref={
                              reviewAction && i === lastAction && !item.value.parts
                                ? reviewText
                                : undefined
                            }
                          >
                            {part.visual?.summary ?? part.text}
                          </p>
                          {part.visual && <Visual data={part.visual} />}
                        </div>
                      ))}
                      {item.value.facts && (
                        <details className="breakdown">
                          <summary>Calculation details</summary>
                          <table aria-label="Calculation details">
                            <tbody>
                              {item.value.facts.map((fact) => (
                                <tr key={fact.label}>
                                  <th scope="row">{fact.label}</th>
                                  <td>{fact.value}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </details>
                      )}
                      {item.value.action && i === lastAction && !pending && (
                        <>
                          <button
                            className="confirm"
                            disabled={busy}
                            onClick={() =>
                              void turn(item.value.actionKind === "escalation" ? "Confirm escalation" : "Confirm dispute", item.value.action)
                            }
                          >
                            {item.value.actionKind === "escalation" ? "Confirm escalation" : "Confirm dispute"} <Icon name="arrow" size={15} />
                          </button>
                          {item.value.readback && voice === "Connected" && (
                            <button
                              className="readback-replay"
                              onClick={() =>
                                void playReadback(item.value.action!)
                              }
                            >
                              Read payment details again
                            </button>
                          )}
                        </>
                      )}
                      <footer>
                        {item.value.sources.length > 0 && (
                          <details className="sources">
                            <summary>
                              <Icon name="document" size={14} />
                              {item.value.sources.length}{" "}
                              {item.value.sources.length === 1
                                ? "source"
                                : "sources"}
                              <Icon name="chevron" size={13} />
                            </summary>
                            <ul>
                              {item.value.parts
                                ? item.value.parts
                                    .filter((part) => part.sources.length)
                                    .map((part, index) => (
                                      <li key={index}>
                                        {part.title} · {part.sources.join(", ")}
                                      </li>
                                    ))
                                : item.value.sources.map((source) => (
                                    <li key={source}>{source}</li>
                                  ))}
                            </ul>
                          </details>
                        )}
                        {item.ms !== undefined && (
                          <span className="render-time">{item.ms} ms</span>
                        )}
                      </footer>
                    </article>
                  </div>
                ))}
                {(pending || liveWords) && (
                  <div className="user-msg">
                    {liveWords && !pending && <Icon name="voice" size={15} />}
                    {pending || liveWords}
                  </div>
                )}
                {busy && (
                  <p className="checking" role="status">
                    <Mark /> Checking your records…
                  </p>
                )}
              </div>
            </div>
          )}
          <div className="compose-area">
            {notice && (
              <p className="notice" role="alert">
                {notice}
              </p>
            )}
            <form
              className={"composer" + (voice !== "Off" ? " voice-on" : "")}
              onSubmit={(e) => {
                e.preventDefault();
                if (input.trim()) void turn(input.trim());
              }}
            >
              <textarea
                id="message"
                aria-label="Your question"
                ref={draft}
                rows={1}
                maxLength={1600}
                placeholder="Message loan assistant…"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    if (input.trim()) void turn(input.trim());
                  }
                }}
              />
              <div className="compose-tools">
                <div className="suggest-wrap" ref={optionsBox}>
                  <button
                    type="button"
                    className="suggest-toggle"
                    aria-expanded={options}
                    onClick={() => setOptions(!options)}
                  >
                    <Icon name="plus" size={17} />
                    Suggestions
                  </button>
                  {options && (
                    <div className="suggest-menu">
                      {suggestions.map((s) => (
                        <button
                          type="button"
                          key={s.text}
                          disabled={controlsDisabled || busy}
                          onClick={() => void turn(s.text)}
                        >
                          <Icon name={s.icon} />
                          {s.text}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="compose-right">
                  <button
                    type="button"
                    className={"voice-btn" + (voice !== "Off" ? " active" : "")}
                    disabled={controlsDisabled}
                    aria-label={
                      voice === "Off"
                        ? "Connect microphone"
                        : "Disconnect · " + voice
                    }
                    onClick={() => void toggleVoice()}
                  >
                    <Icon
                      name={voice === "Connected" ? "stop" : "voice"}
                      size={16}
                    />
                    {voice === "Off"
                      ? "Voice"
                      : voice === "Connecting"
                        ? "Cancel connection"
                        : "End voice"}
                  </button>
                  <button
                    className="send"
                    aria-label="Send"
                    disabled={!input.trim() || controlsDisabled || busy}
                  >
                    <Icon name="send" size={18} />
                  </button>
                </div>
              </div>
            </form>
            {!inThread && (
              <div className="starters">
                {suggestions.slice(0, 3).map((s) => (
                  <button
                    key={s.text}
                    disabled={controlsDisabled}
                    onClick={() => void turn(s.text)}
                  >
                    <Icon name={s.icon} size={15} />
                    {s.text}
                  </button>
                ))}
              </div>
            )}
            {voice !== "Off" && (
              <div className="voice-status" role="status">
                <span className="level">▂▅▇▃</span>
                {voice === "Connected"
                  ? "Microphone on · Speak naturally"
                  : "Connecting your microphone…"}
              </div>
            )}
          </div>
        </div>
        <audio ref={audio} autoPlay playsInline />
      </main>
      {traces && (
        <dialog
          ref={traceDialog}
          className="trace-dialog"
          onCancel={() => setTraces(null)}
        >
          <div className="dialog-head">
            <h2>Request trace</h2>
            <button
              className="icon"
              aria-label="Close request trace"
              onClick={() => setTraces(null)}
            >
              <Icon name="close" />
            </button>
          </div>
          <p>{traceSource}</p>
          <label>
            Open a saved fault run{" "}
            <input
              type="file"
              accept=".json"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                try {
                  if (file.size > 1000000) throw Error();
                  const runs = JSON.parse(await file.text());
                  if (!Array.isArray(runs)) throw Error();
                  const measured: Trace[] = runs.flatMap((run) =>
                    (run.traces ?? []).map((trace: Trace) => ({
                      id: String(run.scenario) + " / " + trace.id,
                      spans: trace.spans,
                    })),
                  );
                  if (
                    !measured.length ||
                    !measured.every(
                      (t) =>
                        Array.isArray(t.spans) &&
                        t.spans.every(
                          (s) =>
                            typeof s.operation === "string" &&
                            Number.isFinite(s.ms) &&
                            typeof s.outcome === "string",
                        ),
                    )
                  )
                    throw Error();
                  setTraces(measured);
                  setTraceSource(file.name);
                  setTraceError("");
                } catch {
                  setTraceError(
                    "Choose a JSON report generated by the fault runner.",
                  );
                }
              }}
            />
          </label>
          {!traces.length && <p>Send a request to see its timings.</p>}
          {traces
            .slice()
            .reverse()
            .map((t) => (
              <details key={t.id}>
                <summary>
                  {t.id.includes(" / ")
                    ? t.id.split(" / ")[0] +
                      " / " +
                      t.id.split(" / ")[1].slice(0, 8)
                    : t.id.slice(0, 8)}{" "}
                  · {t.spans.at(-1)?.ms} ms
                </summary>
                {t.spans.map((s, i) => (
                  <p key={i}>
                    <code>{s.operation}</code> {s.ms} ms · {s.outcome}
                  </p>
                ))}
              </details>
            ))}
          {traceError && <p role="alert">{traceError}</p>}
        </dialog>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
