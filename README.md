# DispatchPulse Voice — Real-Time Autonomous Field Dispatch Agent (Twilio Voice AI Hackathon · Track 1)

> - **Live Ops Console & Simulator:** https://dispatchpulse-voice.onrender.com
> - **YouTube Live Demo (1080p):** https://youtu.be/NNsNs12dq80
> - **Twilio Webhook Endpoint:** `POST https://dispatchpulse-voice.onrender.com/voice`

**DispatchPulse Voice** is a low-latency, interruptible Voice AI emergency dispatch agent powered by **Twilio ConversationRelay**, streaming LLM tool-calling, and a live 16:9 Operations Console.

## Architecture & Key Capabilities
- **Twilio ConversationRelay (`POST /voice` + `WS /ws/conversation-relay`)**: Native Deepgram STT + ElevenLabs TTS with `interruptible="true"` and `dtmfDetection="true"`.
- **Native Barge-In Handling**: On Twilio `interrupt` events, active LLM token streams are immediately cancelled via `AbortController` and conversation memory is cleanly truncated at `utteranceUntilInterrupt`.
- **Autonomous Tool Calling**:
  1. `triage_incident` — Classifies P0 (life/safety hazard), P1 (critical outage), and P2 (standard) with immediate safety protocols.
  2. `dispatch_technician` — Matches the nearest available certified technician by trade and generates a live ticket (`DP-xxxx`) with ETA.
  3. `send_sms_confirmation` — Sends real-time Twilio Messaging API SMS confirmations with ticket ID and ETA.
- **DTMF Hybrid Input**: Callers in noisy industrial environments can press `9` (P0 escalate), `1` (repeat ETA), or `0` (human duty supervisor).
- **Live 16:9 Operations Console**: Real-time WebSocket call waveform, live transcript, tool-call cards, field crew board, SMS log, and one-click simulator (with Dark Obsidian / Soft Ceramic Light themes).

## Quick Start
```bash
npm install
cp .env.example .env
npm test
npm start
```
Open `http://127.0.0.1:3080` to launch the Live Ops Console and Voice Simulator, or point your Twilio phone number's Voice Webhook to `POST https://<your-host>/voice`.

## License
MIT
