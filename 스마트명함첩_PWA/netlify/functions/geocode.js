// Netlify Serverless Function: Korean Address -> WGS84 (lat, lng) Geocoder
// 1. KAKAO_REST_API_KEY (if set): 99.9% exact Korean road/jibun/keyword geocoding
// 2. Progressive OpenStreetMap Nominatim fallback (full -> road -> district)

'use strict';

const CORS_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function jsonRes(statusCode, payload) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanAddress(a) {
  return String(a || '')
    .replace(/[\(\[]\s*\d{5}\s*[\)\]]/g, ' ')
    .replace(/^(본사|지사|공장|영업소|연구소|사무소|주소|Address|Addr|ADD)\s*[\.:：\-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildKoreanQueryCandidates(addr) {
  const base = cleanAddress(addr);
  if (!base) return [];
  const noParen = base.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const noFloor = noParen.replace(/\b\d+\s*(층|호|동)\b.*$/g, '').replace(/,\s*.*$/, '').replace(/\s+/g, ' ').trim();
  const roadOnly = noFloor.replace(/([가-힣0-9]+(?:대로|로|길))\s*\d+(?:-\d+)?.*$/, '$1').trim();
  const noProvRoad = roadOnly.replace(/^(서울특별시|서울시|서울|부산광역시|부산시|부산|대구광역시|대구시|대구|인천광역시|인천시|인천|광주광역시|광주시|광주|대전광역시|대전시|대전|울산광역시|울산시|울산|세종특별자치시|세종시|경기도|경기|강원특별자치도|강원도|강원|충청북도|충북|충청남도|충남|전북특별자치도|전라북도|전북|전라남도|전남|경상북도|경북|경상남도|경남|제주특별자치도|제주도|제주)\s+/, '').trim();
  const districtMatch = noFloor.match(/([가-힣]+(?:특별시|광역시|특별자치시|특별자치도|도))?\s*([가-힣]+(?:시|군))?\s*([가-힣]+구)?\s*([가-힣0-9]+(?:동|읍|면))?/);
  const district = districtMatch ? districtMatch[0].replace(/\s+/g, ' ').trim() : '';

  const list = [
    { q: base, exact: true },
    { q: noFloor, exact: true },
    { q: roadOnly, exact: false },
    { q: noProvRoad, exact: false },
    { q: district, exact: false }
  ];
  const seen = new Set();
  return list.filter((it) => {
    if (!it.q || it.q.length < 2 || seen.has(it.q)) return false;
    seen.add(it.q);
    return true;
  });
}

async function geocodeKakao(addr, key) {
  const headers = { Authorization: 'KakaoAK ' + key };
  const cands = buildKoreanQueryCandidates(addr);
  if (!cands.length) return null;

  // 1) Kakao Address Search (exact queries first)
  for (const c of cands.slice(0, 2)) {
    const res = await fetch('https://dapi.kakao.com/v2/local/search/address.json?query=' + encodeURIComponent(c.q), { headers });
    if (res.ok) {
      const b = await res.json().catch(() => ({}));
      if (b.documents && b.documents.length) {
        const d = b.documents[0];
        return { lat: parseFloat(d.y), lng: parseFloat(d.x), provider: 'kakao-addr', exact: true, matched: d.address_name || c.q };
      }
    }
  }

  // 2) Kakao Keyword Search (buildings, industrial complexes, company names)
  const q1 = cands[0].q;
  const resKw = await fetch('https://dapi.kakao.com/v2/local/search/keyword.json?query=' + encodeURIComponent(q1), { headers });
  if (resKw.ok) {
    const b = await resKw.json().catch(() => ({}));
    if (b.documents && b.documents.length) {
      const d = b.documents[0];
      return { lat: parseFloat(d.y), lng: parseFloat(d.x), provider: 'kakao-kw', exact: true, matched: d.road_address_name || d.address_name || d.place_name || q1 };
    }
  }

  // 3) Kakao Address Search on road/district fallback
  for (const c of cands.slice(2)) {
    const res = await fetch('https://dapi.kakao.com/v2/local/search/address.json?query=' + encodeURIComponent(c.q), { headers });
    if (res.ok) {
      const b = await res.json().catch(() => ({}));
      if (b.documents && b.documents.length) {
        const d = b.documents[0];
        return { lat: parseFloat(d.y), lng: parseFloat(d.x), provider: 'kakao-approx', exact: false, matched: d.address_name || c.q };
      }
    }
  }
  return null;
}

async function geocodeOsm(addr) {
  const cands = buildKoreanQueryCandidates(addr);
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    if (i > 0) await sleep(220);
    const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kr&q=' + encodeURIComponent(c.q);
    const res = await fetch(url, {
      headers: { 'User-Agent': 'SmartBizCardApp/2.0 (delivery-route-geocoder)', 'Accept-Language': 'ko' }
    });
    if (res.status === 429) {
      await sleep(900);
      continue;
    }
    if (res.ok) {
      const arr = await res.json().catch(() => []);
      if (Array.isArray(arr) && arr.length && arr[0].lat && arr[0].lon) {
        return { lat: parseFloat(arr[0].lat), lng: parseFloat(arr[0].lon), provider: 'osm', exact: c.exact, matched: arr[0].display_name || c.q };
      }
    }
  }
  return null;
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  const kakaoKey = String(process.env.KAKAO_REST_API_KEY || '').trim();

  if (event.httpMethod === 'GET') {
    return jsonRes(200, { ok: true, kakaoEnabled: Boolean(kakaoKey) });
  }

  if (event.httpMethod !== 'POST') {
    return jsonRes(405, { ok: false, error: 'Method Not Allowed' });
  }

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) {
    return jsonRes(400, { ok: false, error: '잘못된 요청 형식입니다.' });
  }

  const addresses = Array.isArray(body.addresses) ? body.addresses.slice(0, 30) : [];
  if (!addresses.length) {
    return jsonRes(400, { ok: false, error: '변환할 주소 목록이 비어 있습니다.' });
  }

  const results = [];
  for (let i = 0; i < addresses.length; i++) {
    const raw = String(addresses[i] || '').trim();
    if (!raw) { results.push({ ok: false, address: raw }); continue; }
    let hit = null;
    try {
      if (kakaoKey) hit = await geocodeKakao(raw, kakaoKey);
      if (!hit) {
        if (i > 0 && !kakaoKey) await sleep(260);
        hit = await geocodeOsm(raw);
      }
    } catch (e) {}
    if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) {
      results.push({ ok: true, address: raw, lat: hit.lat, lng: hit.lng, exact: Boolean(hit.exact), provider: hit.provider, matched: hit.matched });
    } else {
      results.push({ ok: false, address: raw });
    }
  }

  return jsonRes(200, { ok: true, kakaoEnabled: Boolean(kakaoKey), results });
};
