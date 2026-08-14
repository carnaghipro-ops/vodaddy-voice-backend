/**
 * TheVODaddy.com — Voice Sample & Checkout API
 * ------------------------------------------------
 * Generates a preview voiceover with your cloned ElevenLabs voice,
 * takes payment via PayPal, then generates the final high-quality file.
 *
 * This must run on a real server (Render, Railway, Fly.io, a VPS, etc.)
 * — NOT inside Wix — because it holds secret API keys that can never
 * be exposed to the browser.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json({ limit: '1mb' }));

// ALLOWED_ORIGIN can be a comma-separated list — Wix serves the widget's
// iframe from its own storage domain (e.g. https://www-thevodaddy-com.filesusr.com),
// which is different from your main site domain, so both need to be allowed.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || '*')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: ALLOWED_ORIGINS.includes('*') ? '*' : ALLOWED_ORIGINS,
  })
);

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID;
const PRICE_USD = process.env.PRICE_USD || '25.00';

const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET;
const PAYPAL_API_BASE =
  process.env.PAYPAL_ENV === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';

const WORD_LIMIT = 150;

// --- Session store -----------------------------------------------------
// Holds the script text between "generate sample" and "pay & download"
// so we never trust the browser to resend the text at checkout time.
// This is in-memory and fine for getting started; swap for Redis/a DB
// once you have real traffic (a server restart clears it).
const sessions = new Map();

setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000; // 1 hour
  for (const [id, s] of sessions) {
    if (s.createdAt < cutoff) sessions.delete(id);
  }
}, 10 * 60 * 1000);

function countWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

async function synthesize(text, { highQuality }) {
  const outputFormat = highQuality ? 'mp3_44100_192' : 'mp3_44100_96';
  const resp = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}?output_format=${outputFormat}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_multilingual_v2',
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    }
  );
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`ElevenLabs error ${resp.status}: ${errText}`);
  }
  const arrayBuffer = await resp.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function getPayPalAccessToken() {
  const resp = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization:
        'Basic ' +
        Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`PayPal auth error: ${JSON.stringify(data)}`);
  return data.access_token;
}

// --- 1. Generate a preview sample --------------------------------------
app.post('/api/voice-sample', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Script text is required.' });
    }
    const words = countWords(text);
    if (words > WORD_LIMIT) {
      return res
        .status(400)
        .json({ error: `Script must be ${WORD_LIMIT} words or fewer (yours is ${words}).` });
    }

    const audioBuffer = await synthesize(text, { highQuality: false });

    const sessionId = uuidv4();
    sessions.set(sessionId, { text, createdAt: Date.now(), paid: false });

    res.json({
      sessionId,
      price: PRICE_USD,
      audio: audioBuffer.toString('base64'),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not generate your sample. Please try again.' });
  }
});

// --- 2. Create a PayPal order for the full download --------------------
app.post('/api/paypal/create-order', async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessions.has(sessionId)) {
      return res.status(404).json({ error: 'Your session expired — please generate a new sample.' });
    }

    const accessToken = await getPayPalAccessToken();
    const orderResp = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: sessionId,
            description: 'Custom voiceover — TheVODaddy.com',
            amount: { currency_code: 'USD', value: PRICE_USD },
          },
        ],
      }),
    });
    const orderData = await orderResp.json();
    if (!orderResp.ok) throw new Error(JSON.stringify(orderData));
    res.json({ orderId: orderData.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// --- 3. Capture payment, then generate the full-quality file -----------
app.post('/api/paypal/capture-order', async (req, res) => {
  try {
    const { orderId, sessionId } = req.body;
    const session = sessions.get(sessionId);
    if (!session) {
      return res.status(404).json({ error: 'Your session expired — please generate a new sample.' });
    }

    const accessToken = await getPayPalAccessToken();
    const captureResp = await fetch(
      `${PAYPAL_API_BASE}/v2/checkout/orders/${orderId}/capture`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );
    const captureData = await captureResp.json();

    if (captureData.status !== 'COMPLETED') {
      return res.status(402).json({ error: 'Payment was not completed.' });
    }

    session.paid = true;
    const fullAudio = await synthesize(session.text, { highQuality: true });

    res.json({ audio: fullAudio.toString('base64') });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error:
        'Payment succeeded but the file could not be generated. Please contact support with your order ID.',
    });
  }
});

app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => console.log(`TheVODaddy voice service running on port ${PORT}`));
