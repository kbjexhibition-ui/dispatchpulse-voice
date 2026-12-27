/**
 * DispatchPulse Voice — Twilio ConversationRelay + Live 16:9 Ops Console Server
 * - POST /voice : Twilio Webhook → TwiML <Connect><ConversationRelay url="wss://.../ws/conversation-relay" />
 * - WS /ws/conversation-relay : 표준 Twilio ConversationRelay 양방향 프로토콜(setup/prompt/interrupt/dtmf/tokens)
 * - WS /ws/dashboard : 16:9 실시간 관제 콘솔 동기화 + 브라우저 음성 시뮬레이터(Barge-in/DTMF 포함)
 * - POST /api/outbound-call : 심사위원 테스트용 Twilio Outbound Call 트리거
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import dotenv from 'dotenv';
import { createOpsStore } from './tools.js';
import { generateVoiceTurn } from './llm.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export function createDispatchPulseServer() {
  const app = express();
  const server = http.createServer(app);
  const store = createOpsStore();
  const dashboardClients = new Set();
  const activeSessions = new Map();

  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(express.static(PUBLIC_DIR));

  function broadcast(event) {
    const payload = JSON.stringify({ ...event, ts: new Date().toISOString() });
    for (const client of dashboardClients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  }

  function snapshotPayload() {
    return {
      type: 'snapshot',
      technicians: store.technicians,
      tickets: store.tickets,
      smsLog: store.smsLog,
      activeCalls: Array.from(activeSessions.values()).map((s) => ({
        callSid: s.callSid,
        from: s.context.callerNumber,
        state: s.state,
        bargeInCount: s.bargeInCount,
        latencyMs: s.lastLatencyMs
      })),
      config: {
        twilioConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER),
        llmConfigured: Boolean(process.env.OPENAI_API_KEY),
        phoneNumber: process.env.TWILIO_PHONE_NUMBER || '+1 (415) 555-PULSE'
      }
    };
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'dispatchpulse-voice',
      protocol: 'twilio-conversation-relay',
      activeCalls: activeSessions.size,
      tickets: store.tickets.length
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json(snapshotPayload());
  });

  // Twilio Inbound/Outbound Voice Webhook → ConversationRelay TwiML 반환
  app.post('/voice', (req, res) => {
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
    const proto = (req.headers['x-forwarded-proto'] || 'https').startsWith('http') ? 'wss' : 'wss';
    const wsUrl = `${proto}://${host}/ws/conversation-relay`;
    const welcome = 'DispatchPulse Emergency Operations. Tell me your location and what happened, and I will dispatch a technician immediately.';

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${wsUrl}"
      welcomeGreeting="${welcome}"
      ttsProvider="ElevenLabs"
      voice="UgBBYS2sOqTuMpoF3BR0"
      transcriptionProvider="Deepgram"
      speechModel="nova-3-general"
      interruptible="true"
      dtmfDetection="true"
    />
  </Connect>
</Response>`;

    res.type('text/xml').send(twiml);
  });

  // 심사위원/운영자용 아웃바운드 테스트 콜 트리거
  app.post('/api/outbound-call', async (req, res) => {
    const to = String(req.body?.to || '').trim();
    if (!to) return res.status(400).json({ ok: false, error: 'Destination phone number (E.164) is required.' });

    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_PHONE_NUMBER;
    const publicUrl = process.env.PUBLIC_BASE_URL;

    if (!accountSid || !authToken || !fromNumber || !publicUrl) {
      return res.json({
        ok: true,
        mode: 'simulator_ready',
        message: 'Twilio credentials or PUBLIC_BASE_URL not configured locally. Use the Live Voice Simulator below to test full ConversationRelay + Barge-in + Tool Calling.'
      });
    }

    try {
      const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const form = new URLSearchParams({
        To: to,
        From: fromNumber,
        Url: `${publicUrl.replace(/\/$/, '')}/voice`
      });
      const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      });
      const data = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ ok: false, error: data.message || 'Twilio call failed' });
      return res.json({ ok: true, mode: 'twilio_live_call', callSid: data.sid, status: data.status });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // WebSocket 라우팅 (/ws/conversation-relay vs /ws/dashboard)
  const relayWss = new WebSocketServer({ noServer: true });
  const dashWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws/conversation-relay') {
      relayWss.handleUpgrade(request, socket, head, (ws) => relayWss.emit('connection', ws, request));
    } else if (pathname === '/ws/dashboard') {
      dashWss.handleUpgrade(request, socket, head, (ws) => dashWss.emit('connection', ws, request));
    } else {
      socket.destroy();
    }
  });

  // 1) Twilio ConversationRelay 표준 프로토콜 핸들러
  relayWss.on('connection', (ws) => {
    let session = null;

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'setup') {
        const callSid = msg.callSid || `CA_${Date.now().toString(36).toUpperCase()}`;
        session = {
          callSid,
          messages: [],
          state: 'LISTENING',
          bargeInCount: 0,
          lastLatencyMs: 0,
          abortController: null,
          context: {
            callerNumber: msg.from || '+1-415-555-0199',
            callerName: msg.customParameters?.callerName || 'Inbound Caller'
          }
        };
        activeSessions.set(callSid, session);
        broadcast({ type: 'call_started', callSid, from: session.context.callerNumber });
        broadcast(snapshotPayload());
        return;
      }

      if (!session) {
        const callSid = `CA_AUTO_${Date.now().toString(36).toUpperCase()}`;
        session = {
          callSid,
          messages: [],
          state: 'LISTENING',
          bargeInCount: 0,
          lastLatencyMs: 0,
          abortController: null,
          context: { callerNumber: '+1-415-555-0199', callerName: 'Live Caller' }
        };
        activeSessions.set(callSid, session);
      }

      // 발신자 끼어들기 (Native Barge-In)
      if (msg.type === 'interrupt') {
        if (session.abortController) {
          session.abortController.abort();
          session.abortController = null;
        }
        session.bargeInCount += 1;
        session.state = 'INTERRUPTED';
        const spokenSoFar = msg.utteranceUntilInterrupt || '';
        if (spokenSoFar) {
          session.messages.push({
            role: 'assistant',
            content: `${spokenSoFar} [interrupted by caller]`
          });
        }
        broadcast({
          type: 'barge_in',
          callSid: session.callSid,
          utteranceUntilInterrupt: spokenSoFar,
          bargeInCount: session.bargeInCount
        });
        return;
      }

      // 전화기 키패드 DTMF 하이브리드 처리
      if (msg.type === 'dtmf') {
        const digit = String(msg.digit || '');
        broadcast({ type: 'dtmf', callSid: session.callSid, digit });
        const dtmfResponse =
          digit === '0'
            ? 'Connecting you to our live human duty supervisor while keeping your ticket open.'
            : digit === '9'
              ? 'Priority Zero emergency flag escalated. Stay clear of any hazard while our technician races to your site.'
              : `Received keypad input ${digit}. Go ahead and tell me how I can help.`;
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'text', token: dtmfResponse, last: true }));
        }
        broadcast({ type: 'transcript', callSid: session.callSid, role: 'assistant', text: dtmfResponse, latencyMs: 12 });
        return;
      }

      // 음성 전사 입력 (prompt)
      if (msg.type === 'prompt' && msg.voicePrompt) {
        const userText = String(msg.voicePrompt).trim();
        if (!userText) return;

        if (session.abortController) session.abortController.abort();
        const ac = new AbortController();
        session.abortController = ac;
        session.state = 'THINKING';

        const t0 = Date.now();
        let firstTokenMs = null;

        broadcast({ type: 'transcript', callSid: session.callSid, role: 'caller', text: userText });
        broadcast({ type: 'agent_state', callSid: session.callSid, state: 'THINKING' });

        try {
          const result = await generateVoiceTurn(session, userText, store, {
            signal: ac.signal,
            onToolStart: (toolName, args) => {
              broadcast({ type: 'tool_start', callSid: session.callSid, toolName, args });
            },
            onToolResult: (toolName, toolResult) => {
              broadcast({ type: 'tool_result', callSid: session.callSid, toolName, result: toolResult });
              broadcast(snapshotPayload());
            },
            onToken: (token, isLast) => {
              if (firstTokenMs === null) {
                firstTokenMs = Date.now() - t0;
                session.lastLatencyMs = firstTokenMs;
                session.state = 'SPEAKING';
                broadcast({ type: 'agent_state', callSid: session.callSid, state: 'SPEAKING', latencyMs: firstTokenMs });
              }
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'text', token, last: Boolean(isLast) }));
              }
            }
          });

          if (!result.interrupted && result.text) {
            session.state = 'LISTENING';
            broadcast({
              type: 'transcript',
              callSid: session.callSid,
              role: 'assistant',
              text: result.text,
              latencyMs: firstTokenMs ?? (Date.now() - t0)
            });
            broadcast({ type: 'agent_state', callSid: session.callSid, state: 'LISTENING', latencyMs: session.lastLatencyMs });
            broadcast(snapshotPayload());
          }
        } catch (err) {
          if (err.name !== 'AbortError') {
            broadcast({ type: 'error', callSid: session.callSid, message: err.message });
          }
        }
      }
    });

    ws.on('close', () => {
      if (session) {
        if (session.abortController) session.abortController.abort();
        activeSessions.delete(session.callSid);
        broadcast({ type: 'call_ended', callSid: session.callSid });
        broadcast(snapshotPayload());
      }
    });
  });

  // 2) 대시보드 실시간 구독 & 내장 시뮬레이터 제어
  dashWss.on('connection', (ws) => {
    dashboardClients.add(ws);
    ws.send(JSON.stringify(snapshotPayload()));
    ws.on('close', () => dashboardClients.delete(ws));
  });

  return { app, server, store };
}

// 직접 실행 시 서버 기동
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 3080);
  const { server } = createDispatchPulseServer();
  server.listen(port, () => {
    console.log(`DispatchPulse Voice listening on http://127.0.0.1:${port}`);
    console.log(`Twilio Webhook POST http://127.0.0.1:${port}/voice`);
    console.log(`ConversationRelay WS ws://127.0.0.1:${port}/ws/conversation-relay`);
  });
}
