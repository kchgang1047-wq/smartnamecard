// Netlify Serverless Function: Secure Gemini Business Card OCR Proxy
// Environment Variables (set in Netlify Dashboard -> Site configuration -> Environment variables):
//   GEMINI_API_KEY : (Required) Your Google AI Studio API key
//   ACCESS_CODE    : (Optional) Shared PIN/code to restrict usage to your team/guests
//   GEMINI_MODEL   : (Optional) Preferred model (default: gemini-2.5-flash)

'use strict';

const CORS_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function jsonRes(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload)
  };
}

function extractGeminiText(body) {
  const cand = body && body.candidates && body.candidates[0];
  if (!cand) {
    const br = body && body.promptFeedback && body.promptFeedback.blockReason;
    if (br) throw new Error('안전 정책으로 차단됨 (' + br + ')');
    return '';
  }
  const parts = (cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  const nonThought = parts.filter((p) => p && !p.thought && typeof p.text === 'string' && p.text.trim());
  if (nonThought.length) {
    for (let i = nonThought.length - 1; i >= 0; i--) {
      if (nonThought[i].text.indexOf('{') >= 0) return nonThought[i].text;
    }
    return nonThought.map((p) => p.text).join('\n');
  }
  const anyText = parts.filter((p) => p && typeof p.text === 'string' && p.text.trim());
  return anyText.length ? anyText[anyText.length - 1].text : '';
}

function extractJsonObject(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(s); } catch (e) {}
  const st = s.indexOf('{');
  const en = s.lastIndexOf('}');
  if (st >= 0 && en > st) {
    try { return JSON.parse(s.slice(st, en + 1)); } catch (e2) {}
  }
  return null;
}

async function discoverFlashModels(apiKey) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey);
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body && body.error && body.error.message) ? body.error.message : ('HTTP ' + res.status);
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  const models = Array.isArray(body.models) ? body.models : [];
  const list = [];
  for (const m of models) {
    const name = String(m.name || '').replace(/^models\//, '');
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (methods.includes('generateContent') && /gemini/i.test(name) && !/embedding|imagen|veo|tts|audio|live|aqa/i.test(name)) {
      list.push(name);
    }
  }
  list.sort((a, b) => {
    const score = (n) => {
      if (/^gemini-2\.5-flash$/.test(n)) return 0;
      if (/^gemini-2\.5-flash-lite/.test(n)) return 1;
      if (/^gemini-2\.0-flash$/.test(n)) return 2;
      if (/flash/i.test(n) && !/exp|thinking/i.test(n)) return 3;
      if (/flash/i.test(n)) return 4;
      return 5;
    };
    return score(a) - score(b);
  });
  return list;
}

async function callGemini(apiKey, model, prompt, base64, mimeType, useJsonMime) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
  const generationConfig = { temperature: 0 };
  if (useJsonMime) generationConfig.responseMimeType = 'application/json';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: mimeType || 'image/jpeg', data: base64 } }] }],
      generationConfig
    })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body && body.error && body.error.message) ? body.error.message : ('HTTP ' + res.status);
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return body;
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const accessCode = String(process.env.ACCESS_CODE || '').trim();
  const defaultModel = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();

  if (event.httpMethod === 'GET') {
    return jsonRes(200, {
      ok: true,
      proxyEnabled: Boolean(apiKey),
      requiresAccessCode: Boolean(accessCode),
      model: defaultModel
    });
  }

  if (event.httpMethod !== 'POST') {
    return jsonRes(405, { ok: false, error: 'Method Not Allowed' });
  }

  if (!apiKey) {
    return jsonRes(503, { ok: false, error: '서버에 GEMINI_API_KEY 환경변수가 설정되지 않았습니다.' });
  }

  if (accessCode) {
    const headers = event.headers || {};
    const provided = String(headers['x-access-code'] || headers['X-Access-Code'] || '').trim();
    if (provided !== accessCode) {
      return jsonRes(401, { ok: false, error: '이용 코드가 올바르지 않습니다.', codeRequired: true });
    }
  }

  if (event.body && event.body.length > 6 * 1024 * 1024) {
    return jsonRes(413, { ok: false, error: '이미지 용량이 너무 큽니다.' });
  }

  let payload = {};
  try {
    payload = JSON.parse(event.body || '{}');
  } catch (e) {
    return jsonRes(400, { ok: false, error: '잘못된 요청 형식입니다.' });
  }

  const imageBase64 = String(payload.imageBase64 || '').trim();
  const mimeType = String(payload.mimeType || 'image/jpeg').trim();
  if (!imageBase64) {
    return jsonRes(400, { ok: false, error: '이미지 데이터가 비어 있습니다.' });
  }

  const prompt = [
    '이 이미지는 한국 또는 영문 명함 사진입니다. 사진에 실제로 보이는 정보만 정확히 읽어 JSON 객체만 반환하세요.',
    '규칙:',
    '1. 보이지 않는 항목은 빈 문자열("")로 두고 절대 추측하지 마세요.',
    '2. 한글 성명에 글자 사이 공백(예: "김 충 호")이 있으면 공백을 제거("김충호")하세요.',
    '3. 전화번호는 용도에 맞게 구분하세요: mobile(휴대전화/010), tel(대표/회사 전화), dir(직통전화), fax(팩스).',
    '4. address는 도로명/지번 주소를 누락 없이 깔끔하게 적으세요.',
    '5. rawText에는 명함에서 읽은 전체 텍스트를 줄바꿈(\\n)으로 정리해 넣으세요.',
    'JSON 키: {"name":"","company":"","department":"","title":"","mobile":"","tel":"","dir":"","fax":"","email":"","website":"","address":"","rawText":""}'
  ].join('\n');

  const requestedModel = String(payload.model || defaultModel).trim();
  const seed = [requestedModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'];
  const queue = [];
  for (const m of seed) if (m && !queue.includes(m)) queue.push(m);

  let triedDiscovery = false;
  let lastErr = null;
  let idx = 0;

  while (idx < queue.length) {
    const model = queue[idx++];
    try {
      let body;
      try {
        body = await callGemini(apiKey, model, prompt, imageBase64, mimeType, true);
      } catch (e1) {
        if (e1 && e1.status === 400 && /mime|json|response_mime/i.test(String(e1.message || ''))) {
          body = await callGemini(apiKey, model, prompt, imageBase64, mimeType, false);
        } else {
          throw e1;
        }
      }
      const text = extractGeminiText(body);
      const parsed = extractJsonObject(text);
      return jsonRes(200, { ok: true, model, data: parsed, rawText: text });
    } catch (err) {
      lastErr = err;
      const st = err && err.status;
      if (st === 401 || st === 403) {
        return jsonRes(502, { ok: false, error: '서버 API 키 인증 오류: ' + err.message });
      }
      if (idx >= queue.length && !triedDiscovery && (st === 404 || st === 429 || st === 503 || st === 500)) {
        triedDiscovery = true;
        try {
          const discovered = await discoverFlashModels(apiKey);
          for (const d of discovered) if (!queue.includes(d)) queue.push(d);
        } catch (de) {}
      }
    }
  }

  return jsonRes((lastErr && lastErr.status) || 502, {
    ok: false,
    error: (lastErr && lastErr.message) ? lastErr.message : 'AI 인식 처리에 실패했습니다.'
  });
};
