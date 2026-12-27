"""
Twilio 휴대폰 본인인증(Verified Caller ID) 1회 완료 후 실행하면:
1) 무료 트라이얼 US 음성/SMS 번호를 자동 조회·발급하고,
2) Voice Webhook을 https://dispatchpulse-voice.onrender.com/voice (HTTP POST)로 즉시 바인딩하며,
3) 로컬 .env에 TWILIO_PHONE_NUMBER를 기록합니다.
"""
import base64
import json
import urllib.parse
import urllib.request
from pathlib import Path

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"
VOICE_WEBHOOK = "https://dispatchpulse-voice.onrender.com/voice"

def load_env():
    data = {}
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.strip().split("=", 1)
                data[k] = v
    return data

def main():
    env = load_env()
    sid = env["TWILIO_ACCOUNT_SID"]
    tok = env["TWILIO_AUTH_TOKEN"]
    auth_hdr = "Basic " + base64.b64encode(f"{sid}:{tok}".encode()).decode()

    def api(path, form=None):
        url = f"https://api.twilio.com/2010-04-01/Accounts/{sid}/{path}"
        body = urllib.parse.urlencode(form).encode() if form else None
        req = urllib.request.Request(url, data=body, headers={"Authorization": auth_hdr})
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read().decode())

    existing = api("IncomingPhoneNumbers.json").get("incoming_phone_numbers", [])
    if existing:
        num = existing[0]["phone_number"]
        num_sid = existing[0]["sid"]
    else:
        avail = api("AvailablePhoneNumbers/US/Local.json?VoiceEnabled=true&SmsEnabled=true&PageSize=1")
        cand = avail["available_phone_numbers"][0]["phone_number"]
        created = api("IncomingPhoneNumbers.json", {
            "PhoneNumber": cand,
            "VoiceUrl": VOICE_WEBHOOK,
            "VoiceMethod": "POST"
        })
        num = created["phone_number"]
        num_sid = created["sid"]

    # Ensure VoiceUrl points to live Render ConversationRelay endpoint
    api(f"IncomingPhoneNumbers/{num_sid}.json", {
        "VoiceUrl": VOICE_WEBHOOK,
        "VoiceMethod": "POST"
    })

    env["TWILIO_PHONE_NUMBER"] = num
    env["TWILIO_NUMBER_SID"] = num_sid
    env["PUBLIC_BASE_URL"] = "https://dispatchpulse-voice.onrender.com"
    ENV_PATH.write_text("\n".join(f"{k}={v}" for k, v in env.items()) + "\n", encoding="utf-8")
    print(f"SUCCESS! Live Twilio Number {num} -> POST {VOICE_WEBHOOK}")

if __name__ == "__main__":
    main()
