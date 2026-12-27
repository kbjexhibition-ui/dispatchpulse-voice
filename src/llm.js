/**
 * Twilio ConversationRelay용 저지연 스트리밍 LLM + Barge-in(AbortController) 오케스트레이터
 * - OpenAI 호환 API (OPENAI_API_KEY) 지원
 * - API 키 미설정 시에도 현장 긴급 출동 시나리오를 100% 완주하는 결정론적 폴백 엔진 내장
 */

import { TOOL_DEFINITIONS, executeToolCall } from './tools.js';

export const SYSTEM_PROMPT = `You are DispatchPulse, a calm, ultra-responsive real-time emergency facility & field dispatch voice AI agent answering live phone calls via Twilio ConversationRelay.

VOICE RULES:
- Speak concisely in natural spoken English (1 to 2 short sentences per turn, under 35 words). Never use markdown, bullet points, emojis, or asterisks.
- Acknowledge interruptions immediately if the caller speaks over you.
- Follow the 3-step live dispatch protocol:
  1) Identify the problem, safety risk, and exact location/floor. Call triage_incident immediately once you know the issue and location.
  2) Immediately call dispatch_technician to lock in the nearest available certified technician.
  3) Offer and call send_sms_confirmation with the ticket ID and ETA, then confirm any access code or gate instructions.
- If there is a P0 safety hazard (gas, smoke, active flooding, sparks, trapped person), give a 1-sentence safety instruction FIRST before asking follow-up questions.`;

/**
 * 결정론적 폴백 엔진 (키 없이 로컬/오프라인 테스트 또는 CI 검증 시에도 실제 툴 호출 포함 자연스러운 음성 대화 수행)
 */
async function runDeterministicFallback(session, userText, store, callbacks) {
  const lower = userText.toLowerCase();
  const state = session.fallbackState || (session.fallbackState = {
    triaged: false,
    dispatched: false,
    smsSent: false,
    category: 'general',
    severity: 'P1',
    location: '',
    ticketId: '',
    techName: '',
    eta: 14
  });

  // 카테고리 추론
  if (/water|leak|pipe|flood|burst|sprinkler/.test(lower)) state.category = 'water_leak';
  else if (/gas|smell|fume/.test(lower)) state.category = 'gas';
  else if (/hvac|chiller|ac|air|heat|cooling|server/.test(lower)) state.category = 'hvac';
  else if (/power|spark|electric|breaker|elevator|trapped/.test(lower)) state.category = 'electrical';

  // 위치 추론 (Tower B Basement 2 / Floor 7 Bay 2 / Data Hall C Floor 3 등 정밀 추출)
  const locMatch = userText.match(/(?:tower|building|data hall|floor|bay|room|suite|basement)\s+[A-Za-z0-9\-#]+(?:\s+(?:floor|basement|bay|room|rack)\s*[A-Za-z0-9\-#]+)?/i);
  if (locMatch) state.location = locMatch[0].trim();

  const isHazard = /gas|smoke|spark|flood|burst|trapped|fire/.test(lower);
  const wantsCancelOrUpdate = /wait|stop|actually|hold on|wrong|change|instead|floor|bay/.test(lower);

  let reply = '';

  if (!state.triaged) {
    if (!state.location && !isHazard && userText.trim().split(/\s+/).length < 5) {
      reply = 'Got it. Tell me the exact building or floor and whether anyone is in immediate danger so I can dispatch right away.';
    } else {
      const location = state.location || 'Main Facility Building A';
      state.location = location;
      const triageArgs = {
        summary: userText.slice(0, 120),
        category: state.category,
        location,
        safety_hazard: isHazard
      };
      callbacks.onToolStart?.('triage_incident', triageArgs);
      const triageRes = await executeToolCall('triage_incident', triageArgs, store, session.context);
      callbacks.onToolResult?.('triage_incident', triageRes);
      state.triaged = true;
      state.severity = triageRes.severity;

      const dispatchArgs = {
        category: state.category,
        severity: state.severity,
        location,
        caller_name: session.context.callerName || 'Site Manager',
        notes: userText.slice(0, 140)
      };
      callbacks.onToolStart?.('dispatch_technician', dispatchArgs);
      const dispRes = await executeToolCall('dispatch_technician', dispatchArgs, store, session.context);
      callbacks.onToolResult?.('dispatch_technician', dispRes);
      state.dispatched = true;
      state.ticketId = dispRes.ticketId;
      state.techName = dispRes.technicianName;
      state.eta = dispRes.etaMinutes;

      if (state.severity === 'P0') {
        reply = `Step clear of the hazard area immediately. I logged Priority Zero ticket ${state.ticketId} and dispatched ${state.techName}, arriving in ${state.eta} minutes. Should I text you the live tracking link?`;
      } else {
        reply = `I logged ${state.severity} ticket ${state.ticketId} for ${location}. Certified technician ${state.techName} is dispatched with an ETA of ${state.eta} minutes. Want an SMS confirmation?`;
      }
    }
  } else if (wantsCancelOrUpdate && locMatch) {
    const newLoc = locMatch[0].trim();
    state.location = newLoc;
    const ticket = store.tickets.find((t) => t.ticketId === state.ticketId);
    if (ticket) ticket.location = newLoc;
    reply = `Understood, updated ticket ${state.ticketId} right away to ${newLoc}. ${state.techName} has the updated floor and is still ${state.eta} minutes out. Should I send your SMS confirmation now?`;
  } else if (!state.smsSent && /yes|sure|please|text|sms|send|ok|yeah|confirm/.test(lower)) {
    const smsArgs = {
      to_number: session.context.callerNumber,
      ticket_id: state.ticketId,
      message: `DispatchPulse ${state.ticketId}: ${state.techName} dispatched to ${state.location}. ETA ${state.eta} min.`
    };
    callbacks.onToolStart?.('send_sms_confirmation', smsArgs);
    const smsRes = await executeToolCall('send_sms_confirmation', smsArgs, store, session.context);
    callbacks.onToolResult?.('send_sms_confirmation', smsRes);
    state.smsSent = true;
    reply = `SMS confirmation sent for ticket ${state.ticketId}. ${state.techName} will call on arrival. Is there a gate code or loading dock entry they should use?`;
  } else if (/gate|code|dock|lobby|security|front|entrance|thanks|thank you|bye/.test(lower)) {
    reply = `Noted on ticket ${state.ticketId} and shared directly with ${state.techName}. Stay safe, and call back anytime if conditions change.`;
  } else {
    reply = `Ticket ${state.ticketId} is active with ${state.techName} arriving in ${state.eta} minutes. Anything else I should add to the technician brief?`;
  }

  // 자연스러운 저지연 토큰 스트리밍 시뮬레이션 (Barge-in 시 즉시 중단 가능)
  const words = reply.split(' ');
  let emitted = '';
  for (let i = 0; i < words.length; i += 1) {
    if (callbacks.signal?.aborted) {
      return { text: emitted.trim(), interrupted: true };
    }
    const chunk = (i === 0 ? '' : ' ') + words[i];
    emitted += chunk;
    callbacks.onToken?.(chunk, i === words.length - 1);
    await new Promise((r) => setTimeout(r, 18));
  }
  return { text: emitted.trim(), interrupted: false };
}

/**
 * 실시간 LLM 응답 생성 (OpenAI Chat Completions Streaming + Tool Calling + AbortController)
 */
export async function generateVoiceTurn(session, userText, store, callbacks = {}) {
  const apiKey = process.env.OPENAI_API_KEY;
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.VOICE_LLM_MODEL || 'gpt-4o-mini';

  session.messages.push({ role: 'user', content: userText });

  if (!apiKey || process.env.FORCE_FALLBACK_ENGINE === '1') {
    const res = await runDeterministicFallback(session, userText, store, callbacks);
    if (res.text) session.messages.push({ role: 'assistant', content: res.text });
    return res;
  }

  // 최대 3라운드 툴 호출 루프
  for (let round = 0; round < 3; round += 1) {
    if (callbacks.signal?.aborted) return { text: '', interrupted: true };

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 180,
        stream: true,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...session.messages],
        tools: TOOL_DEFINITIONS,
        tool_choice: 'auto'
      }),
      signal: callbacks.signal
    });

    if (!resp.ok || !resp.body) {
      const fallback = await runDeterministicFallback(session, userText, store, callbacks);
      if (fallback.text) session.messages.push({ role: 'assistant', content: fallback.text });
      return fallback;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let assistantText = '';
    const toolCallsMap = new Map();

    while (true) {
      if (callbacks.signal?.aborted) {
        reader.cancel().catch(() => {});
        if (assistantText.trim()) {
          session.messages.push({ role: 'assistant', content: assistantText.trim() });
        }
        return { text: assistantText.trim(), interrupted: true };
      }

      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.content) {
          assistantText += delta.content;
          callbacks.onToken?.(delta.content, false);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, {
                id: tc.id || `call_${idx}_${Date.now()}`,
                type: 'function',
                function: { name: '', arguments: '' }
              });
            }
            const entry = toolCallsMap.get(idx);
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
          }
        }
      }
    }

    const toolCalls = Array.from(toolCallsMap.values());
    if (toolCalls.length > 0) {
      session.messages.push({
        role: 'assistant',
        content: assistantText || null,
        tool_calls: toolCalls
      });

      for (const tc of toolCalls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}');
        } catch {
          parsedArgs = {};
        }
        callbacks.onToolStart?.(tc.function.name, parsedArgs);
        const result = await executeToolCall(tc.function.name, parsedArgs, store, session.context);
        callbacks.onToolResult?.(tc.function.name, result);
        session.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(result)
        });
      }
      continue;
    }

    callbacks.onToken?.('', true);
    if (assistantText.trim()) {
      session.messages.push({ role: 'assistant', content: assistantText.trim() });
    }
    return { text: assistantText.trim(), interrupted: false };
  }

  return { text: 'Technician dispatch is active. Please let me know if anything changes.', interrupted: false };
}
