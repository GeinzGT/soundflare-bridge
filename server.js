import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';

const app = express();
app.use(express.json({ limit: '256kb' }));

// ===== Config =====
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || 'SUPER_SECRET_KEY';
const GAME_KEY_DEFAULT = process.env.GAME_KEY || 'ETERNAL_RELAPSE';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || null;
const QUEUE_MAX_AGE_MS = Number(process.env.QUEUE_MAX_AGE_MS || 60 * 60 * 1000); // 1h
const QUEUE_MAX_ITEMS = Number(process.env.QUEUE_MAX_ITEMS || 500);

// ===== Queue (in-memory) =====
// Item shape: { id, gameKey, name, amount, message, ts, cursor }
let QUEUE = [];
let lastCursor = Date.now(); // monotonically increasing

function nowCursor() {
  lastCursor += 1; // monotonic increment (hindari tabrakan)
  return lastCursor;
}

function pushItem(item) {
  QUEUE.push(item);
  // Trim by size
  if (QUEUE.length > QUEUE_MAX_ITEMS) QUEUE = QUEUE.slice(-QUEUE_MAX_ITEMS);
  // Trim by age
  const cutoff = Date.now() - QUEUE_MAX_AGE_MS;
  QUEUE = QUEUE.filter(x => x.ts >= cutoff);
}

function verifySignature(req) {
  if (!WEBHOOK_SECRET) return true; // not enabled
  const sig = req.header('X-Signature');
  if (!sig) return false;
  const raw = JSON.stringify(req.body);
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

// ===== Health =====
app.get('/healthz', (_, res) => res.json({ ok: true, items: QUEUE.length }));

// ===== Webhook dari Saweria =====
app.post('/webhook/saweria', (req, res) => {
  try {
    if (!verifySignature(req)) return res.status(401).send('Invalid signature');

    const p = req.body || {};

    // Normalisasi payload (cover beberapa kemungkinan nama field)
    const name =
      p.donor_name || p.name || p.customer_name || p.username || 'Someone';
    const amount =
      Number(p.amount ?? p.amount_raw ?? p.amount_value ?? 0) || 0;
    const message = String(p.message ?? p.note ?? p.comment ?? '');

    const item = {
      id: p.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      gameKey: p.gameKey || GAME_KEY_DEFAULT,
      name: String(name).slice(0, 40),
      amount,
      message: message.slice(0, 200),
      ts: Date.now(),
      cursor: nowCursor()
    };

    pushItem(item);
    return res.json({ ok: true });
  } catch (e) {
    console.error('[webhook] error:', e);
    return res.status(500).json({ ok: false });
  }
});

// ===== Endpoint yang dipoll Roblox =====
// GET /poll?key=GAME_KEY&cursor=12345
// - Jika cursor tidak diberikan, akan mengirim batch terbaru (max 25)
app.get('/poll', (req, res) => {
  const key = String(req.query.key || '');
  const auth = req.header('x-api-key');
  if (auth !== API_KEY) return res.status(401).send('Unauthorized');

  const cursor = Number(req.query.cursor || 0);

  let items = [];
  if (cursor > 0) {
    // Kirim item dengan cursor lebih besar dari yang terakhir dilihat
    items = QUEUE.filter(x => x.gameKey === key && x.cursor > cursor);
  } else {
    // First time: kirim batch paling akhir biar ga banjir
    items = QUEUE.filter(x => x.gameKey === key).slice(-5);
  }

  // Batas batch aman
  items = items.slice(-25);

  const serverNow = Date.now();
  const nextCursor = items.length ? items[items.length - 1].cursor : cursor || lastCursor;

  return res.json({
    items,         // array item {id, name, amount, message, ts, cursor}
    now: serverNow,
    cursor: nextCursor
  });
});

// ===== (Opsional) Endpoint manual test tanpa Saweria =====
app.post('/test/push', (req, res) => {
  const auth = req.header('x-api-key');
  if (auth !== API_KEY) return res.status(401).send('Unauthorized');

  const p = req.body || {};
  const item = {
    id: p.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    gameKey: p.gameKey || GAME_KEY_DEFAULT,
    name: String(p.name || 'Tester'),
    amount: Number(p.amount || 0) || 0,
    message: String(p.message || 'Hello from /test/push'),
    ts: Date.now(),
    cursor: nowCursor()
  };
  pushItem(item);
  res.json({ ok: true, item });
});

// ===== Start =====
app.listen(PORT, () => {
  console.log(`soundflare bridge listening on :${PORT}`);
});
