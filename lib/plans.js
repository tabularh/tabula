import { verifyMessage } from 'viem';
import { db } from './db.js';

// Plans. Pro is priced in dollars and paid in USDG, or in $TBLA at half the price.
// Holding $TBLA in the linked wallet takes a further discount off either.
// Until TREASURY_ADDRESS and TBLA_ADDRESS are set, payments are off and everyone gets the Pro limits.
const env = process.env;
export const CFG = {
  usd: Number(env.PRO_USD || 8),
  tblaShare: 0.5,
  days: 30,
  tiers: String(env.HOLD_TIERS || '25:10,100:25,500:50').split(',').map((t) => t.split(':').map(Number)).filter(([a, b]) => a > 0 && b > 0).sort((a, b) => a[0] - b[0]),
  rpc: env.ROBINHOOD_RPC || 'https://rpc.mainnet.chain.robinhood.com',
  usdg: (env.USDG_ADDRESS || '0x5fc5360d0400a0fd4f2af552add042d716f1d168').toLowerCase(),
  tbla: (env.TBLA_ADDRESS || '').toLowerCase(),
  treasury: (env.TREASURY_ADDRESS || '').toLowerCase(),
};
export const live = () => Boolean(CFG.tbla && CFG.treasury);

const FREE = { memories: 5000, teammates: 1, links: 3, packs: 3 };
const PRO = { memories: 25000, teammates: 20, links: 50, packs: 50 };
export async function limits(uid) {
  if (!live()) return { ...PRO, plan: 'early' };
  const q = await db();
  const u = (await q('SELECT pro_until FROM users WHERE id = $1', [uid])).rows[0];
  return u?.pro_until && new Date(u.pro_until) > new Date() ? { ...PRO, plan: 'pro' } : { ...FREE, plan: 'free' };
}

// Plain JSON-RPC, so nothing heavier than fetch runs on the server.
async function rpc(method, params) {
  const r = await fetch(CFG.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(6000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const dec = new Map();
async function decimals(token) {
  if (!dec.has(token)) dec.set(token, Number(BigInt(await rpc('eth_call', [{ to: token, data: '0x313ce567' }, 'latest']))));
  return dec.get(token);
}
async function balance(token, who) {
  return BigInt(await rpc('eth_call', [{ to: token, data: '0x70a08231' + pad(who) }, 'latest']));
}
const units = async (token, raw) => Number(raw) / 10 ** (await decimals(token));

// $TBLA price in dollars, from a public DEX index, cached for a minute. TBLA_USD overrides it.
let px = { v: 0, at: 0 };
export async function tblaPrice() {
  if (Number(env.TBLA_USD) > 0) return Number(env.TBLA_USD);
  if (Date.now() - px.at < 60000 && px.v) return px.v;
  try {
    const r = await fetch(`https://api.dexpaprika.com/networks/robinhood/tokens/${CFG.tbla}`, { signal: AbortSignal.timeout(5000) });
    const find = (o) => { if (!o || typeof o !== 'object') return 0; if (Number(o.price_usd) > 0) return Number(o.price_usd); for (const v of Object.values(o)) { const x = find(v); if (x) return x; } return 0; };
    const v = find(await r.json());
    if (v) px = { v, at: Date.now() };
  } catch {}
  return px.v;
}

export const linkMessage = (uid, ts) => `Link this wallet to my Tabula account ${uid.slice(0, 8)}.\nTime: ${ts}`;
export async function linkWallet(uid, { address, signature, ts }) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(address || '') || Math.abs(Date.now() - Number(ts)) > 10 * 60000) return { error: 'That signature has expired. Try again.' };
  const ok = await verifyMessage({ address, message: linkMessage(uid, ts), signature }).catch(() => false);
  if (!ok) return { error: 'The signature does not match that wallet.' };
  const q = await db();
  await q('UPDATE users SET wallet = $1 WHERE id = $2', [address.toLowerCase(), uid]);
  return { wallet: address.toLowerCase() };
}

export async function quote(uid) {
  const q = await db();
  const u = (await q('SELECT wallet, pro_until FROM users WHERE id = $1', [uid])).rows[0] || {};
  const out = { live: live(), usd: CFG.usd, days: CFG.days, wallet: u.wallet || null, pro_until: u.pro_until, tiers: CFG.tiers.map(([usd, pct]) => ({ usd, pct })), treasury: CFG.treasury || null, usdg: CFG.usdg, tbla: CFG.tbla || null, discount: 0, held_usd: 0 };
  const price = live() ? await tblaPrice() : 0;
  if (u.wallet && live() && price) {
    try {
      out.held_usd = Math.round((await units(CFG.tbla, await balance(CFG.tbla, u.wallet))) * price * 100) / 100;
      out.discount = CFG.tiers.filter(([usd]) => out.held_usd >= usd).pop()?.[1] || 0;
    } catch {}
  }
  const base = CFG.usd * (1 - out.discount / 100);
  out.pay_usdg = Math.round(base * 100) / 100;
  out.pay_tbla_usd = Math.round(base * CFG.tblaShare * 100) / 100;
  out.pay_tbla = price ? Math.ceil(out.pay_tbla_usd / price) : null;
  out.price = price || null;
  if (live()) { try { out.usdg_decimals = await decimals(CFG.usdg); out.tbla_decimals = await decimals(CFG.tbla); } catch {} }
  return out;
}

// A payment is a plain token transfer to the treasury from the linked wallet. The server reads the receipt
// itself, so nothing the browser says about the payment is trusted.
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export async function confirm(uid, tx) {
  if (!live()) return { error: 'Payments are not switched on yet.' };
  if (!/^0x[a-fA-F0-9]{64}$/.test(tx || '')) return { error: 'That is not a transaction hash.' };
  const q = await db();
  if ((await q('SELECT 1 FROM payments WHERE tx = $1', [tx.toLowerCase()])).rows.length) return { error: 'That payment has already been used.' };
  const qt = await quote(uid);
  if (!qt.wallet) return { error: 'Link your wallet first.' };
  const rc = await rpc('eth_getTransactionReceipt', [tx]).catch(() => null);
  if (!rc) return { error: 'Not found on Robinhood Chain yet. Wait a few seconds and try again.' };
  if (rc.status !== '0x1') return { error: 'That transaction failed.' };
  const log = rc.logs.find((l) => [CFG.usdg, CFG.tbla].includes(l.address.toLowerCase()) && l.topics[0] === TRANSFER
    && l.topics[1]?.toLowerCase() === '0x' + pad(qt.wallet) && l.topics[2]?.toLowerCase() === '0x' + pad(CFG.treasury));
  if (!log) return { error: 'No payment from your linked wallet to the Tabula treasury in that transaction.' };
  const token = log.address.toLowerCase(), raw = BigInt(log.data), amount = await units(token, raw);
  const usd = token === CFG.usdg ? amount : amount * (qt.price || 0);
  const need = token === CFG.usdg ? qt.pay_usdg : qt.pay_tbla_usd;
  // $TBLA can move between the quote and the payment, so a little slack is allowed.
  if (usd < need * (token === CFG.usdg ? 0.999 : 0.95)) return { error: `That covers $${usd.toFixed(2)} of $${need.toFixed(2)}.` };
  const won = await q('INSERT INTO payments(tx, user_id, token, amount, usd) VALUES($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING tx', [tx.toLowerCase(), uid, token === CFG.usdg ? 'USDG' : 'TBLA', raw.toString(), usd]);
  if (!won.rows.length) return { error: 'That payment has already been used.' };
  const r = await q(`UPDATE users SET pro_until = greatest(coalesce(pro_until, now()), now()) + ($2::int || ' days')::interval WHERE id = $1 RETURNING pro_until`, [uid, CFG.days]);
  return { pro_until: r.rows[0].pro_until, paid: token === CFG.usdg ? 'USDG' : 'TBLA' };
}
