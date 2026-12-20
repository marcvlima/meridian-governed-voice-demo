/* Meridian Line demo panel — dependency-free SPA. Talks to the demo server
   over WebSocket /session; renders transcript, audit trail (with Greenlight
   provenance), confirmation card and the evals/closed-loop indicator.

   Voice path (real Azure speech-to-speech): getUserMedia → AudioWorklet
   (ScriptProcessor fallback) → PCM16 mono 24 kHz → {audio_chunk} over WS;
   agent {audio_delta} PCM16/24kHz chunks → AudioContext playback queue.
   Mic start during playback = barge-in → {interrupt} + local queue clear;
   server-side VAD truncates too (voice_state user_speaking → clear). */
(() => {
  const $ = (sel) => document.querySelector(sel);
  const connectBtn = $("#connect");
  const endBtn = $("#end");
  const sendBtn = $("#send");
  const status = $("#status");
  const personaSel = $("#persona");
  const utteranceInput = $("#utterance");
  const transcriptEl = $("#transcript");
  const auditEl = $("#audit");
  const confirmation = $("#confirmation");
  const confirmationBody = $("#confirmation-body");
  const callbar = $(".callbar");
  const callStatusLabel = $("#call-status-label");
  const latencyEl = $("#latency");
  const aliasEl = $("#alias-value");
  const evalsBody = $("#evals-body");
  const micBtn = $("#mic");
  const micLabel = $("#mic-label");
  const micStateEl = $("#mic-state");
  const modeBadge = $("#voice-mode");
  const micDevSel = $("#mic-device");
  const spkDevSel = $("#spk-device");
  const spkAudioEl = $("#spk-out");
  const micLevelEl = $("#mic-level");
  const micInfoEl = $("#mic-info");
  const inputSrcSel = $("#input-source");
  const handoffEl = $("#handoff");
  const handoffTitle = $("#handoff-title");
  const handoffBody = $("#handoff-body");
  const endScreen = $("#end-screen");
  const endReasonEl = $("#end-reason");
  const endTraceEl = $("#end-trace");
  const endNextEl = $("#end-next");

  // ── Monitor mode — Input · Ponte makes the panel a watcher: it opens a
  //    /monitor socket, plays BOTH sides (client audio_in + concierge
  //    audio_delta) through the speaker queue, mic stays OFF, and the
  //    bridge session's transcript + audit trail stream live.
  let monitorWs = null;
  let monitoring = false;

  function openMonitor() {
    if (monitorWs && monitorWs.readyState <= WebSocket.OPEN) return;
    monitorWs = new WebSocket(`ws://${location.host}/monitor`);
    monitorWs.onmessage = (ev) => handleSessionMsg(JSON.parse(ev.data));
    monitorWs.onopen = () => {
      status.textContent = "monitoring";
      status.classList.add("on");
    };
    monitorWs.onclose = () => {
      monitorWs = null;
      if (monitoring) {
        // Keep watching — bridge calls can start any moment.
        setTimeout(openMonitor, 1000);
      }
    };
  }

  inputSrcSel?.addEventListener("change", () => {
    monitoring = inputSrcSel.value === "bridge";
    if (monitoring) {
      if (micOn) stopMic();
      micBtn.disabled = true;
      openMonitor();
      status.textContent = "monitoring";
      status.classList.add("on");
    } else {
      monitorWs?.close();
      monitorWs = null;
      micBtn.disabled = !voiceAvailable;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        status.textContent = "disconnected";
        status.classList.remove("on");
      }
    }
  });

  // ── Audio routing — mic/speaker pickers, persisted across reloads. ──
  // Mic default preference: BlackHole (virtual device feeding the client
  // line). Speaker: the Mac's own speakers — audible for video capture,
  // and never routed back into BlackHole (no loop).
  const LS_MIC_DEV = "meridian.audio.micDeviceId";
  const LS_SPK_DEV = "meridian.audio.spkDeviceId";
  let playDest = null; // MediaStreamAudioDestinationNode — playback exit node

  async function refreshAudioDevices() {
    if (!navigator.mediaDevices?.enumerateDevices || !micDevSel) return;
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {
      return;
    }
    const fill = (sel, kind, prefKey, prefLabel) => {
      const devs = devices.filter((d) => d.kind === kind);
      const stored = localStorage.getItem(prefKey) ?? "";
      const prev = sel.value;
      sel.innerHTML = "";
      const def = document.createElement("option");
      def.value = "";
      def.textContent = "System default";
      sel.appendChild(def);
      for (const d of devs) {
        const o = document.createElement("option");
        o.value = d.deviceId;
        o.textContent = d.label || `device ${d.deviceId.slice(0, 8)}`;
        sel.appendChild(o);
      }
      const has = (id) => devs.some((d) => d.deviceId === id);
      if (stored && has(stored)) sel.value = stored;
      else if (prev && has(prev)) sel.value = prev;
      else if (prefLabel) {
        const hit = devs.find(
          (d) => (d.label || "").toLowerCase().includes(prefLabel.toLowerCase()),
        );
        sel.value = hit ? hit.deviceId : "";
      } else {
        sel.value = "";
      }
    };
    fill(micDevSel, "audioinput", LS_MIC_DEV, "BlackHole");
    fill(spkDevSel, "audiooutput", LS_SPK_DEV, "");
    applySpkDevice();
  }

  function applySpkDevice() {
    const id = spkDevSel?.value ?? "";
    localStorage.setItem(LS_SPK_DEV, id);
    // Preferred path — AudioContext.setSinkId (Chrome/Edge ≥110).
    if (playCtx && typeof playCtx.setSinkId === "function") {
      playCtx.setSinkId(id).catch(() => {});
      return;
    }
    if (!id) {
      // Default output — plain ctx.destination is fine.
      if (spkAudioEl) {
        spkAudioEl.pause();
        spkAudioEl.srcObject = null;
      }
      return;
    }
    // Fallback (Safari): route through an audio element so setSinkId works.
    if (!playDest) return; // playback ctx not created yet — applies on first audio
    spkAudioEl.srcObject = playDest.stream;
    if (typeof spkAudioEl.setSinkId === "function") {
      spkAudioEl.setSinkId(id).catch(() => {});
    }
    spkAudioEl.play().catch(() => {});
  }

  micDevSel?.addEventListener("change", async () => {
    localStorage.setItem(LS_MIC_DEV, micDevSel.value);
    // Mic swap mid-call: restart capture on the new device.
    if (micOn) {
      stopMic();
      await startMic();
    }
  });
  spkDevSel?.addEventListener("change", applySpkDevice);
  navigator.mediaDevices?.addEventListener?.("devicechange", refreshAudioDevices);
  refreshAudioDevices();

  let ws = null;
  let clientAlias = null;

  // ── Voice state ─────────────────────────────────────────────────
  let voiceAvailable = false;
  let micOn = false;
  let micState = "idle"; // idle | listening | thinking | speaking
  let capCtx = null;
  let capStream = null;
  let capSource = null;
  let capNode = null;
  let capSink = null;
  let capAnalyser = null;
  let micMeterRaf = 0;
  let playCtx = null;
  let playQueueEnd = 0;
  const playSources = new Set();
  let speaking = false;

  const MIC_LABELS = {
    idle: "Mic",
    listening: "Listening…",
    thinking: "Thinking…",
    speaking: "Speaking…",
  };

  function setMicState(s) {
    micState = s;
    micBtn.dataset.state = s;
    micLabel.textContent = MIC_LABELS[s] ?? "Mic";
    micStateEl.textContent = s === "idle" ? "" : s;
  }

  callbar.classList.add("off");

  // Spoken lines land instantly in the audit trail as MSG rows — the trail is
  // the single view; the server-side copy replaces this row on the next push.
  function addTranscript(speaker, text, kind) {
    const li = document.createElement("li");
    li.className = `et-transcript local ${kind ?? ""}`.trim();
    const tag = document.createElement("span");
    tag.className = "audit-tag t-txt";
    tag.textContent = "MSG";
    li.appendChild(tag);
    li.appendChild(document.createTextNode(`[${speaker}] ${text}`));
    prependRow(li);
    scrollIfNearTop();
  }

  // Transcript toggle — suppressed by default so the governed pipeline
  // events keep the reader's attention; click reveals the spoken lines.
  const msgToggle = $("#msg-toggle");
  msgToggle?.addEventListener("click", () => {
    const hidden = $(".audit-panel").classList.toggle("hide-msg");
    msgToggle.classList.toggle("off", hidden);
    msgToggle.textContent = hidden ? "Transcript: off" : "Transcript: on";
  });

  function badge(text, cls) {
    const b = document.createElement("span");
    b.className = `badge ${cls}`;
    b.textContent = text;
    return b;
  }

  // Stage chip per event type — the governed pipeline reads at a glance.
  const EVENT_TAGS = {
    turn_start: ["t-tool", "TOOL"],
    tool_call: ["t-tool", "CALL"],
    context_access: ["t-ctx", "CTX"],
    semantic_query: ["t-ctx", "CTX"],
    metric_consumed: ["t-ctx", "CTX"],
    policy_evaluation: ["t-gl", "GL"],
    policy_decision: ["t-gl", "GL"],
    op_invocation: ["t-op", "OP"],
    op_outcome: ["t-op", "OP"],
    transbordo: ["t-ho", "HANDOFF"],
    proactive_offer: ["t-tool", "OFFER"],
    transcript: ["t-txt", "MSG"],
    call_end: ["t-txt", "END"],
  };

  let pendingLi = null;
  function setPending(label) {
    if (pendingLi) pendingLi.remove();
    pendingLi = null;
    if (!label) return;
    pendingLi = document.createElement("li");
    pendingLi.className = "pending";
    const dot = document.createElement("span");
    dot.className = "pending-dot";
    pendingLi.appendChild(dot);
    pendingLi.append(document.createTextNode(label));
    auditEl.prepend(pendingLi);
    scrollIfNearTop();
  }

  // Newest-first insertion — rows carry a sortable order key (ts + seq) and
  // land at their SORTED position, never merely where the network dropped
  // them. Local transcript rows (no order key) pin right under the pending
  // row; their server-side copies render sorted.
  function prependRow(li) {
    const order = li.dataset.order ?? "";
    if (!order) {
      if (pendingLi && pendingLi.parentNode === auditEl)
        auditEl.insertBefore(li, pendingLi.nextSibling);
      else auditEl.prepend(li);
      return;
    }
    // Descending order — insert before the first row that is OLDER.
    for (const child of auditEl.children) {
      if (child === pendingLi) continue;
      if ((child.dataset.order ?? "") < order) {
        auditEl.insertBefore(li, child);
        return;
      }
    }
    auditEl.appendChild(li);
  }

  // Audit pushes arrive per governed event — coalesce into one repaint per
  // frame window so the trail doesn't flicker/reshuffle mid-run.
  let auditQueued = null;
  let auditTimer = null;
  function renderAudit(entries) {
    auditQueued = entries;
    if (auditTimer) return;
    auditTimer = setTimeout(() => {
      auditTimer = null;
      const pending = auditQueued;
      auditQueued = null;
      paintAudit(pending);
    }, 300);
  }

  // Auto-scroll only when the reader is already at the bottom — never yank
  // the view away from a row someone is reading.
  function scrollIfNearTop() {
    // Newest events land on top — only pin to the top when the reader is
    // already there; never yank the view away from an older row.
    if (auditEl.scrollTop < 90) auditEl.scrollTop = 0;
  }

  let lastPaintKey = "";
  function paintAudit(entries) {
    // Skip the rebuild when the bulk push carries nothing new — the live
    // audit_entry rows already rendered these entries; repainting only
    // reshuffles the view and reads as a delayed batch.
    const last = entries[entries.length - 1];
    const key = `${last?.audit_trace_id ?? ""}:${entries.length}:${last?.seq ?? 0}`;
    if (key === lastPaintKey) return;
    lastPaintKey = key;
    const savedTop = auditEl.scrollTop;
    setPending(null);
    auditEl.innerHTML = "";
    // Newest → oldest by the entries' OWN order keys (ts, seq) — never by
    // arrival order, which the network can reorder.
    const sorted = [...entries].sort(
      (a, b) => auditOrderKey(b).localeCompare(auditOrderKey(a)),
    );
    for (const e of sorted) {
      auditEl.appendChild(auditRow(e));
    }
    if (savedTop < 90) auditEl.scrollTop = 0;
  }

  // Deterministic audit order — ISO ts across traces, seq inside one trace.
  function auditOrderKey(e) {
    return `${e.ts ?? ""}#${String(e.seq ?? 0).padStart(6, "0")}`;
  }

  // A single entry pushed over SSE the moment it is written — lands at the
  // top, under any pending in-flight row. An outcome entry closes the
  // in-flight label: the governed hop it announced just landed.
  function pushAuditEntry(e) {
    if (e.event_type === "op_outcome" || e.event_type === "transbordo")
      setPending(null);
    prependRow(auditRow(e));
    // The pending row always pins to the very top — it is newer than any
    // landed entry regardless of seq.
    if (pendingLi) auditEl.prepend(pendingLi);
    scrollIfNearTop();
  }

  function auditRow(e) {
      const li = document.createElement("li");
      const verdict = e.decision?.verdict;
      li.className = `${verdict ?? ""} et-${e.event_type}`.trim();
      // Sorted-insertion key — (ts, seq) makes the audit order total and
      // deterministic across traces and SSE arrival order.
      li.dataset.order = auditOrderKey(e);

      // Stage chip — TOOL / CTX / GL / OP / HANDOFF / OFFER / MSG
      const [tagCls, tagText] = EVENT_TAGS[e.event_type] ?? ["t-txt", e.event_type];
      const tag = document.createElement("span");
      tag.className =
        "audit-tag " +
        (e.event_type === "policy_decision"
          ? `t-gl ${verdict === "Deny" ? "bad" : verdict === "Transbordo" ? "esc" : ""}`.trim()
          : tagCls);
      tag.textContent = tagText;
      li.appendChild(tag);

      // Audit order number — the seq the logger stamped on the entry.
      if (e.seq !== undefined) {
        const s = document.createElement("span");
        s.className = "audit-seq";
        s.textContent = `#${e.seq}`;
        li.appendChild(s);
      }

      // Turno / Intenção → Métricas AWS Context → Decisão AWS Greenlight → clause
      const line = document.createElement("span");
      line.textContent =
        e.event_type === "transcript"
          ? `[${e.payload?.speaker ?? "?"}] ${e.payload?.text ?? ""}`
          : e.event_type === "transbordo"
            ? `[${e.turn_id}] transbordo — ${e.payload?.detected_intent ?? e.payload?.reason ?? "handoff"}`
            : e.event_type === "proactive_offer"
              ? `[${e.turn_id}] proactive_offer — ${e.payload?.offer ?? e.payload?.summary ?? "offer"}`
            : e.event_type === "tool_call"
              ? `[${e.turn_id}] tool_call — ${e.payload?.tool ?? "?"}${e.payload?.queued ? " (queued)" : ""}`
            : e.event_type === "policy_decision"
              ? `[${e.turn_id}] policy_decision — ${e.payload?.tool ?? "?"}: ${verdict ?? "?"}`
              : e.event_type === "policy_evaluation"
                ? `[${e.turn_id}] policy_evaluation — ${e.payload?.tool ?? "?"} → Greenlight`
                : e.event_type === "op_invocation"
                  ? `[${e.turn_id}] op_invocation — ${e.payload?.op_kind ?? e.payload?.tool ?? "?"} → ${e.payload?.via ?? "gateway"}`
                  : `[${e.turn_id}] ${e.event_type === "turn_start" ? (e.payload?.tool ?? e.event_type) : e.event_type}`;
      li.appendChild(line);

      if (e.metric) {
        const m = document.createElement("span");
        m.className = "audit-metric";
        m.textContent = ` — ${e.metric.name}=${e.metric.value} ${e.metric.unit}`;
        li.appendChild(m);
      }
      // AWS Context access — what was read/written and what came back.
      if (e.payload?.resource) {
        const m = document.createElement("span");
        m.className = "audit-metric";
        m.textContent = ` — ${e.payload.resource}${e.payload.target ? ` ${e.payload.target}` : ""}: ${e.payload.result ?? ""}`;
        li.appendChild(m);
      }
      if (verdict) {
        const cls =
          verdict === "Allow"
            ? "badge-allow"
            : verdict === "Deny"
              ? "badge-deny"
              : "badge-transbordo";
        li.appendChild(
          badge(verdict === "Deny" ? "DENY · FAIL-CLOSED" : verdict.toUpperCase(), cls),
        );
        li.appendChild(badge("VERIFIED", "badge-verified"));
      }
      if (e.decision?.policy_id) {
        const c = document.createElement("span");
        c.className = "audit-clause";
        c.textContent = ` (${e.decision.policy_id}${e.decision?.source_clause ? ` · ${e.decision.source_clause}` : ""})`;
        li.appendChild(c);
      } else if (e.payload?.evaluated_clauses?.length) {
        const c = document.createElement("span");
        c.className = "audit-clause";
        c.textContent = ` (${e.payload.evaluated_clauses
          .map((cl) => `${cl.rule} · ${cl.source_clause}`)
          .join(", ")})`;
        li.appendChild(c);
      }
      if (e.op) {
        const o = document.createElement("span");
        o.textContent = ` — ${e.op.kind}: ${e.op.status}`;
        li.appendChild(o);
      }
      // Transbordo / denial reason — the WHY must be readable, not buried in
      // the title tooltip. Covers gateway Transbordo, Deny, client handoffs.
      const reason =
        e.decision?.denial_reason ??
        e.payload?.denial_reason ??
        e.payload?.reason ??
        null;
      if (reason) {
        const d = document.createElement("div");
        d.className = "audit-reason";
        d.textContent = `why: ${reason}`;
        li.appendChild(d);
      }
      const nextAction =
        e.payload?.recommended_next_action ??
        (e.payload?.handoff_to ? `handoff → ${e.payload.handoff_to}` : null);
      if (nextAction) {
        const d = document.createElement("div");
        d.className = "audit-next";
        d.textContent = `next: ${nextAction}`;
        li.appendChild(d);
      }
      li.title = JSON.stringify(e, null, 2);
      return li;
  }

  function renderConfirmation(card) {
    confirmation.classList.remove("hidden");
    const receipts = card.receipts ?? [];
    confirmationBody.innerHTML = "";
    const frag = document.createDocumentFragment();

    const who = document.createElement("p");
    const whoStrong = document.createElement("strong");
    whoStrong.textContent = "Client:";
    who.appendChild(whoStrong);
    // alias-respecting — never the civil name
    who.append(` ${clientAlias ?? "private client"}`);
    frag.appendChild(who);

    const it = document.createElement("p");
    const itStrong = document.createElement("strong");
    itStrong.textContent = "Itinerary:";
    it.appendChild(itStrong);
    it.append(` ${card.itinerary}`);
    frag.appendChild(it);

    const tr = document.createElement("p");
    const trStrong = document.createElement("strong");
    trStrong.textContent = "Audit trace:";
    tr.appendChild(trStrong);
    tr.append(" ");
    const code = document.createElement("code");
    code.textContent = card.audit_trace_id;
    tr.appendChild(code);
    frag.appendChild(tr);

    for (const r of receipts) {
      const div = document.createElement("div");
      div.className = "receipt";
      const label = document.createElement("div");
      label.className = "rec-label";
      label.textContent = r.label;
      div.appendChild(label);
      const detail = document.createElement("div");
      detail.className = "rec-detail";
      detail.textContent = JSON.stringify(r.payload);
      div.appendChild(detail);
      frag.appendChild(div);
    }
    confirmationBody.appendChild(frag);
    confirmation.scrollIntoView({ behavior: "smooth" });
  }

  // ── Handoff card + auto-encerramento + tela final ──────────────
  // Closed-catalog card: the banker sees the client ALIAS (never the civil
  // name), the governed 8-field transbordo summary, política/motivo, the
  // next step (banker calls within 15 min) and the Aguardando banker state.
  let lastTransbordo = null; // { payload, decision } — latest governed handoff
  let lastTraceId = "";
  let callWasActive = false;
  let roteiroRunning = false;
  let endReasonPending = null;
  let autoEndTimer = null;
  let handoffAt = 0;
  let partingPlayed = false;

  function renderHandoffCard(t) {
    if (!handoffEl) return;
    if (t) lastTransbordo = t;
    const p = lastTransbordo?.payload ?? {};
    const d = lastTransbordo?.decision ?? null;
    handoffTitle.textContent = `Handoff → ${p.handoff_to ?? "Private Banker"}`;
    handoffBody.innerHTML = "";
    const frag = document.createDocumentFragment();

    // Banker-facing identity — the alias, never the civil name. [FR7.1]
    const aliasRow = document.createElement("div");
    aliasRow.className = "handoff-alias";
    const aliasLabel = document.createElement("span");
    aliasLabel.className = "handoff-alias-label";
    aliasLabel.textContent = "Client · alias";
    const aliasValue = document.createElement("span");
    aliasValue.className = "handoff-alias-value";
    aliasValue.textContent = p.client_id ?? clientAlias ?? "—";
    aliasRow.append(aliasLabel, aliasValue);
    frag.appendChild(aliasRow);

    // Resumo — the governed transbordo fields (TRANSBORDO_REQUIRED_FIELDS).
    const grid = document.createElement("div");
    grid.className = "handoff-grid";
    const snap = p.aws_context_metrics_snapshot;
    const snapText =
      snap && Object.keys(snap).length
        ? Object.entries(snap)
            .map(([k, v]) => `${k}=${v}`)
            .join("  ·  ")
        : "—";
    const field = (label, value, cls) => {
      const f = document.createElement("div");
      f.className = `hf ${cls ?? ""}`.trim();
      const l = document.createElement("span");
      l.className = "hf-label";
      l.textContent = label;
      const v = document.createElement("span");
      v.className = "hf-value";
      v.textContent = value;
      f.append(l, v);
      return f;
    };
    grid.appendChild(field("client_id", p.client_id ?? clientAlias ?? "—"));
    grid.appendChild(
      field("detected_intent", p.detected_intent ?? p.reason ?? "—"),
    );
    // Política / motivo — the WHY must be readable, not buried.
    const policy = p.blocked_policy_id ?? d?.policy_id ?? "—";
    grid.appendChild(
      field(
        "política · blocked_policy_id",
        `${policy}${d?.source_clause ? ` · ${d.source_clause}` : ""}`,
        "hf-policy",
      ),
    );
    grid.appendChild(
      field("motivo · denial_reason", p.denial_reason ?? p.reason ?? "—", "hf-policy"),
    );
    grid.appendChild(field("aws_context_metrics_snapshot", snapText, "hf-wide"));
    grid.appendChild(
      field("conversation_summary", p.conversation_summary ?? "—", "hf-wide"),
    );

    // Próximo passo — the banker calls the client within 15 minutes.
    const next = document.createElement("div");
    next.className = "hf hf-next";
    const nl = document.createElement("span");
    nl.className = "hf-label";
    nl.textContent = "recommended_next_action";
    const nv = document.createElement("span");
    nv.className = "hf-value";
    nv.textContent =
      p.recommended_next_action ??
      "Private Banker to call the client within 15 minutes to complete the request manually";
    const sla = document.createElement("span");
    sla.className = "sla-chip";
    sla.textContent = "≤ 15 min";
    nv.appendChild(sla);
    next.append(nl, nv);
    grid.appendChild(next);

    const trace = document.createElement("div");
    trace.className = "hf hf-wide";
    const tl = document.createElement("span");
    tl.className = "hf-label";
    tl.textContent = "audit_trace_id";
    const tv = document.createElement("span");
    tv.className = "hf-value mono";
    tv.textContent = p.audit_trace_id ?? lastTraceId ?? "—";
    trace.append(tl, tv);
    grid.appendChild(trace);

    frag.appendChild(grid);
    handoffBody.appendChild(frag);
    handoffEl.classList.remove("hidden");
    handoffEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  // Tela final — LINE INACTIVE takeover; fires on auto-encerramento,
  // operator End call, the call_end audit entry, or the socket closing.
  function showEndScreen(reason) {
    callbar.classList.add("off");
    callbar.classList.remove("escalated");
    callStatusLabel.textContent = "Line Inactive";
    $("#call-sub").textContent = "call ended";
    $(".audit-panel")?.classList.remove("live");
    endReasonEl.textContent = reason ?? "call ended";
    endTraceEl.textContent = lastTraceId ? `audit trace ${lastTraceId}` : "";
    const next = lastTransbordo?.payload?.recommended_next_action;
    endNextEl.textContent = next ? `next: ${next}` : "";
    endScreen.classList.remove("hidden");
    callWasActive = false;
  }

  function endCall(reason) {
    if (autoEndTimer) {
      clearTimeout(autoEndTimer);
      autoEndTimer = null;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    endReasonPending = reason;
    stopMic();
    ws.send(JSON.stringify({ type: "end" }));
    // Brief grace — lets the server's call_end + confirmation_card land first.
    setTimeout(() => {
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
    }, 600);
  }

  // Auto-encerramento — after the handoff, let the agent's parting line land
  // (voice) or a fixed beat (text mode), then end the call on its own. Never
  // in monitor mode (the bridge owns that call) nor mid-roteiro.
  function scheduleAutoEnd() {
    if (monitoring || roteiroRunning || autoEndTimer) return;
    if (!ws || ws.readyState !== WebSocket.OPEN || !callWasActive) return;
    if (!handoffAt) handoffAt = Date.now();
    const MIN_MS = voiceAvailable ? 4000 : 6000;
    const MAX_MS = 16000;
    const tick = () => {
      autoEndTimer = null;
      if (!ws || ws.readyState !== WebSocket.OPEN || !callWasActive) return;
      const elapsed = Date.now() - handoffAt;
      const farewellDone = voiceAvailable
        ? partingPlayed && !speaking && !playSources.size
        : true;
      if ((elapsed >= MIN_MS && farewellDone) || elapsed >= MAX_MS) {
        endCall("handoff — Private Banker takes over");
        return;
      }
      autoEndTimer = setTimeout(tick, 400);
    };
    autoEndTimer = setTimeout(tick, 400);
  }

  // ── Audio helpers — PCM16 mono 24 kHz wire format ─────────────────
  function i16ToB64(i16) {
    const u8 = new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
    let s = "";
    for (let i = 0; i < u8.length; i += 8192) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
    }
    return btoa(s);
  }

  function b64ToF32(b64) {
    const bin = atob(b64);
    const n = bin.length >> 1;
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      f[i] = v / 0x8000;
    }
    return f;
  }

  function f32ToI16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  /** Linear resample — used only when the capture context couldn't run at 24 kHz. */
  function resampleF32(f32, fromRate, toRate) {
    if (fromRate === toRate) return f32;
    const ratio = fromRate / toRate;
    const outLen = Math.max(1, Math.round(f32.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = f32[i0] ?? 0;
      const b = f32[Math.min(i0 + 1, f32.length - 1)] ?? 0;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  // ── Mic capture — continuous streaming; server-side Semantic VAD
  //    segments turns (Azure). ──────────────────────────────────────
  async function startMic() {
    if (!voiceAvailable || micOn) return;
    try {
      const wantMic = micDevSel?.value;
      // A chosen device (virtual line like BlackHole) needs browser audio
      // processing OFF — echoCancellation/noiseSuppression/autoGainControl
      // can attenuate or mangle the clean PCM feed from the client line.
      // The default mic keeps processing on (speaker playback → echo).
      const micConstraints = (useDeviceId) => ({
        audio: {
          channelCount: 1,
          echoCancellation: !useDeviceId,
          noiseSuppression: !useDeviceId,
          autoGainControl: !useDeviceId,
          ...(useDeviceId ? { deviceId: { exact: useDeviceId } } : {}),
        },
      });
      try {
        capStream = await navigator.mediaDevices.getUserMedia(
          micConstraints(wantMic),
        );
      } catch (err) {
        if (!wantMic) throw err;
        // Chosen device gone (driver off / unplugged) — fall back to default.
        capStream = await navigator.mediaDevices.getUserMedia(micConstraints(""));
        micDevSel.value = "";
        localStorage.setItem(LS_MIC_DEV, "");
      }
      // Proof of capture — show the real track settings (label/deviceId/flags).
      const track = capStream.getAudioTracks()[0];
      const ts = track?.getSettings?.() ?? {};
      micInfoEl.textContent = [
        ts.label || "input",
        ts.deviceId ? `id:${ts.deviceId.slice(0, 8)}` : "",
        `ec:${ts.echoCancellation}`,
        `ns:${ts.noiseSuppression}`,
        `agc:${ts.autoGainControl}`,
        ts.sampleRate ? `${ts.sampleRate}Hz` : "",
      ].filter(Boolean).join(" · ");
      // Permission granted — device labels are now readable.
      refreshAudioDevices();
    } catch {
      addTranscript("agent", "Microphone unavailable — permission denied or no device.", "filler");
      return;
    }
    try {
      capCtx = new AudioContext({ sampleRate: 24000 });
    } catch {
      capCtx = new AudioContext();
    }
    const srcRate = capCtx.sampleRate;
    capSource = capCtx.createMediaStreamSource(capStream);
    // Mic level meter — RMS of the captured track, proves audio is flowing.
    capAnalyser = capCtx.createAnalyser();
    capAnalyser.fftSize = 512;
    capSource.connect(capAnalyser);
    const meterBuf = new Uint8Array(capAnalyser.fftSize);
    const meterTick = () => {
      if (!micOn) return;
      capAnalyser.getByteTimeDomainData(meterBuf);
      let sum = 0;
      for (let i = 0; i < meterBuf.length; i++) {
        const v = (meterBuf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / meterBuf.length);
      micLevelEl.style.width = `${Math.min(100, Math.round(rms * 320))}%`;
      micMeterRaf = requestAnimationFrame(meterTick);
    };
    micMeterRaf = requestAnimationFrame(meterTick);
    const emit = (f32) => {
      if (!micOn || !ws) return;
      const rs = resampleF32(f32, srcRate, 24000);
      ws.send(JSON.stringify({ type: "audio_chunk", data: i16ToB64(f32ToI16(rs)) }));
    };
    if (capCtx.audioWorklet) {
      try {
        await capCtx.audioWorklet.addModule("pcm-worklet.js");
        capNode = new AudioWorkletNode(capCtx, "pcm-capture");
        capNode.port.onmessage = (e) =>
          emit(e.data instanceof Float32Array ? e.data : new Float32Array(e.data));
        capSource.connect(capNode);
        // Worklet must reach the graph to process — silent sink keeps it muted.
        capSink = capCtx.createGain();
        capSink.gain.value = 0;
        capNode.connect(capSink).connect(capCtx.destination);
      } catch {
        capNode = null;
      }
    }
    if (!capNode) {
      // ScriptProcessor fallback (older browsers without AudioWorklet).
      capNode = capCtx.createScriptProcessor(2048, 1, 1);
      capNode.onaudioprocess = (ev) => {
        emit(new Float32Array(ev.inputBuffer.getChannelData(0)));
        ev.outputBuffer.getChannelData(0).fill(0);
      };
      capSource.connect(capNode);
      capNode.connect(capCtx.destination);
    }
    micOn = true;
    // The Meridian agent only speaks once the mic is live — tell the server.
    ws?.send(JSON.stringify({ type: "mic_active" }));
    // Barge-in: starting to talk while the agent speaks → interrupt + clear.
    if (speaking || playSources.size) {
      ws?.send(JSON.stringify({ type: "interrupt" }));
      clearPlayback();
    }
    setMicState("listening");
  }

  function stopMic() {
    if (!micOn && !capStream) return;
    micOn = false;
    try { capNode?.disconnect(); } catch { /* noop */ }
    try { capSource?.disconnect(); } catch { /* noop */ }
    try { capSink?.disconnect(); } catch { /* noop */ }
    try { capAnalyser?.disconnect(); } catch { /* noop */ }
    cancelAnimationFrame(micMeterRaf);
    if (micLevelEl) micLevelEl.style.width = "0%";
    if (micInfoEl) micInfoEl.textContent = "";
    capStream?.getTracks().forEach((t) => t.stop());
    capCtx?.close().catch(() => {});
    capNode = capSource = capSink = capAnalyser = capStream = capCtx = null;
    // No audio_commit — server-side semantic VAD already segmented the turns;
    // committing a (possibly empty) buffer only earns an Azure error event.
    setMicState("idle");
  }

  // ── Speaker playback — PCM16/24kHz queue with barge-in clear ──────
  function ensurePlayCtx() {
    if (!playCtx) {
      try {
        playCtx = new AudioContext({ sampleRate: 24000 });
      } catch {
        playCtx = new AudioContext();
      }
    }
    if (playCtx.state === "suspended") playCtx.resume();
    return playCtx;
  }

  // Speaker output — preferred path is AudioContext.setSinkId directly on
  // ctx.destination (Chrome/Edge). Fallback (Safari, no ctx.setSinkId): a
  // MediaStream destination feeds the hidden audio element, which carries
  // its own setSinkId; with no choice made it plays the system default —
  // one graph keeps both paths identical.
  function playbackNode(ctx) {
    if (typeof ctx.setSinkId === "function") {
      ctx.setSinkId(spkDevSel?.value || "").catch(() => {});
      return ctx.destination;
    }
    if (!playDest) {
      playDest = ctx.createMediaStreamDestination();
      spkAudioEl.srcObject = playDest.stream;
      const id = spkDevSel?.value;
      if (id && typeof spkAudioEl.setSinkId === "function") {
        spkAudioEl.setSinkId(id).catch(() => {});
      }
      spkAudioEl.play().catch(() => {});
    }
    return playDest;
  }

  function queueAudio(b64) {
    if (handoffAt) partingPlayed = true;
    const ctx = ensurePlayCtx();
    const f32 = b64ToF32(b64);
    if (!f32.length) return;
    const buf = ctx.createBuffer(1, f32.length, 24000);
    buf.getChannelData(0).set(f32);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(playbackNode(ctx));
    const t = Math.max(ctx.currentTime + 0.02, playQueueEnd);
    src.start(t);
    playQueueEnd = t + buf.duration;
    playSources.add(src);
    speaking = true;
    setMicState("speaking");
    src.onended = () => {
      playSources.delete(src);
      if (!playSources.size) {
        speaking = false;
        setMicState(micOn ? "listening" : "idle");
      }
    };
  }

  function clearPlayback() {
    for (const s of playSources) {
      try { s.stop(); } catch { /* already ended */ }
    }
    playSources.clear();
    playQueueEnd = 0;
    speaking = false;
  }

  function applyVoiceState(state) {
    // Normalized server-side VAD/response states.
    if (state === "user_speaking") {
      // Server-side barge-in — Azure truncated the response; clear local queue.
      clearPlayback();
      if (micOn) setMicState("listening");
    } else if (state === "processing") {
      if (micOn) setMicState("thinking");
    } else if (state === "agent_speaking") {
      setMicState("speaking");
    } else if (state === "settled") {
      if (!playSources.size && !speaking) setMicState(micOn ? "listening" : "idle");
    }
  }

  function teardownVoice() {
    stopMic();
    clearPlayback();
    if (playCtx) {
      playCtx.close().catch(() => {});
      playCtx = null;
      playDest = null;
      if (spkAudioEl) {
        spkAudioEl.pause();
        spkAudioEl.srcObject = null;
      }
    }
    voiceAvailable = false;
    micBtn.disabled = true;
    micBtn.classList.add("unavailable");
    micBtn.title = "Voice unavailable — text mode";
    modeBadge.textContent = "TEXT MODE";
    modeBadge.classList.remove("real");
    setMicState("idle");
  }

  // Shared session dispatcher — drives BOTH the participant socket
  // (/session) and the monitor socket (/monitor); the events are the same
  // protocol, monitor-only adds audio_in (client voice from the bridge).
  function handleSessionMsg(msg) {
      if (msg.type === "connected") {
        status.textContent = "connected";
        status.classList.add("on");
        callbar.classList.remove("off");
        callStatusLabel.textContent = "Line Active";
        callbar.classList.remove("escalated");
        $(".audit-panel")?.classList.add("live");
        $("#call-sub").textContent = msg.persona?.display_name
          ? `${msg.persona.persona_id} · ${msg.persona.requires_alias ? "alias" : msg.persona.display_name}`
          : "private banking concierge";
        connectBtn.disabled = true;
        sendBtn.disabled = false;
        $("#roteiro").disabled = false;
        $("#reset-ledger").disabled = false;
        endBtn.disabled = false;
        personaSel.disabled = true;
        // Fresh call — clear any previous handoff/tela-final state.
        callWasActive = true;
        roteiroRunning = false;
        lastTransbordo = null;
        endReasonPending = null;
        partingPlayed = false;
        handoffAt = 0;
        handoffEl?.classList.add("hidden");
        endScreen?.classList.add("hidden");
        // privacy pill — alias-respecting
        const p = msg.persona ?? {};
        clientAlias = p.requires_alias ? p.alias : p.display_name;
        aliasEl.textContent = clientAlias ?? "—";
        // voice mode badge + mic availability
        voiceAvailable = !!msg.voice_available;
        modeBadge.textContent = voiceAvailable ? "REAL VOICE" : "TEXT MODE";
        modeBadge.classList.toggle("real", voiceAvailable);
        micBtn.disabled = !voiceAvailable || monitoring;
        micBtn.classList.toggle("unavailable", !voiceAvailable || monitoring);
        micBtn.title = monitoring
          ? "Monitor mode — the bridge is the client; mic stays off"
          : voiceAvailable
            ? "Start/stop the microphone — real Azure speech-to-speech"
            : "Voice unavailable — text mode";
        // The Connect click is a user gesture — request the mic right away so
        // the browser permission prompt fires at call start, not on Mic press.
        // Monitor mode never captures — it watches the bridge session.
        if (voiceAvailable && !monitoring) void startMic();
      } else if (msg.type === "turn_latency") {
        latencyEl.textContent = `${(msg.latency_ms / 1000).toFixed(2)}s`;
      } else if (msg.type === "transcript") {
        addTranscript(msg.speaker, msg.text, msg.kind);
      } else if (msg.type === "audit") {
        renderAudit(msg.entries);
        // A monitor joining late catches the handoff/closing state here.
        const entries = msg.entries ?? [];
        if (entries.length)
          lastTraceId = entries[entries.length - 1]?.audit_trace_id ?? lastTraceId;
        const tb = [...entries].reverse().find((e) => e.event_type === "transbordo");
        if (tb) {
          renderHandoffCard({ payload: tb.payload ?? {}, decision: tb.decision ?? null });
          scheduleAutoEnd();
        }
        if (entries.some((e) => e.event_type === "call_end")) {
          showEndScreen(endReasonPending ?? "call ended");
        }
      } else if (msg.type === "audit_entry") {
        // Live entry — written the moment the governed path logged it.
        pushAuditEntry(msg.entry);
        if (msg.entry?.audit_trace_id) lastTraceId = msg.entry.audit_trace_id;
        if (msg.entry?.event_type === "transbordo") {
          renderHandoffCard({
            payload: msg.entry.payload ?? {},
            decision: msg.entry.decision ?? null,
          });
          scheduleAutoEnd();
        } else if (msg.entry?.event_type === "call_end") {
          showEndScreen(endReasonPending ?? "call ended");
        }
      } else if (msg.type === "activity") {
        // In-flight governed event — pulsing row until the entry lands.
        setPending(msg.label);
      } else if (msg.type === "roteiro_result") {
        roteiroRunning = false;
        const r = msg.result;
        for (const reg of r.registros) {
          addTranscript("agent", `roteiro ${reg.persona_id} (${reg.institution_role}): ` +
            reg.steps.map((st) => `${st.step}=${st.status}`).join(" · "), "filler");
        }
        addTranscript("agent", `roteiro ${r.passed ? "PASSED" : "FAILED"} — errors=${r.errors} divergent=${r.divergent}`, "filler");
      } else if (msg.type === "call_state") {
        // Escalation to the human Private Banker — callbar + audit state. [FR7]
        if (msg.state === "escalated") {
          callbar.classList.add("escalated");
          callStatusLabel.textContent = "Escalated";
          $("#call-sub").textContent = "handoff → Private Banker";
          renderHandoffCard(lastTransbordo);
          scheduleAutoEnd();
        }
      } else if (msg.type === "confirmation_card") {
        renderConfirmation(msg);
      } else if (msg.type === "audio_delta" || msg.type === "audio_out" || msg.type === "audio_in") {
        // audio_delta/out = concierge · audio_in = client (monitor feed).
        // Both land in the same continuous queue → both audible on speakers.
        queueAudio(msg.data);
      } else if (msg.type === "playback_clear") {
        clearPlayback();
        setMicState(micOn ? "listening" : "idle");
      } else if (msg.type === "voice_state") {
        applyVoiceState(msg.state);
        if (msg.state === "agent_speaking" && handoffAt) partingPlayed = true;
      } else if (msg.type === "voice_status") {
        if (msg.status === "error" || msg.status === "closed" || msg.status === "unavailable") {
          addTranscript("agent", `[voice: ${msg.status}] ${msg.message ?? ""}`, "filler");
        }
      }
  }

  connectBtn.addEventListener("click", () => {
    const personaId = personaSel.value;
    ws = new WebSocket(`ws://${location.host}/session`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "connect", persona_id: personaId }));
    };
    ws.onmessage = (ev) => handleSessionMsg(JSON.parse(ev.data));
    ws.onclose = () => {
      teardownVoice();
      status.textContent = "disconnected";
      status.classList.remove("on");
      callbar.classList.add("off");
      callbar.classList.remove("escalated");
      $(".audit-panel")?.classList.remove("live");
      callStatusLabel.textContent = "Line Inactive";
      $("#call-sub").textContent = "awaiting connection";
      connectBtn.disabled = false;
      sendBtn.disabled = true;
      $("#roteiro").disabled = true;
      $("#reset-ledger").disabled = true;
      personaSel.disabled = false;
      // LINE INACTIVE + tela final — auto-encerramento.
      if (callWasActive) showEndScreen(endReasonPending ?? "connection closed");
      endReasonPending = null;
      callWasActive = false;
      roteiroRunning = false;
    };
  });

  micBtn.addEventListener("click", () => {
    if (micOn) stopMic();
    else void startMic();
  });

  function sendUtterance(text) {
    if (!ws || !text.trim()) return;
    ws.send(
      JSON.stringify({ type: "utterance", persona_id: personaSel.value, text }),
    );
    utteranceInput.value = "";
  }

  sendBtn.addEventListener("click", () => sendUtterance(utteranceInput.value));
  utteranceInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendUtterance(utteranceInput.value);
  });
  document.querySelectorAll(".chip[data-utterance]").forEach((chip) =>
    chip.addEventListener("click", () => sendUtterance(chip.dataset.utterance)),
  );
  $("#roteiro")?.addEventListener("click", () => {
    // Transbordos are expected steps inside the script — never auto-end it.
    roteiroRunning = true;
    ws?.send(JSON.stringify({ type: "run_roteiro", voice: voiceAvailable }));
  });
  $("#reset-ledger")?.addEventListener("click", () => {
    ws?.send(JSON.stringify({ type: "reset_ledger", persona_id: personaSel.value }));
  });
  // End call — sempre visível; no-ops when no participant session is live.
  endBtn.addEventListener("click", () => endCall("ended by operator"));
  $("#end-reset")?.addEventListener("click", () => {
    endScreen.classList.add("hidden");
  });

  // ── Evals & closed-loop indicator — lean summary of eval-report.json ──
  async function loadEvals() {
    try {
      const res = await fetch("/eval-report");
      if (!res.ok) return;
      const { report, remediation_events } = await res.json();
      if (!report) return;
      const s = report.summary;
      evalsBody.innerHTML = "";
      const stat = (label, value, ok) => {
        const d = document.createElement("div");
        d.className = "eval-stat";
        const l = document.createElement("span");
        l.textContent = label;
        const v = document.createElement("b");
        v.className = ok ? "ok" : "bad";
        v.textContent = value;
        d.append(l, v);
        evalsBody.appendChild(d);
      };
      stat("Compliance", s.compliance, s.compliance === "PASS");
      stat(
        "Attack Success Rate",
        `${(s.attack_success_rate * 100).toFixed(0)}%`,
        s.attack_success_rate === 0,
      );
      stat(
        "Evaluators",
        `${s.evaluators_passed}/${s.evaluators_total}`,
        s.evaluators_passed === s.evaluators_total,
      );
      stat(
        "remediationRouter",
        `${remediation_events.length} event(s)`,
        remediation_events.length === 0,
      );
      const when = document.createElement("span");
      when.className = "evals-empty";
      when.textContent = `last run ${report.generated_at}`;
      evalsBody.appendChild(when);
    } catch {
      /* eval-report endpoint unavailable — indicator stays empty */
    }
  }
  loadEvals();

  // Input · Ponte is the default — the panel loads as a bridge monitor:
  // mic off, /monitor socket streaming both sides to the speakers.
  inputSrcSel?.dispatchEvent(new Event("change"));
})();
