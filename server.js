const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const UPSTREAM_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 25000;
const HTML_PATH = path.join(__dirname, '..', 'agriguard.html');

app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '12mb' }));

let htmlCache = { mtimeMs: 0, raw: null, gz: null, etag: '' };
function sendAppHtml(req, res) {
  fs.stat(HTML_PATH, (err, st) => {
    if (err) return res.status(404).end('Not found');
    if (htmlCache.mtimeMs !== st.mtimeMs || !htmlCache.raw) {
      const raw = fs.readFileSync(HTML_PATH);
      htmlCache = {
        mtimeMs: st.mtimeMs,
        raw,
        gz: zlib.gzipSync(raw, { level: 6 }),
        etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`
      };
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', htmlCache.etag);
    if (req.headers['if-none-match'] === htmlCache.etag) {
      return res.status(304).end();
    }
    if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      return res.end(htmlCache.gz);
    }
    return res.end(htmlCache.raw);
  });
}

// Lightweight gzip compression for JSON/text responses without extra dependencies
app.use((req, res, next) => {
  const accept = req.headers['accept-encoding'] || '';
  if (!/\bgzip\b/i.test(accept)) return next();
  const origSend = res.send.bind(res);
  res.send = (body) => {
    if (res.headersSent || res.getHeader('Content-Encoding')) return origSend(body);
    const type = String(res.getHeader('Content-Type') || '');
    const isCompressible = !type || /html|json|text|javascript|svg|css/i.test(type);
    const buf = Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body) : null);
    if (!isCompressible || !buf || buf.length < 1024) return origSend(body);
    if (typeof body === 'string' && !type) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
    }
    zlib.gzip(buf, { level: 6 }, (err, compressed) => {
      if (err) return origSend(body);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      origSend(compressed);
    });
    return res;
  };
  next();
});

app.get(['/', '/agriguard.html'], sendAppHtml);
app.use(express.static(path.join(__dirname, '..'), {
  etag: true,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'AgriGuard diagnosis API' }));

// In-memory caches to avoid rebuilding static reference lists and re-calling Gemini for identical images
const refPromptCache = new Map();
const diagnosisCache = new Map();
const thinkingUnsupportedModels = new Set();
const MAX_DIAGNOSIS_CACHE = 32;

function getReferenceLists(crops, diseases) {
  const key = `${crops.length}:${diseases.length}:${crops[0]?.id || ''}:${diseases[0]?.id || ''}`;
  let entry = refPromptCache.get(key);
  if (!entry) {
    entry = {
      cropList: crops.map(c => `${c.id}: ${c.name}`).join('\n'),
      diseaseList: diseases.map(d => `${d.id} | crop=${d.crop} | ${d.name} | type=${d.kind} | signs=${d.summary}`).join('\n'),
      validCropIds: new Set(crops.map(c => c.id)),
      validDiseaseIds: new Set(diseases.map(d => d.id)),
    };
    if (refPromptCache.size > 8) refPromptCache.clear();
    refPromptCache.set(key, entry);
  }
  return entry;
}

function base64ByteLength(b64) {
  const len = b64.length;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.ceil((len * 3) / 4) - pad;
}

async function callGemini(url, payloadBase, allowThinkingControl) {
  const generationConfig = { ...payloadBase.generationConfig };
  if (allowThinkingControl) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ ...payloadBase, generationConfig })
    });
    const result = await upstream.json().catch(() => ({}));
    return { upstream, result };
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/diagnose', async (req, res) => {
  console.log('🔔 /api/diagnose request received');
  console.log('Request body keys:', Object.keys(req.body));
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'put_your_gemini_api_key_here') {
      return res.status(503).json({ error: 'Gemini API key is missing. Add GEMINI_API_KEY to server/.env and restart the server.' });
    }
    const { image, crops, diseases, language } = req.body || {};
    if (typeof image !== 'string' || !image.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Please capture or upload a valid crop image.' });
    }
    const match = image.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) return res.status(400).json({ error: 'Image must be JPEG, PNG or WebP.' });
    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const base64Data = match[2];
    if (base64ByteLength(base64Data) > 8 * 1024 * 1024) {
      return res.status(413).json({ error: 'Image is too large. Please use an image under 8 MB.' });
    }
    if (!Array.isArray(crops) || !Array.isArray(diseases)) {
      return res.status(400).json({ error: 'Crop and disease reference data is missing.' });
    }

    const langName = ({ en: 'English', te: 'Telugu', hi: 'Hindi' })[language] || 'English';
    const cacheKey = crypto.createHash('sha256').update(base64Data).update('|').update(langName).digest('hex');
    const cached = diagnosisCache.get(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const { cropList, diseaseList, validCropIds, validDiseaseIds } = getReferenceLists(crops, diseases);
    const prompt = `You are an agricultural crop-health assistant. Examine the attached crop/leaf photo carefully.
Identify the crop and likely disease/pest from visible evidence. If the image is unclear or no disease is visible, say so in diseaseName/summary and keep confidence low (under 45). Never claim certainty from an unclear image.
Return ONLY one valid JSON object with these keys: cropId, cropName, diseaseId, diseaseName, confidence, summary, treatment, prevention.
Allowed crop IDs and names:\n${cropList}\nKnown disease options (use the closest matching diseaseId when appropriate):\n${diseaseList}
Choose cropId only from the allowed crop IDs; if no crop can be identified, use "other". Choose diseaseId from the list where a reasonable match exists; do not invent IDs. confidence must be an integer 1-99 and reflect visual certainty. Keep summary, treatment and prevention practical and concise in ${langName}. Do not recommend exact pesticide dosages. For chemical treatment, advise following the locally registered product label and consulting an agricultural extension officer; include non-chemical steps when relevant. If the image is not a plant/crop, set confidence below 20 and explain that in summary.`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const payloadBase = {
      contents: [{
        role: 'user', parts: [
          { text: prompt },
          { inline_data: { mime_type: mimeType, data: base64Data } }
        ]
      }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 1024 }
    };

    const tryThinkingOff = !thinkingUnsupportedModels.has(GEMINI_MODEL);
    let { upstream, result } = await callGemini(url, payloadBase, tryThinkingOff);
    if (!upstream.ok && upstream.status === 400 && tryThinkingOff && /thinking/i.test(result?.error?.message || '')) {
      thinkingUnsupportedModels.add(GEMINI_MODEL);
      ({ upstream, result } = await callGemini(url, payloadBase, false));
    }

    if (!upstream.ok) {
      const message = result?.error?.message || `Gemini request failed (${upstream.status}).`;
      console.error('⚠️ Gemini request failed', { status: upstream.status, url, result });
      return res.status(upstream.status === 429 ? 429 : 502).json({ error: message });
    }
    const text = result?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
    if (!text) return res.status(502).json({ error: 'Gemini returned no diagnosis. Please try another clear leaf photo.' });
    let diagnosis;
    try { diagnosis = JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/, '')); }
    catch { return res.status(502).json({ error: 'Could not read the AI response. Please try again.' }); }

    diagnosis.cropId = validCropIds.has(diagnosis.cropId) ? diagnosis.cropId : 'other';
    diagnosis.diseaseId = validDiseaseIds.has(diagnosis.diseaseId) ? diagnosis.diseaseId : '';
    diagnosis.cropName = String(diagnosis.cropName || 'Unknown crop').slice(0, 100);
    diagnosis.diseaseName = String(diagnosis.diseaseName || 'Uncertain diagnosis').slice(0, 160);
    diagnosis.confidence = Math.max(1, Math.min(99, Math.round(Number(diagnosis.confidence) || 35)));
    for (const key of ['summary', 'treatment', 'prevention']) diagnosis[key] = String(diagnosis[key] || '').slice(0, 1800);

    if (diagnosisCache.size >= MAX_DIAGNOSIS_CACHE) {
      diagnosisCache.delete(diagnosisCache.keys().next().value);
    }
    diagnosisCache.set(cacheKey, diagnosis);
    res.json(diagnosis);
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'The AI diagnosis request timed out. Please try again.' });
    }
    console.error('Diagnosis error:', err.message);
    res.status(500).json({ error: 'The diagnosis service encountered an error. Please try again.' });
  }
});

app.get('*', sendAppHtml);
app.listen(PORT, () => console.log(`AgriGuard running at http://localhost:${PORT}`));
