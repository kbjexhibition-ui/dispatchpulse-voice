/**
 * DispatchPulse Voice — Live 16:9 Ops Console + Twilio ConversationRelay Simulator
 */

const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
const dashWs = new WebSocket(`${wsProto}://${location.host}/ws/dashboard`);
let simRelayWs = null;
let currentCallSid = null;
let currentAgentState = 'LISTENING';
let speakingUtterance = '';
let recognition = null;
let micActive = false;

const el = {
  wsBadge: document.getElementById('wsBadge'),
  phoneBadge: document.getElementById('phoneBadge'),
  agentStateVal: document.getElementById('agentStateVal'),
  latencyVal: document.getElementById('latencyVal'),
  bargeInVal: document.getElementById('bargeInVal'),
  ticketCountVal: document.getElementById('ticketCountVal'),
  callSidTag: document.getElementById('callSidTag'),
  stageStatus: document.getElementById('stageStatus'),
  stageCaption: document.getElementById('stageCaption'),
  startCallBtn: document.getElementById('startCallBtn'),
  micBtn: document.getElementById('micBtn'),
  bargeInBtn: document.getElementById('bargeInBtn'),
  endCallBtn: document.getElementById('endCallBtn'),
  promptForm: document.getElementById('promptForm'),
  promptInput: document.getElementById('promptInput'),
  streamFeed: document.getElementById('streamFeed'),
  ticketList: document.getElementById('ticketList'),
  crewGrid: document.getElementById('crewGrid'),
  smsList: document.getElementById('smsList'),
  smsCountTag: document.getElementById('smsCountTag'),
  themeToggle: document.getElementById('themeToggle'),
  outboundInput: document.getElementById('outboundInput'),
  outboundBtn: document.getElementById('outboundBtn'),
  waveCanvas: document.getElementById('waveCanvas')
};

// 테마 전환 (Dark Obsidian <-> Soft Ceramic Light)
el.themeToggle.addEventListener('click', () => {
  const html = document.documentElement;
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  el.themeToggle.textContent = next === 'dark' ? 'Light Mode' : 'Dark Mode';
});

function appendStream(kind, title, body, rightMeta = '') {
  const div = document.createElement('div');
  div.className = `stream-item ${kind}`;
  div.innerHTML = `<div class="meta"><span>${title}</span><span>${rightMeta}</span></div><div>${body}</div>`;
  el.streamFeed.appendChild(div);
  el.streamFeed.scrollTop = el.streamFeed.scrollHeight;
}

function renderSnapshot(snap) {
  if (snap.config?.phoneNumber) el.phoneBadge.textContent = snap.config.phoneNumber;
  el.ticketCountVal.textContent = String(snap.tickets?.length || 0);

  // 티켓 목록
  el.ticketList.innerHTML = (snap.tickets || [])
    .map((t) => {
      const badgeClass = t.severity === 'P0' ? 'badge-p0' : 'badge-p1';
      return `<div class="ticket-item">
        <div class="ticket-top">
          <span class="ticket-id">${t.ticketId} · ${t.location}</span>
          <span class="${badgeClass}">${t.severity}</span>
        </div>
        <div class="ticket-meta">
          <span>Tech: ${t.technicianName} (${t.etaMinutes}m ETA)</span>
          <span>${t.smsSent ? 'SMS SENT' : t.status}</span>
        </div>
      </div>`;
    })
    .join('');

  // 현장 기사 목록
  el.crewGrid.innerHTML = (snap.technicians || [])
    .map((c) => `<div class="crew-card">
      <div class="crew-name">${c.name}</div>
      <div class="crew-zone">${c.zone}</div>
      <div class="crew-status ${c.status}">${c.status.toUpperCase()} · ${c.etaMinutes}m</div>
    </div>`)
    .join('');

  // SMS 발송 로그
  const sms = snap.smsLog || [];
  el.smsCountTag.textContent = `${sms.length} SENT`;
  if (sms.length === 0) {
    el.smsList.innerHTML = '<div class="empty-note">SMS dispatch confirmations will stream here in real time.</div>';
  } else {
    el.smsList.innerHTML = sms
      .map((m) => `<div class="sms-item">
        <div class="sms-head">${m.ticketId} · ${m.to} · ${m.deliveryMode}</div>
        <div>${m.body}</div>
      </div>`)
      .join('');
  }
}

dashWs.addEventListener('open', () => {
  el.wsBadge.textContent = 'LIVE WS CONNECTED';
});

dashWs.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === 'snapshot') {
    renderSnapshot(msg);
  } else if (msg.type === 'agent_state') {
    currentAgentState = msg.state;
    el.agentStateVal.textContent = msg.state;
    if (msg.latencyMs) el.latencyVal.textContent = `${msg.latencyMs} ms`;
    el.stageStatus.textContent = msg.state === 'SPEAKING' ? 'AI Agent Speaking (Interruptible)' : msg.state;
  } else if (msg.type === 'transcript') {
    const label = msg.role === 'caller' ? 'CALLER (STT)' : 'DISPATCHPULSE AI (TTS)';
    const right = msg.latencyMs ? `${msg.latencyMs} ms` : '';
    appendStream(msg.role, label, msg.text, right);
    if (msg.role === 'assistant' && 'speechSynthesis' in window) {
      speakingUtterance = msg.text;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(msg.text);
      u.rate = 1.06;
      window.speechSynthesis.speak(u);
    }
  } else if (msg.type === 'tool_start') {
    appendStream('tool', `TOOL CALL → ${msg.toolName}`, `<code>${JSON.stringify(msg.args)}</code>`, 'EXECUTING');
  } else if (msg.type === 'tool_result') {
    appendStream('tool', `TOOL RESULT ← ${msg.toolName}`, `<code>${JSON.stringify(msg.result)}</code>`, 'OK');
  } else if (msg.type === 'barge_in') {
    el.bargeInVal.textContent = String(msg.bargeInCount || 1);
    currentAgentState = 'INTERRUPTED';
    el.agentStateVal.textContent = 'INTERRUPTED';
    el.stageStatus.textContent = 'Barge-In Detected — Stream Aborted';
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    appendStream('barge', 'NATIVE BARGE-IN INTERRUPT', `Caller interrupted AI mid-sentence. Truncated history cleanly at: "${msg.utteranceUntilInterrupt || 'mid-stream'}"`, `COUNT #${msg.bargeInCount}`);
  } else if (msg.type === 'dtmf') {
    appendStream('barge', `DTMF KEYPAD DIGIT [${msg.digit}]`, `Caller pressed phone key ${msg.digit}`, 'HYBRID INPUT');
  }
});

// 라이브 ConversationRelay 시뮬레이터 연결
function startSimulatedCall() {
  if (simRelayWs && simRelayWs.readyState === 1) return;
  currentCallSid = `CA_LIVE_${Date.now().toString(36).toUpperCase()}`;
  simRelayWs = new WebSocket(`${wsProto}://${location.host}/ws/conversation-relay`);
  simRelayWs.addEventListener('open', () => {
    simRelayWs.send(JSON.stringify({
      type: 'setup',
      callSid: currentCallSid,
      from: '+1-415-555-0199',
      customParameters: { callerName: 'Jordan Lee (Facility Ops)' }
    }));
    el.callSidTag.textContent = currentCallSid;
    el.stageStatus.textContent = 'Call Active · Listening';
    el.stageCaption.textContent = 'Twilio ConversationRelay WebSocket session open';
    el.startCallBtn.disabled = true;
    el.micBtn.disabled = false;
    el.bargeInBtn.disabled = false;
    el.endCallBtn.disabled = false;
    appendStream('assistant', 'WELCOME GREETING', 'DispatchPulse Emergency Operations. Tell me your location and what happened, and I will dispatch a technician immediately.', '0 ms');
  });
  simRelayWs.addEventListener('close', () => {
    el.startCallBtn.disabled = false;
    el.micBtn.disabled = true;
    el.bargeInBtn.disabled = true;
    el.endCallBtn.disabled = true;
    el.callSidTag.textContent = 'CALL ENDED';
    el.stageStatus.textContent = 'Ready for Live Call';
    currentAgentState = 'LISTENING';
  });
}

function ensureCallAndSend(fn) {
  if (!simRelayWs || simRelayWs.readyState !== 1) {
    startSimulatedCall();
    setTimeout(fn, 260);
  } else {
    fn();
  }
}

el.startCallBtn.addEventListener('click', startSimulatedCall);

el.endCallBtn.addEventListener('click', () => {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  if (simRelayWs) simRelayWs.close();
});

el.bargeInBtn.addEventListener('click', () => {
  if (!simRelayWs || simRelayWs.readyState !== 1) return;
  simRelayWs.send(JSON.stringify({
    type: 'interrupt',
    utteranceUntilInterrupt: speakingUtterance.slice(0, 48) || 'I logged your ticket and dispatched'
  }));
});

el.promptForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.promptInput.value.trim();
  if (!text) return;
  el.promptInput.value = '';
  ensureCallAndSend(() => {
    simRelayWs.send(JSON.stringify({ type: 'prompt', voicePrompt: text }));
  });
});

// DTMF 버튼
document.querySelectorAll('.dtmf-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const digit = btn.getAttribute('data-digit');
    ensureCallAndSend(() => {
      simRelayWs.send(JSON.stringify({ type: 'dtmf', digit }));
    });
  });
});

// 원클릭 스트레스 시나리오
document.querySelectorAll('.preset-card').forEach((card) => {
  card.addEventListener('click', () => {
    const sc = card.getAttribute('data-scenario');
    if (sc === 'p0') {
      ensureCallAndSend(() => {
        simRelayWs.send(JSON.stringify({
          type: 'prompt',
          voicePrompt: 'Emergency! A main water pipe just burst in Tower B Basement 2 and water is hitting the electrical panel with sparks!'
        }));
      });
    } else if (sc === 'p1') {
      ensureCallAndSend(() => {
        simRelayWs.send(JSON.stringify({
          type: 'prompt',
          voicePrompt: 'Our primary chiller is down in Data Hall C Floor 3 and rack temperatures are spiking. Send an HVAC tech fast.'
        }));
        setTimeout(() => {
          if (simRelayWs && simRelayWs.readyState === 1) {
            simRelayWs.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Yes, please send the SMS confirmation right away.' }));
          }
        }, 2100);
      });
    } else if (sc === 'barge') {
      ensureCallAndSend(() => {
        simRelayWs.send(JSON.stringify({
          type: 'prompt',
          voicePrompt: 'We have a heavy water leak in Building A Floor 4 near the server closet.'
        }));
        setTimeout(() => {
          if (simRelayWs && simRelayWs.readyState === 1) {
            simRelayWs.send(JSON.stringify({
              type: 'interrupt',
              utteranceUntilInterrupt: 'I logged P0 ticket and dispatched Elena Rostova to Building A Floor 4'
            }));
          }
        }, 900);
        setTimeout(() => {
          if (simRelayWs && simRelayWs.readyState === 1) {
            simRelayWs.send(JSON.stringify({
              type: 'prompt',
              voicePrompt: 'Wait stop, actually it is Floor 7 Bay 2, not Floor 4! Update the technician and text me.'
            }));
          }
        }, 1450);
      });
    }
  });
});

// 브라우저 마이크 (Web Speech API)
el.micBtn.addEventListener('click', () => {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    appendStream('system', 'MIC INFO', 'Browser Web Speech API unavailable here; use text input or scenario buttons.');
    return;
  }
  if (micActive && recognition) {
    recognition.stop();
    micActive = false;
    el.micBtn.textContent = 'Hold / Toggle Mic';
    return;
  }
  recognition = new SpeechRec();
  recognition.lang = 'en-US';
  recognition.continuous = false;
  recognition.onresult = (ev) => {
    const transcript = ev.results[0][0].transcript;
    ensureCallAndSend(() => {
      simRelayWs.send(JSON.stringify({ type: 'prompt', voicePrompt: transcript }));
    });
  };
  recognition.onend = () => {
    micActive = false;
    el.micBtn.textContent = 'Hold / Toggle Mic';
  };
  recognition.start();
  micActive = true;
  el.micBtn.textContent = 'Listening...';
});

// Outbound Call 트리거
el.outboundBtn.addEventListener('click', async () => {
  const to = el.outboundInput.value.trim() || '+14155550199';
  const resp = await fetch('/api/outbound-call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to })
  });
  const data = await resp.json();
  appendStream('system', 'OUTBOUND CALL TRIGGER', data.message || `Call ${data.callSid} (${data.status})`, data.mode || 'INFO');
});

// 실시간 오디오 파형 애니메이션 (60fps Canvas)
const ctx = el.waveCanvas.getContext('2d');
let phase = 0;
function drawWave() {
  const w = el.waveCanvas.width;
  const h = el.waveCanvas.height;
  ctx.clearRect(0, 0, w, h);

  const colorMap = {
    LISTENING: '#38bdf8',
    THINKING: '#a78bfa',
    SPEAKING: '#10b981',
    INTERRUPTED: '#f59e0b'
  };
  const stroke = colorMap[currentAgentState] || '#38bdf8';
  const amp = currentAgentState === 'SPEAKING' ? 38 : currentAgentState === 'INTERRUPTED' ? 46 : currentAgentState === 'THINKING' ? 22 : 12;

  for (let layer = 0; layer < 3; layer += 1) {
    ctx.beginPath();
    ctx.strokeStyle = stroke;
    ctx.globalAlpha = 0.85 - layer * 0.25;
    ctx.lineWidth = 2.4 - layer * 0.5;
    for (let x = 0; x <= w; x += 4) {
      const env = Math.sin((x / w) * Math.PI);
      const y = h / 2 + Math.sin(x * 0.028 + phase * (1 + layer * 0.35)) * amp * env * (1 - layer * 0.2);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  phase += currentAgentState === 'SPEAKING' ? 0.14 : 0.06;
  requestAnimationFrame(drawWave);
}
drawWave();
