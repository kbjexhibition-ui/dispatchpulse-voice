import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createDispatchPulseServer } from '../src/server.js';

test('Twilio ConversationRelay E2E: /voice TwiML + prompt + tool-calling + barge-in + DTMF', async () => {
  process.env.FORCE_FALLBACK_ENGINE = '1';
  const { server } = createDispatchPulseServer();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1) TwiML Webhook 검증
    const voiceResp = await fetch(`${baseUrl}/voice`, { method: 'POST' });
    assert.equal(voiceResp.status, 200);
    const twiml = await voiceResp.text();
    assert.match(twiml, /<ConversationRelay/);
    assert.match(twiml, /interruptible="true"/);
    assert.match(twiml, /dtmfDetection="true"/);

    // 2) ConversationRelay WebSocket 연결 + setup + prompt + tool-calling
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/conversation-relay`);
    await new Promise((resolve) => ws.once('open', resolve));

    const receivedTokens = [];
    const waitLastToken = () =>
      new Promise((resolve) => {
        const handler = (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'text') {
            receivedTokens.push(msg.token);
            if (msg.last) {
              ws.off('message', handler);
              resolve(receivedTokens.join(''));
            }
          }
        };
        ws.on('message', handler);
      });

    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_TEST_001', from: '+1-415-555-0199' }));
    const p1 = waitLastToken();
    ws.send(JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Emergency! Burst water pipe in Building B Floor 2 with sparks near the breaker.'
    }));
    const fullReply = await p1;
    assert.match(fullReply, /DP-\d+/);

    // 3) State API에서 티켓 자동 생성 확인
    const stateResp = await fetch(`${baseUrl}/api/state`);
    const state = await stateResp.json();
    assert.ok(state.tickets.length >= 2);
    assert.equal(state.tickets[0].severity, 'P0');

    // 4) Barge-in Interrupt + DTMF 처리 확인
    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Step clear of the hazard' }));
    receivedTokens.length = 0;
    const pDtmf = waitLastToken();
    ws.send(JSON.stringify({ type: 'dtmf', digit: '9' }));
    const dtmfReply = await pDtmf;
    assert.match(dtmfReply, /Priority Zero/i);

    ws.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
