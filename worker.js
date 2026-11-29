/**
 * 台股 V21.9.0 Cloudflare Worker 雙棲高速代理
 * 1) 盤中即時報價與五檔委買賣（證交所 MIS 官方端點）：GET /?ex_ch=tse_t00.tw|otc_o00.tw|tse_2330.tw
 * 2) 全市場 2,143 檔即時真實歷史 K 線代理（日K / 60分K）：GET /kline?sym=2330.TW&tf=60m
 * 3) 連線健康檢查：GET /?ping=1
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }
  });
}

function parseNum(v) {
  const n = parseFloat(String(v || "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseBook(pxStr, volStr) {
  const ps = String(pxStr || "").split("_").filter(Boolean);
  const vs = String(volStr || "").split("_").filter(Boolean);
  const out = [];
  for (let i = 0; i < Math.min(ps.length, vs.length, 5); i++) {
    const p = parseNum(ps[i]), v = Math.round(parseNum(vs[i]));
    if (p > 0 && v > 0) out.push({ p, v });
  }
  return out;
}

async function handleKlineProxy(url) {
  const sym = (url.searchParams.get("sym") || "").trim();
  const tf = (url.searchParams.get("tf") || "1d").trim();
  if (!sym) return jsonResp({ ok: false, error: "missing sym" }, 400);

  const is60m = tf === "60m";
  const range = is60m ? "6mo" : "2y";
  const interval = is60m ? "60m" : "1d";
  const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];

  for (const h of hosts) {
    try {
      const api = `https://${h}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&events=history`;
      const r = await fetch(api, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Accept": "application/json"
        }
      });
      if (!r.ok) continue;
      const data = await r.json();
      const r0 = data?.chart?.result?.[0];
      if (!r0) continue;
      const ts = r0.timestamp || [];
      const q = r0.indicators?.quote?.[0] || {};
      const op = q.open || [], hi = q.high || [], lo = q.low || [], cl = q.close || [], vo = q.volume || [];
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        const c = cl[i];
        if (c == null || !Number.isFinite(c) || c <= 0) continue;
        const o = (op[i] != null && Number.isFinite(op[i])) ? op[i] : c;
        const hh = (hi[i] != null && Number.isFinite(hi[i])) ? hi[i] : Math.max(o, c);
        const ll = (lo[i] != null && Number.isFinite(lo[i])) ? lo[i] : Math.min(o, c);
        const v = Math.round(((vo[i] != null && Number.isFinite(vo[i])) ? vo[i] : 0) / 1000);
        // Convert UTC epoch to Taiwan time (UTC+8)
        const d = new Date((ts[i] + 8 * 3600) * 1000);
        const yyyy = d.getUTCFullYear();
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(d.getUTCDate()).padStart(2, "0");
        const hhStr = String(d.getUTCHours()).padStart(2, "0");
        const miStr = String(d.getUTCMinutes()).padStart(2, "0");
        const tLbl = is60m ? `${mm}-${dd} ${hhStr}:${miStr}` : `${yyyy}-${mm}-${dd}`;
        bars.push({
          t: tLbl,
          o: +o.toFixed(2),
          h: +hh.toFixed(2),
          l: +ll.toFixed(2),
          c: +c.toFixed(2),
          v
        });
      }
      if (bars.length >= 15) {
        return jsonResp({
          ok: true,
          source: "YAHOO_LIVE_KLINE",
          sym,
          tf,
          count: bars.length,
          bars: is60m ? bars.slice(-340) : bars.slice(-260)
        });
      }
    } catch (e) {}
  }
  return jsonResp({ ok: false, error: "kline fetch failed", sym, tf }, 502);
}

async function handleTwseMis(exCh) {
  const misUrl = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0&_=${Date.now()}`;
  const resp = await fetch(misUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Referer": "https://mis.twse.com.tw/stock/fibest.jsp",
      "Accept": "application/json"
    }
  });
  if (!resp.ok) throw new Error("MIS HTTP " + resp.status);
  const data = await resp.json();
  const arr = data?.msgArray || [];
  const quotes = {};

  for (const it of arr) {
    const rawCode = String(it.c || "").trim();
    if (!rawCode) continue;
    const key = rawCode === "t00" ? "TAIEX" : (rawCode === "o00" ? "OTC" : rawCode);
    const y = parseNum(it.y);
    const bids = parseBook(it.b, it.g);
    const asks = parseBook(it.a, it.f);
    let p = parseNum(it.z);
    if (p <= 0 && bids.length) p = bids[0].p;
    if (p <= 0 && asks.length) p = asks[0].p;
    if (p <= 0) p = y;
    if (p <= 0) continue;

    const ch = y > 0 ? +(((p - y) / y) * 100).toFixed(2) : 0;
    const rawD = String(it.d || "");
    const dFmt = rawD.length === 8 ? `${rawD.slice(0, 4)}-${rawD.slice(4, 6)}-${rawD.slice(6, 8)}` : "";
    quotes[key] = {
      p: +p.toFixed(2),
      y: +y.toFixed(2),
      o: +(parseNum(it.o) || p).toFixed(2),
      h: +(parseNum(it.h) || p).toFixed(2),
      l: +(parseNum(it.l) || p).toFixed(2),
      ch,
      v: Math.round(parseNum(it.v)),
      t: String(it.t || ""),
      d: dFmt,
      bids,
      asks
    };
  }
  return jsonResp({ ok: true, source: "TWSE_MIS", version: "V21.9.0", count: Object.keys(quotes).length, quotes });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    if (url.searchParams.get("ping") === "1") {
      return jsonResp({ ok: true, version: "V21.9.0", features: ["twse_mis_quotes", "yahoo_live_kline"], ts: Date.now() });
    }
    if (url.pathname.endsWith("/kline") || url.searchParams.get("action") === "kline") {
      return await handleKlineProxy(url);
    }
    const exCh = url.searchParams.get("ex_ch");
    if (!exCh) return jsonResp({ ok: false, error: "missing ex_ch or /kline" }, 400);
    try {
      return await handleTwseMis(exCh);
    } catch (e) {
      return jsonResp({ ok: false, error: String(e) }, 502);
    }
  }
};
