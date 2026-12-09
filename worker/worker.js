// CutLab / SWoW free-AI Worker — companion Cloudflare Worker (free services only)
// Used by CutLab, and by The Loom and the COVID-19 Hub through /chat.
//
// A thin, key-holding proxy. It never parses the big uploads (the Workers Free plan allows only
// ~10 ms of CPU per request), it just streams them on to Google or Groq with your key attached.
//
// Endpoints
//   GET  /status                 -> {gemini, workersAI, groq}: which services this Worker can reach
//   POST /gemini/<model>         -> Gemini generateContent (body passed straight through)
//   POST /upload                 -> raw audio bytes in, {uri, mime} out (Gemini File API, for long audio)
//   POST /workers-ai {prompt, sheet} -> {model, text}   (fallback: Workers AI vision on a contact sheet)
//   POST /transcribe             -> Groq Whisper (multipart form passed straight through)
//   POST /chat {system, prompt, maxTokens, json, prefer} -> {engine, model, text}
//                                   free text AI for any of your apps: Gemini free tier first,
//                                   then Workers AI (Gemma 4, Llama 3.3) when Gemini's daily limit is used up
//
// Secrets (Settings > Variables and Secrets, type "Secret"):
//   GEMINI_KEY  — free key from https://aistudio.google.com/apikey (keep billing OFF on that project)
//   GROQ_KEY    — free key from https://console.groq.com/keys
// Bindings:
//   AI          — Workers AI (free 10,000 neurons a day)
//   LIMITS      — optional KV namespace: makes the daily Workers AI call cap exact
// Vars:
//   ALLOWED_ORIGINS        — comma list of sites allowed to call this Worker
//   WORKERS_AI_DAILY_CALLS — cap on CutLab's vision fallback calls per day (default 40)
//   CHAT_DAILY_CALLS       — cap on /chat Workers AI calls per day (default 300, about 7,500 neurons)
//
// Nothing here can create a bill: the Gemini key has no billing account behind it, and on the
// Workers Free plan Workers AI simply stops for the day when the free neurons run out.

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const CHAT_GEMINI = {
  quality: ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  volume: ['gemini-flash-lite-latest', 'gemini-2.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'],
};
const CHAT_WORKERS_AI = ['@cf/google/gemma-4-26b-a4b-it', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'];
const cooling = new Map(); // model -> time its free daily limit was hit (skip it for 10 minutes)
const WORKERS_AI_MODELS = [
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.2-11b-vision-instruct',
];

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0]);
    const cors = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    const pass = r => new Response(r.body, {
      status: r.status, headers: { ...cors, 'Content-Type': r.headers.get('Content-Type') || 'application/json' },
    });

    if (!allowed.includes('*') && origin && !allowed.includes(origin)) {
      return json({ error: { message: 'This site is not allowed to use this Worker. Add it to ALLOWED_ORIGINS.' } }, 403);
    }

    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/' || path === '/status') {
        return json({ ok: true, app: 'cutlab-worker', gemini: !!env.GEMINI_KEY, workersAI: !!env.AI, groq: !!env.GROQ_KEY });
      }

      if (path.startsWith('/gemini/') && request.method === 'POST') {
        if (!env.GEMINI_KEY) return json({ error: { message: 'GEMINI_KEY is not set on this Worker' } }, 400);
        const model = decodeURIComponent(path.slice('/gemini/'.length));
        if (!/^[a-z0-9.\-]+$/i.test(model)) return json({ error: { message: 'bad model name' } }, 400);
        const r = await fetch(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
          body: request.body,
        });
        return pass(r);
      }

      if (path === '/upload' && request.method === 'POST') {
        if (!env.GEMINI_KEY) return json({ error: { message: 'GEMINI_KEY is not set on this Worker' } }, 400);
        const mime = (request.headers.get('Content-Type') || 'audio/wav').split(';')[0];
        const len = request.headers.get('Content-Length');
        return json(await geminiUpload(env.GEMINI_KEY, request.body, mime, len));
      }

      if (path === '/transcribe' && request.method === 'POST') {
        if (!env.GROQ_KEY) return json({ error: { message: 'GROQ_KEY is not set on this Worker' } }, 400);
        const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + env.GROQ_KEY, 'Content-Type': request.headers.get('Content-Type') },
          body: request.body,
        });
        return pass(r);
      }

      if (path === '/workers-ai' && request.method === 'POST') {
        if (!env.AI) return json({ error: { message: 'The Workers AI binding (AI) is not set on this Worker' } }, 400);
        const body = await request.json(); // small: prompt + one contact-sheet JPEG
        const gate = await dailyGate(env);
        if (!gate.ok) return json({ error: { message: `Workers AI daily cap of ${gate.cap} calls reached` } }, 429);
        const tried = [];
        for (const model of WORKERS_AI_MODELS) {
          try {
            const text = await workersAIGenerate(env, model, body);
            await gate.count();
            return json({ model, text, tried });
          } catch (e) {
            tried.push(`${model.split('/').pop()}: ${short(e)}`);
          }
        }
        return json({ error: { message: 'No Workers AI model answered: ' + tried.join(' | ') } }, 502);
      }

      if (path === '/chat' && request.method === 'POST') {
        const body = await request.json(); // small: a system prompt and a message
        const out = await freeChat(env, body);
        return json(out, out.error ? 502 : 200);
      }

      return json({ error: { message: 'Not found' } }, 404);
    } catch (e) {
      return json({ error: { message: short(e) } }, 500);
    }
  },
};

// Free text generation for any app: Gemini free tier, then Workers AI free neurons.
async function freeChat(env, b) {
  const system = String(b.system || ''), prompt = String(b.prompt || '');
  const maxTokens = Math.min(8192, Math.max(64, +b.maxTokens || 1200));
  const wantJSON = !!b.json, tried = [];
  if (env.GEMINI_KEY && b.engine !== 'workers') {
    for (const model of CHAT_GEMINI[b.prefer === 'volume' ? 'volume' : 'quality']) {
      if (Date.now() - (cooling.get(model) || 0) < 600000) continue;
      try {
        const r = await fetch(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
          body: JSON.stringify({
            ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: Math.max(maxTokens * 2, 2048), temperature: b.temperature ?? 0.8,
              ...(wantJSON ? { responseMimeType: 'application/json' } : {}) },
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (r.status === 429) cooling.set(model, Date.now());
        if (!r.ok) throw new Error(`HTTP ${r.status} ${d.error && d.error.message || ''}`);
        const text = ((d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [])
          .filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
        if (!text) throw new Error('empty reply');
        return { engine: 'gemini', model, text, tried };
      } catch (e) { tried.push(`${model}: ${short(e)}`); }
    }
  }
  if (env.AI && b.engine !== 'gemini') {
    const cap = parseInt(env.CHAT_DAILY_CALLS || '300', 10);
    const key = 'chat:' + new Date().toISOString().slice(0, 10);
    const used = env.LIMITS ? parseInt((await env.LIMITS.get(key)) || '0', 10) : 0;
    if (used >= cap) tried.push(`workers-ai: daily cap of ${cap} calls reached`);
    else for (const model of CHAT_WORKERS_AI) {
      try {
        const r = await env.AI.run(model, {
          messages: [...(system ? [{ role: 'system', content: system + (wantJSON ? '\nReply with valid JSON only.' : '') }] : []), { role: 'user', content: prompt }],
          max_tokens: maxTokens, temperature: b.temperature ?? 0.8,
        });
        const text = (typeof r === 'string' ? r
          : r && r.response != null ? (typeof r.response === 'string' ? r.response : JSON.stringify(r.response))
          : (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '').trim();
        if (!text) throw new Error('empty reply');
        if (env.LIMITS) await env.LIMITS.put(key, String(used + 1), { expirationTtl: 172800 });
        return { engine: 'workers-ai', model: model.split('/').pop(), text, tried };
      } catch (e) { tried.push(`${model.split('/').pop()}: ${short(e)}`); }
    }
  }
  return { error: { message: 'No free AI engine answered. ' + (tried.join(' | ') || 'Set GEMINI_KEY or the AI binding on the Worker.') } };
}

// Workers AI vision models take one image, so the page sends a labelled contact sheet.
async function workersAIGenerate(env, model, body) {
  const content = [{ type: 'text', text: String(body.prompt || '') }];
  if (body.sheet) content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + body.sheet } });
  const r = await env.AI.run(model, { messages: [{ role: 'user', content }], max_tokens: 3000, temperature: 0.4 });
  const text = typeof r === 'string' ? r
    : r && r.response != null ? (typeof r.response === 'string' ? r.response : JSON.stringify(r.response))
    : (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
  if (!text) throw new Error('empty reply');
  if (!/short_clips/.test(text)) throw new Error('reply had no clips');
  return text;
}

// Gemini File API resumable upload, streamed (long audio that is too big to send inline).
async function geminiUpload(key, stream, mime, len) {
  if (!len) throw new Error('Content-Length is required');
  const start = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': len,
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'cutlab-audio' } }),
  });
  const uploadUrl = start.headers.get('X-Goog-Upload-URL');
  if (!start.ok || !uploadUrl) throw new Error('Gemini upload could not start (HTTP ' + start.status + ')');
  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    // FixedLengthStream streams the bytes through with a known length, without holding them in memory
    body: stream.pipeThrough(new FixedLengthStream(parseInt(len, 10))),
  });
  const info = await up.json().catch(() => ({}));
  if (!up.ok || !info.file) throw new Error('Gemini upload failed (HTTP ' + up.status + ')');
  let file = info.file;
  for (let i = 0; i < 20 && file.state === 'PROCESSING'; i++) {
    await new Promise(r => setTimeout(r, 1500));
    const s = await fetch(`${GEMINI_BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } });
    file = await s.json();
  }
  if (file.state && file.state !== 'ACTIVE') throw new Error('Gemini could not process the audio (' + file.state + ')');
  return { uri: file.uri, mime: file.mimeType || mime };
}

function short(e) { return String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 160); }

// Counts fallback calls per UTC day. With a KV namespace bound as LIMITS the count is exact;
// without one it is skipped and Workers AI's own free daily limit still applies.
async function dailyGate(env) {
  const cap = parseInt(env.WORKERS_AI_DAILY_CALLS || '40', 10);
  if (!env.LIMITS) return { ok: true, cap, count: async () => {} };
  const key = 'calls:' + new Date().toISOString().slice(0, 10);
  const used = parseInt((await env.LIMITS.get(key)) || '0', 10);
  return { ok: used < cap, cap, count: async () => env.LIMITS.put(key, String(used + 1), { expirationTtl: 172800 }) };
}
