/* Maju Jaya Tani: penyimpanan bersama (katalog, pengaturan, logo, pesanan).
   Berjalan sebagai Vercel Serverless Function di /api/store dan memakai Upstash Redis lewat REST.
   Variabel lingkungan diisi otomatis saat database Upstash dihubungkan ke proyek Vercel. */
const crypto = require('crypto');

/* Nama variabel bisa berawalan (mis. STORAGE_KV_REST_API_URL) tergantung pengaturan saat database dibuat.
   Karena itu dicari berdasarkan akhiran namanya. Token read-only sengaja dilewati. */
function findEnv(re) {
  const names = Object.keys(process.env).filter(function (k) { return re.test(k) && !/READ_ONLY/.test(k) && process.env[k]; });
  names.sort(function (a, b) { return a.length - b.length; });
  return names.length ? { name: names[0], value: process.env[names[0]] } : null;
}
function conn() {
  const u = findEnv(/(KV_REST_API_URL|UPSTASH_REDIS_REST_URL|REDIS_REST_URL)$/);
  const t = findEnv(/(KV_REST_API_TOKEN|UPSTASH_REDIS_REST_TOKEN|REDIS_REST_TOKEN)$/);
  return { url: u && u.value, token: t && t.value, urlName: u && u.name, tokenName: t && t.name };
}

const K = {
  products: 'mjt:products',
  settings: 'mjt:settings',
  logo: 'mjt:logo',
  pin: 'mjt:pin',
  orders: 'mjt:orders',
  photo: function (id) { return 'mjt:photo:' + id; }
};

const CATS = ['cabai', 'buah', 'daun'];
const STAT = ['ready', 'preorder', 'habis'];
const UNITS = ['batang', 'tray', 'paket'];
const ORDER_STAT = ['draft', 'diproses', 'selesai', 'batal'];
const IMG = /^data:image\/(png|jpe?g|webp|gif);base64,/;

async function redis(cmd) {
  const c = conn();
  const r = await fetch(c.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + c.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error || 'redis error');
  return j.result;
}

const str = function (v, n) { return String(v == null ? '' : v).slice(0, n); };
const int = function (v, d) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
const pos = function (v, d) { const n = parseFloat(v); return n > 0 && n < 100000 ? n : d; };
const safeId = function (v, n) { return str(v, n).replace(/[^A-Za-z0-9_-]/g, ''); };
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function cleanProduct(p) {
  if (!p || typeof p !== 'object') return null;
  const id = safeId(p.id, 60);
  if (!id) return null;
  const photo = typeof p.photo === 'string' && IMG.test(p.photo) && p.photo.length <= 450000 ? p.photo : '';
  return {
    id: id, name: str(p.name, 80), variant: str(p.variant, 80),
    cat: CATS.indexOf(p.cat) >= 0 ? p.cat : 'cabai',
    unit: UNITS.indexOf(p.unit) >= 0 ? p.unit : 'batang',
    pack: int(p.pack, null) || null, price: int(p.price, 0), hss: int(p.hss, null), stock: int(p.stock, null),
    status: STAT.indexOf(p.status) >= 0 ? p.status : 'ready', desc: str(p.desc, 300), photo: photo
  };
}

function cleanSettings(s) {
  s = s && typeof s === 'object' ? s : {};
  const zones = (Array.isArray(s.zones) ? s.zones : []).slice(0, 30).map(function (z, i) {
    z = z || {};
    return { id: safeId(z.id, 40) || ('z' + i), name: str(z.name, 80), fee: int(z.fee, 0) };
  });
  return {
    waNumber: str(s.waNumber, 30), pickupName: str(s.pickupName, 100), pickupAddress: str(s.pickupAddress, 300),
    pickupHours: str(s.pickupHours, 100), zones: zones,
    sulamDefault: [0, 5, 10].indexOf(+s.sulamDefault) >= 0 ? +s.sulamDefault : 10,
    bata: pos(s.bata, 14), tumbak: pos(s.tumbak, 14), showWordmark: s.showWordmark !== false
  };
}

async function readPublic() {
  const got = await Promise.all([redis(['GET', K.products]), redis(['GET', K.settings]), redis(['GET', K.logo])]);
  if (!got[0]) return { initialized: false };
  const products = JSON.parse(got[0]);
  let photos = [];
  if (products.length) photos = await redis(['MGET'].concat(products.map(function (p) { return K.photo(p.id); })));
  products.forEach(function (p, i) { p.photo = (photos && photos[i]) || ''; });
  return { initialized: true, products: products, settings: got[1] ? JSON.parse(got[1]) : null, logo: got[2] || null };
}

async function pinOk(pin) {
  if (typeof pin !== 'string' || !pin) return false;
  const stored = (await redis(['GET', K.pin])) || process.env.ADMIN_PIN || '1234';
  const a = crypto.createHash('sha256').update(pin).digest();
  const b = crypto.createHash('sha256').update(String(stored)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function deny(res) {
  await sleep(400);
  return res.status(401).json({ error: 'PIN salah' });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const c = conn();
  if (req.method === 'GET' && req.query && req.query.diag) {
    return res.status(200).json({ api: 'ok', url: c.urlName || null, token: c.tokenName || null, ready: !!(c.url && c.token) });
  }
  if (!c.url || !c.token) return res.status(503).json({ error: 'Database belum terhubung' });
  try {
    if (req.method === 'GET') return res.status(200).json(await readPublic());
    if (req.method !== 'POST') return res.status(405).json({ error: 'Metode tidak didukung' });

    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
    if (!b || typeof b !== 'object') return res.status(400).json({ error: 'Data tidak valid' });

    switch (b.action) {
      case 'login': {
        if (!(await pinOk(b.pin))) return deny(res);
        const exists = await redis(['EXISTS', K.products]);
        return res.status(200).json({ ok: true, initialized: !!exists });
      }

      case 'save': {
        if (!(await pinOk(b.pin))) return deny(res);
        if (!Array.isArray(b.products) || b.products.length > 200) return res.status(400).json({ error: 'Daftar produk tidak valid' });
        const products = b.products.map(cleanProduct).filter(Boolean);
        let logoOp = null;
        if (b.logo === null || b.logo === '') logoOp = ['DEL', K.logo];
        else if (typeof b.logo === 'string') {
          if (!IMG.test(b.logo)) return res.status(400).json({ error: 'Format logo tidak dikenali' });
          if (b.logo.length > 900000) return res.status(400).json({ error: 'Logo terlalu besar, pakai gambar yang lebih kecil' });
          logoOp = ['SET', K.logo, b.logo];
        }
        const oldRaw = await redis(['GET', K.products]);
        const oldIds = oldRaw ? JSON.parse(oldRaw).map(function (p) { return p.id; }) : [];
        const ops = [];
        products.forEach(function (p) {
          ops.push(p.photo ? redis(['SET', K.photo(p.id), p.photo]) : redis(['DEL', K.photo(p.id)]));
        });
        oldIds.forEach(function (id) {
          if (!products.some(function (p) { return p.id === id; })) ops.push(redis(['DEL', K.photo(id)]));
        });
        const slim = products.map(function (p) { const c = Object.assign({}, p); delete c.photo; return c; });
        ops.push(redis(['SET', K.products, JSON.stringify(slim)]));
        ops.push(redis(['SET', K.settings, JSON.stringify(cleanSettings(b.settings))]));
        if (logoOp) ops.push(redis(logoOp));
        await Promise.all(ops);
        return res.status(200).json({ ok: true });
      }

      case 'setpin': {
        if (!(await pinOk(b.pin))) return deny(res);
        if (typeof b.newPin !== 'string' || !/^\d{4,8}$/.test(b.newPin)) return res.status(400).json({ error: 'PIN harus 4 sampai 8 angka' });
        await redis(['SET', K.pin, b.newPin]);
        return res.status(200).json({ ok: true });
      }

      case 'order': {
        const o = b.order && typeof b.order === 'object' ? b.order : {};
        const id = str(o.id, 30);
        if (!/^MJT-\d{6}-[A-Z0-9]{3,6}$/.test(id)) return res.status(400).json({ error: 'Nomor pesanan tidak valid' });
        const items = (Array.isArray(o.items) ? o.items : []).slice(0, 60).map(function (i) {
          i = i || {};
          return { id: str(i.id, 60), name: str(i.name, 80), variant: str(i.variant, 80), unit: str(i.unit, 20), qty: int(i.qty, 0), price: int(i.price, 0), status: STAT.indexOf(i.status) >= 0 ? i.status : 'ready' };
        }).filter(function (i) { return i.qty > 0; });
        if (!items.length) return res.status(400).json({ error: 'Pesanan kosong' });
        const existingRaw = await redis(['HGET', K.orders, id]);
        if (!existingRaw) {
          const n = await redis(['HLEN', K.orders]);
          if (n >= 1000) return res.status(429).json({ error: 'Penyimpanan pesanan penuh' });
        }
        const existing = existingRaw ? JSON.parse(existingRaw) : null;
        const c = o.customer || {}, d = o.delivery || {};
        const order = {
          id: id,
          createdAt: existing ? existing.createdAt : new Date().toISOString(),
          status: existing ? existing.status : 'draft',
          customer: { name: str(c.name, 80), phone: str(c.phone, 30), address: str(c.address, 300), note: str(c.note, 500) },
          delivery: { method: d.method === 'deliver' ? 'deliver' : 'pickup', zone: d.zone ? str(d.zone, 80) : null, fee: int(d.fee, 0) },
          items: items, subtotal: int(o.subtotal, 0), total: int(o.total, 0)
        };
        await redis(['HSET', K.orders, id, JSON.stringify(order)]);
        return res.status(200).json({ ok: true });
      }

      case 'orders': {
        if (!(await pinOk(b.pin))) return deny(res);
        const raw = await redis(['HGETALL', K.orders]);
        let vals = [];
        if (Array.isArray(raw)) { for (let i = 1; i < raw.length; i += 2) vals.push(raw[i]); }
        else if (raw && typeof raw === 'object') vals = Object.keys(raw).map(function (k) { return raw[k]; });
        const out = [];
        vals.forEach(function (v) { try { out.push(typeof v === 'string' ? JSON.parse(v) : v); } catch (e) { /* lewati data rusak */ } });
        out.sort(function (x, y) { return String(y.createdAt || '').localeCompare(String(x.createdAt || '')); });
        return res.status(200).json({ ok: true, orders: out.slice(0, 300) });
      }

      case 'order-status': {
        if (!(await pinOk(b.pin))) return deny(res);
        const id = str(b.id, 30);
        if (ORDER_STAT.indexOf(b.status) < 0) return res.status(400).json({ error: 'Status tidak valid' });
        const raw = await redis(['HGET', K.orders, id]);
        if (!raw) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        const o = JSON.parse(raw); o.status = b.status;
        await redis(['HSET', K.orders, id, JSON.stringify(o)]);
        return res.status(200).json({ ok: true });
      }

      case 'order-del': {
        if (!(await pinOk(b.pin))) return deny(res);
        await redis(['HDEL', K.orders, str(b.id, 30)]);
        return res.status(200).json({ ok: true });
      }

      default:
        return res.status(400).json({ error: 'Perintah tidak dikenali' });
    }
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Terjadi kesalahan di server' });
  }
};
