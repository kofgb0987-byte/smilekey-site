// components/AskWidget.js — 전 페이지 하단 "물어보기" 버튼 + 채팅창
//   말풍선 대화: 입력 → POST /api/ask(prev=앞선 문답 id) → /api/ask/answer 폴링(2.5초, 최대 100초) → 답변 말풍선 + 전화/문자 버튼
//   AI·구글 유입은 전화보다 문자를 고르는 층이라(2026-09 실측) 글로 묻는 창구가 필요했다. 답변 목적은 상담이 아니라 전화·문자로 넘기는 것.
//   2026-11-20: 양식(글 적고 보내기) → 채팅(말풍선·아래 입력줄·이어 묻기)으로 변경. 회신 번호 칸은 없앴다(가게가 먼저 연락한다는 약속을 하지 않으므로).
import { useEffect, useRef, useState } from "react";

const PHONE = "010-3503-6919";
const POLL_MS = 2500;
const POLL_MAX_MS = 100_000;
const STORE = "smilekey-ask-chat";
const KEEP_MS = 30 * 60_000;
const QUICK = ["차 키를 잃어버렸어요", "스마트키 하나 더 만들고 싶어요", "차 문이 잠겼어요", "도어락이 고장났어요"];

const ga = (name, params = {}) => {
  if (typeof window !== "undefined" && typeof window.gtag === "function") window.gtag("event", name, { event_category: "ask", ...params });
};

// 답변 본문의 주소(최근 작업 사례 글)를 누를 수 있게 — 워커 guard 가 사이트·사례 글 주소만 남긴다
const linkify = (text) =>
  String(text || "").split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
    /^https?:\/\//.test(part)
      ? <a key={i} href={part} target="_blank" rel="noopener" onClick={() => ga("ask_case_link")} style={{ color: "#1e40af", textDecoration: "underline", wordBreak: "break-all" }}>{part}</a>
      : part
  );

const bubble = { maxWidth: "84%", padding: "9px 12px", borderRadius: 16, fontSize: 14.5, lineHeight: 1.55, whiteSpace: "pre-wrap", wordBreak: "break-word" };
const shopBubble = { ...bubble, background: "#fff", color: "#111827", borderTopLeftRadius: 4, boxShadow: "0 1px 2px rgba(15,23,42,0.08)" };
const meBubble = { ...bubble, background: "#1e40af", color: "#fff", borderTopRightRadius: 4, marginLeft: "auto" };
const pill = { flex: 1, textAlign: "center", padding: "8px 10px", borderRadius: 999, fontWeight: 700, textDecoration: "none", fontSize: 13.5 };

export default function AskWidget() {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState([]); // { role: "me" | "shop" | "note", text, link?, id?, call? }
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState(null); // { id, ts } — 답을 기다리는 질문
  const [vp, setVp] = useState(null); // { h, kb } — 보이는 화면 높이와 키보드 높이
  const pollRef = useRef(null);
  const msgsRef = useRef([]);
  const threadRef = useRef(null);
  const inputRef = useRef(null);
  const trapRef = useRef(null);
  const restored = useRef(false);

  const busy = sending || !!pending;
  const push = (m) => setMsgs((list) => [...list, m]);
  const stopPolling = () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };

  function startPolling(id, ts) {
    stopPolling();
    pollRef.current = setInterval(async () => {
      const passed = Date.now() - ts;
      if (passed > POLL_MAX_MS) {
        stopPolling(); setPending(null); ga("ask_timeout");
        push({ role: "shop", call: true, text: "지금은 바로 답을 드리기 어렵습니다. 질문은 접수되어 있으니, 급하시면 전화 주시면 바로 안내드립니다." });
        return;
      }
      try {
        const r = await fetch(`/api/ask/answer?id=${encodeURIComponent(id)}`, { cache: "no-store" });
        const d = await r.json();
        if (d.status === "ready" && pollRef.current) {
          stopPolling(); setPending(null);
          push({ role: "shop", call: true, id, text: d.reply, link: d.link || "" });
          ga("ask_answered", { value: Math.round(passed / 1000) });
        }
      } catch {}
    }, POLL_MS);
  }

  // 대화 도중 페이지를 옮겨도 같은 탭이면 이어진다
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORE) || "null");
      if (saved && Date.now() - saved.ts < KEEP_MS && Array.isArray(saved.msgs)) {
        setMsgs(saved.msgs);
        if (saved.pending && Date.now() - saved.pending.ts < POLL_MAX_MS) { setPending(saved.pending); startPolling(saved.pending.id, saved.pending.ts); }
      }
    } catch {}
    restored.current = true;
    return stopPolling;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    msgsRef.current = msgs;
    if (!restored.current) return;
    try {
      if (msgs.length) sessionStorage.setItem(STORE, JSON.stringify({ msgs, pending, ts: Date.now() }));
      else sessionStorage.removeItem(STORE);
    } catch {}
  }, [msgs, pending]);

  // 새 말풍선이 생기면 맨 아래로
  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, pending, sending, open, vp]);

  // 휴대폰 키보드가 입력줄을 가리지 않게: 보이는 화면(visualViewport)에 맞춰 창 위치·높이를 잡는다
  useEffect(() => {
    if (!open) return;
    const vv = window.visualViewport;
    const update = () => {
      const h = vv ? vv.height : window.innerHeight;
      const kb = vv ? window.innerHeight - vv.height - vv.offsetTop : 0;
      setVp({ h, kb: kb > 80 ? kb : 0 });
    };
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  const grow = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 104) + "px";
  };
  useEffect(grow, [input]);

  async function send(text) {
    const q = String(text ?? input).trim();
    if (q.length < 2 || busy) return;
    const prev = msgsRef.current.filter((m) => m.id).map((m) => m.id).slice(-4);
    setInput("");
    push({ role: "me", text: q });
    setSending(true);
    ga("ask_submit", { turn: prev.length + 1, quick: text ? 1 : 0 });
    try {
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, prev, page: window.location.pathname, website: trapRef.current?.value || "" }),
      });
      if (r.status === 429) { push({ role: "note", text: `지금 질문이 많이 몰려 잠시 쉬고 있습니다. 급하시면 전화(${PHONE})로 문의해 주세요.` }); return; }
      const d = await r.json();
      if (!d.ok || !d.id) { push({ role: "note", text: `죄송합니다, 전송이 되지 않았습니다. 전화(${PHONE})로 문의해 주시면 바로 도와드리겠습니다.` }); return; }
      const next = { id: d.id, ts: Date.now() };
      setPending(next);
      startPolling(next.id, next.ts);
    } catch {
      push({ role: "note", text: `죄송합니다, 전송이 되지 않았습니다. 전화(${PHONE})로 문의해 주시면 바로 도와드리겠습니다.` });
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(e) {
    // PC는 Enter 로 보내고 Shift+Enter 로 줄바꿈. 휴대폰은 Enter 가 줄바꿈(보내기는 버튼). 한글 조합 중 Enter 는 무시.
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    e.preventDefault();
    send();
  }

  function reset() {
    stopPolling();
    setPending(null); setSending(false); setMsgs([]); setInput("");
    try { sessionStorage.removeItem(STORE); } catch {}
  }

  const toggle = () => { const next = !open; setOpen(next); if (next) ga("ask_open"); };
  const lastCall = msgs.reduce((acc, m, i) => (m.call ? i : acc), -1);
  const kb = vp?.kb || 0;
  const panelPos = vp
    ? { bottom: kb ? kb + 8 : "calc(66px + env(safe-area-inset-bottom))", height: Math.min(560, vp.h - (kb ? 16 : 82)) }
    : { bottom: "calc(66px + env(safe-area-inset-bottom))", height: "min(560px, calc(100vh - 82px))" };
  const canSend = input.trim().length >= 2 && !busy;

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={false}
          aria-label="채팅으로 물어보기"
          style={{
            position: "fixed", right: 14, bottom: "calc(66px + env(safe-area-inset-bottom))", zIndex: 1001,
            background: "#1e40af", color: "#fff", border: 0, borderRadius: 999, padding: "10px 16px",
            fontSize: 14, fontWeight: 700, boxShadow: "0 6px 16px rgba(30,64,175,0.35)", cursor: "pointer",
          }}
        >
          💬 물어보기{msgs.length ? " ●" : ""}
        </button>
      )}

      {open && (
        <section
          role="dialog"
          aria-label="중앙열쇠와 채팅"
          style={{
            position: "fixed", right: 12, zIndex: 1002, ...panelPos,
            width: "min(380px, calc(100vw - 24px))", display: "flex", flexDirection: "column", overflow: "hidden",
            background: "#eef2f7", borderRadius: 18, boxShadow: "0 12px 32px rgba(15,23,42,0.28)", border: "1px solid #e5e7eb", color: "#111827",
          }}
        >
          <style>{`@keyframes askDot{0%,60%,100%{opacity:.25;transform:translateY(0)}30%{opacity:1;transform:translateY(-3px)}}`}</style>

          <header style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 10px 10px 14px", background: "#1e40af", color: "#fff", flex: "none" }}>
            <div style={{ width: 34, height: 34, borderRadius: 999, background: "#fff", display: "grid", placeItems: "center", fontSize: 18, flex: "none" }} aria-hidden="true">🔑</div>
            <div style={{ flex: 1, minWidth: 0, lineHeight: 1.25 }}>
              <div style={{ fontWeight: 800, fontSize: 15 }}>중앙열쇠</div>
              <div style={{ fontSize: 12, opacity: 0.85 }}>보통 30초 안에 답해요</div>
            </div>
            <a href={`tel:${PHONE}`} onClick={() => ga("ask_to_call", { stage: "header" })} aria-label={`전화 ${PHONE}`} style={{ color: "#fff", textDecoration: "none", fontSize: 13, fontWeight: 700, padding: "7px 10px", borderRadius: 999, background: "rgba(255,255,255,0.16)", flex: "none" }}>📞 전화</a>
            <button type="button" onClick={toggle} aria-label="채팅 닫기" style={{ background: "none", border: 0, color: "#fff", fontSize: 20, lineHeight: 1, padding: "6px 8px", cursor: "pointer", flex: "none" }}>✕</button>
          </header>

          <div ref={threadRef} aria-live="polite" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 10px", display: "flex", flexDirection: "column", gap: 8, overscrollBehavior: "contain" }}>
            <div style={shopBubble}>
              안녕하세요, 중앙열쇠입니다. 차종이랑 상황을 편하게 적어 주세요.{"\n"}급하시면 전화 {PHONE}가 가장 빠릅니다.
            </div>

            {msgs.length === 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                {QUICK.map((t) => (
                  <button key={t} type="button" disabled={busy} onClick={() => send(t)} style={{ background: "#fff", color: "#1e40af", border: "1.5px solid #bfdbfe", borderRadius: 999, padding: "7px 12px", fontSize: 13.5, fontWeight: 600, cursor: "pointer" }}>{t}</button>
                ))}
              </div>
            )}

            {msgs.map((m, i) =>
              m.role === "me" ? (
                <div key={i} style={meBubble}>{m.text}</div>
              ) : m.role === "note" ? (
                <div key={i} style={{ alignSelf: "center", maxWidth: "92%", textAlign: "center", fontSize: 12.5, color: "#b91c1c", padding: "2px 6px" }}>{m.text}</div>
              ) : (
                <div key={i} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={shopBubble}>
                    {linkify(m.text)}
                    {m.link && (
                      <div style={{ marginTop: 6, fontSize: 13.5 }}>
                        <a href={m.link} style={{ color: "#1e40af", textDecoration: "underline" }}>자세한 안내 글 보기 →</a>
                      </div>
                    )}
                  </div>
                  {i === lastCall && !busy && (
                    <div style={{ display: "flex", gap: 6, maxWidth: "84%" }}>
                      <a href={`tel:${PHONE}`} onClick={() => ga("ask_to_call", { stage: "ready" })} style={{ ...pill, background: "#22c55e", color: "#fff" }}>📞 전화하기</a>
                      <a href={`sms:${PHONE}`} onClick={() => ga("ask_to_sms", { stage: "ready" })} style={{ ...pill, background: "#fff", color: "#1e40af", border: "1.5px solid #1e40af" }}>💬 문자하기</a>
                    </div>
                  )}
                </div>
              )
            )}

            {busy && (
              <div style={{ ...shopBubble, display: "flex", alignItems: "center", gap: 4, padding: "12px 14px" }} aria-label="답변을 쓰고 있습니다">
                {[0, 1, 2].map((n) => (
                  <span key={n} style={{ width: 7, height: 7, borderRadius: 999, background: "#64748b", animation: `askDot 1.2s ${n * 0.18}s infinite` }} />
                ))}
              </div>
            )}

            {msgs.length === 0 ? (
              <p style={{ margin: "auto 4px 0", paddingTop: 10, color: "#94a3b8", fontSize: 11.5, lineHeight: 1.5, textAlign: "center" }}>
                비용은 전화로 안내드리고, 문 여는 방법은 안전을 위해 안내하지 않습니다. 대화 내용은 답변에만 쓰고 30일 뒤 지워집니다.
              </p>
            ) : (
              !busy && (
                <button type="button" onClick={reset} style={{ alignSelf: "center", marginTop: 2, background: "none", border: 0, color: "#94a3b8", fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>대화 새로 시작</button>
              )
            )}
          </div>

          <form
            onSubmit={(e) => { e.preventDefault(); send(); inputRef.current?.focus(); }}
            style={{ display: "flex", alignItems: "flex-end", gap: 8, padding: "8px 10px", background: "#fff", borderTop: "1px solid #e5e7eb", flex: "none" }}
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              maxLength={1000}
              rows={1}
              enterKeyHint="send"
              aria-label="메시지 입력"
              placeholder={msgs.length ? "이어서 물어보세요" : "예) 2018년식 그랜저 키 분실"}
              style={{ flex: 1, minWidth: 0, boxSizing: "border-box", padding: "9px 12px", borderRadius: 18, border: "1px solid #d1d5db", fontSize: 16, lineHeight: 1.4, resize: "none", fontFamily: "inherit", outline: "none", background: "#f8fafc" }}
            />
            {/* 허니팟: 사람은 못 보고 봇만 채운다 */}
            <input ref={trapRef} name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: -9999, width: 1, height: 1, opacity: 0 }} />
            <button
              type="submit"
              disabled={!canSend}
              aria-label="보내기"
              style={{ flex: "none", width: 40, height: 40, borderRadius: 999, border: 0, background: canSend ? "#1e40af" : "#cbd5e1", color: "#fff", fontSize: 18, fontWeight: 800, cursor: canSend ? "pointer" : "default" }}
            >
              ↑
            </button>
          </form>
        </section>
      )}
    </>
  );
}
