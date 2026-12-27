/**
 * 현장 긴급 출동·일정 조율 음성 AI 에이전트용 결정론적 툴 엔진
 * (트리아지 분류, 가용 기사 매칭/배정, Twilio SMS 발송, 사고 티켓 확정)
 */

export const TECHNICIANS = [
  {
    id: 'TECH-01',
    name: 'Marcus Vance',
    specialty: ['hvac', 'chiller', 'refrigeration', 'power'],
    zone: 'Downtown / Metro North',
    etaMinutes: 14,
    phone: '+1-415-555-0142',
    status: 'available',
    rating: 4.95
  },
  {
    id: 'TECH-02',
    name: 'Elena Rostova',
    specialty: ['plumbing', 'water_leak', 'fire_suppression', 'gas'],
    zone: 'Midtown / Industrial East',
    etaMinutes: 11,
    phone: '+1-415-555-0188',
    status: 'available',
    rating: 4.98
  },
  {
    id: 'TECH-03',
    name: 'Devon Park',
    specialty: ['electrical', 'elevator', 'generator', 'access_control'],
    zone: 'Financial District / Harbor',
    etaMinutes: 18,
    phone: '+1-415-555-0194',
    status: 'available',
    rating: 4.92
  },
  {
    id: 'TECH-04',
    name: 'Sora Takahashi',
    specialty: ['network', 'server_room', 'cooling', 'general'],
    zone: 'Tech Corridor / Westside',
    etaMinutes: 16,
    phone: '+1-415-555-0167',
    status: 'available',
    rating: 4.96
  }
];

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'triage_incident',
      description: 'Classify a caller emergency into severity P0 (life/safety hazard), P1 (critical outage), or P2 (standard maintenance) and identify the required trade.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Short summary of the reported issue' },
          category: {
            type: 'string',
            enum: ['hvac', 'plumbing', 'water_leak', 'electrical', 'elevator', 'gas', 'cooling', 'general']
          },
          location: { type: 'string', description: 'Building name, address, or floor/unit' },
          safety_hazard: { type: 'boolean', description: 'True if gas leak, sparks, smoke, trapped person, or active flooding' }
        },
        required: ['summary', 'category', 'location', 'safety_hazard']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_technician',
      description: 'Assign the closest available certified technician and generate a confirmed dispatch ticket with ETA.',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
          location: { type: 'string' },
          caller_name: { type: 'string' },
          notes: { type: 'string' }
        },
        required: ['category', 'severity', 'location']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_sms_confirmation',
      description: 'Send a real-time SMS confirmation with ticket ID, technician name, and live ETA via Twilio Messaging API.',
      parameters: {
        type: 'object',
        properties: {
          to_number: { type: 'string', description: 'Caller phone number in E.164 format' },
          ticket_id: { type: 'string' },
          message: { type: 'string' }
        },
        required: ['ticket_id', 'message']
      }
    }
  }
];

let ticketSeq = 4820;

export function createOpsStore() {
  return {
    technicians: TECHNICIANS.map((t) => ({ ...t })),
    tickets: [
      {
        ticketId: 'DP-4819',
        severity: 'P1',
        category: 'cooling',
        location: 'Data Hall B · Rack Row 4',
        callerName: 'Ops NOC',
        technicianName: 'Sora Takahashi',
        etaMinutes: 9,
        status: 'EN_ROUTE',
        smsSent: true,
        createdAt: new Date(Date.now() - 1000 * 60 * 14).toISOString()
      }
    ],
    calls: [],
    smsLog: []
  };
}

export async function executeToolCall(name, args, store, context = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};

  if (name === 'triage_incident') {
    const hazard = Boolean(safeArgs.safety_hazard) ||
      /gas|smoke|spark|flood|trapped|fire|burning/i.test(`${safeArgs.summary || ''} ${safeArgs.category || ''}`);
    const critical = /outage|down|chiller|server|burst|leak|power|elevator|no heat|no ac/i.test(
      `${safeArgs.summary || ''} ${safeArgs.category || ''}`
    );
    const severity = hazard ? 'P0' : critical ? 'P1' : 'P2';
    const safetyProtocol = severity === 'P0'
      ? 'Advise caller to evacuate the immediate area, avoid electrical switches, and stay on the line.'
      : severity === 'P1'
        ? 'Prioritize emergency technician dispatch within 15 minutes and confirm site access code.'
        : 'Schedule next available same-day technician window.';

    return {
      ok: true,
      severity,
      category: safeArgs.category || 'general',
      location: safeArgs.location || 'Unspecified location',
      safetyProtocol,
      estimatedResponseSLA: severity === 'P0' ? '< 12 min' : severity === 'P1' ? '< 20 min' : '< 2 hrs'
    };
  }

  if (name === 'dispatch_technician') {
    const category = String(safeArgs.category || 'general').toLowerCase();
    const candidates = store.technicians.filter((t) => t.status === 'available');
    const matched =
      candidates.find((t) => t.specialty.includes(category)) ||
      candidates.sort((a, b) => a.etaMinutes - b.etaMinutes)[0] ||
      store.technicians[0];

    ticketSeq += 1;
    const ticketId = `DP-${ticketSeq}`;
    matched.status = 'dispatched';

    const ticket = {
      ticketId,
      severity: safeArgs.severity || 'P1',
      category,
      location: safeArgs.location || 'Caller Site',
      callerName: safeArgs.caller_name || context.callerName || 'Inbound Caller',
      callerNumber: context.callerNumber || '+1-415-555-0100',
      technicianId: matched.id,
      technicianName: matched.name,
      technicianZone: matched.zone,
      etaMinutes: matched.etaMinutes,
      notes: safeArgs.notes || '',
      status: 'DISPATCHED',
      smsSent: false,
      createdAt: new Date().toISOString()
    };

    store.tickets.unshift(ticket);
    return {
      ok: true,
      ticketId,
      severity: ticket.severity,
      technicianName: matched.name,
      technicianId: matched.id,
      etaMinutes: matched.etaMinutes,
      zone: matched.zone
    };
  }

  if (name === 'send_sms_confirmation') {
    const toNumber = safeArgs.to_number || context.callerNumber || '+1-415-555-0100';
    const ticketId = safeArgs.ticket_id || store.tickets[0]?.ticketId || 'DP-4821';
    const body = safeArgs.message || `DispatchPulse confirmed ticket ${ticketId}. Technician en route.`;

    let deliveryMode = 'simulated';
    let sid = `SM_SIM_${Date.now().toString(36).toUpperCase()}`;

    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_PHONE_NUMBER;

    if (accountSid && authToken && fromNumber && !toNumber.includes('555-01')) {
      try {
        const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const form = new URLSearchParams({ To: toNumber, From: fromNumber, Body: body });
        const resp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: form.toString()
          }
        );
        if (resp.ok) {
          const data = await resp.json();
          sid = data.sid || sid;
          deliveryMode = 'twilio_live_sms';
        }
      } catch {
        deliveryMode = 'simulated_fallback';
      }
    }

    const ticket = store.tickets.find((t) => t.ticketId === ticketId);
    if (ticket) ticket.smsSent = true;

    const record = {
      sid,
      ticketId,
      to: toNumber,
      body,
      deliveryMode,
      sentAt: new Date().toISOString()
    };
    store.smsLog.unshift(record);

    return { ok: true, ...record };
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}
