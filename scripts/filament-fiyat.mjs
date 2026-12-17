#!/usr/bin/env node
// Filament fiyat toplayıcı: mağazaların ürün sayfalarındaki yapısal bilgiden (schema.org Product / Shopify
// ürün akışı) filamentlerin adını, markasını, KDV dahil fiyatını, indirim öncesi fiyatını ve stok durumunu okur.
// Günde bir kez merkezde çalışır (müşterilerin programı mağazalara bağlanmaz); sonuç tek bir JSON dosyasıdır:
// program onu indirir, adı marka / malzeme / renk / ağırlığa kendisi ayırır.
//
//   node scripts/filament-fiyat.mjs --out filament-fiyatlari.json [--prev eski.json] [--only 3dcim,elas] [--max 20]
//
// Nezaket: mağaza başına aynı anda tek istek, istekler arasında bekleme, robots.txt'nin kapattığı yollara gidilmez.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

export const STORES = [
  { id: '3dcim', name: '3Dcim', url: 'https://3dcim.com' },
  { id: 'metatech', name: 'Metatechtr', url: 'https://store.metatechtr.com' },
  { id: 'samm', name: 'Samm Market', url: 'https://market.samm.com' },
  { id: 'print3d', name: 'Print3D', url: 'https://www.print3d.com.tr' },
  { id: 'filamentsan', name: 'Filamentsan', url: 'https://filamentsan.com' },
  { id: 'pusula3d', name: 'Pusula3D', url: 'https://www.pusula3d.com' },
  { id: 'filamentmarketim', name: 'Filament Marketim', url: 'https://www.filamentmarketim.com' },
  { id: 'porima', name: 'Porima', url: 'https://porima3d.com', shopify: true },
  { id: 'filamentvakti', name: 'Filament Vakti', url: 'https://www.filamentvakti.com' },
  { id: 'domirobot', name: 'domiRobot', url: 'https://istanbul.domirobot.com' },
  { id: 'microzey', name: 'Microzey', url: 'https://microzey.com' },
  { id: 'elas', name: 'Elas 3D', url: 'https://elas3d.com' },
  { id: '3dteknomarket', name: '3D Teknomarket', url: 'https://www.3dteknomarket.com', shopify: true },
  { id: 'filetto', name: 'Filetto 3D', url: 'https://filetto3d.com' }
]

const UA = 'Mozilla/5.0 (compatible; AtolyeTakipFiyat/1.0; +https://github.com/okanasar37-blip/atolye-takip-guncelleme)'
const DELAY_MS = 1200
const HISTORY_DAYS = 30
const MATERIAL_RE = /\b(pla|petg|pet-g|abs|asa|tpu|tpe|nylon|pa6|pa12|pa-cf|pc|pva|hips|pp)\b/i
// Aksesuar: adında filament / malzeme geçse de makara olmayanlar
const NOT_SPOOL_RE =
  /\b(kurutucu|dryer|kutu(su)?|box|cutter|kesici|nozul|nozzle|hotend|tabla|plate|levha|tutucu|holder|askı|extruder|ekstruder|yazıcı|yazici|printer|sensör|sensor|fan|kalem|pen|vakum|vacuum|aparat|adaptör|adapter|tüp|tube|ptfe|kit|hub|buffer|makara[- ]?boş|bos-makara|empty[- ]spool|yağ|glue|yapıştırıcı|tutkal|spatula|temizleme|cleaning|ölçü|kumpas)\b/i

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Sayfanın bildirdiği kodlamayla çözer (bazı mağazalar hâlâ ISO-8859-9 / windows-1254 kullanır) */
export function decodeBody(buf, contentType) {
  const head = buf.subarray(0, 4096).toString('latin1')
  const cs = (/charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? '') ?? /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head))?.[1]?.toLowerCase()
  if (cs && !/^utf-?8$/.test(cs)) {
    try {
      return new TextDecoder(cs).decode(buf)
    } catch {
      /* bilinmeyen kodlama: UTF-8 dene */
    }
  }
  return buf.toString('utf8')
}

async function get(url, ms = 25000) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Accept'te application/json olursa bazı altyapılar (T-Soft) sayfa yerine JSON döndürür
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, signal: AbortSignal.timeout(ms), redirect: 'follow' })
      if (r.status === 429 || r.status >= 500) {
        await sleep(5000 * (attempt + 1))
        continue
      }
      return { ok: r.ok, status: r.status, text: r.ok ? decodeBody(Buffer.from(await r.arrayBuffer()), r.headers.get('content-type')) : '' }
    } catch {
      await sleep(2000 * (attempt + 1))
    }
  }
  return { ok: false, status: 0, text: '' }
}

// ---------- robots.txt ----------
export function robotsRules(txt) {
  const rules = []
  let mine = false
  let lastWasAgent = false
  for (const raw of String(txt).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    if (key === 'user-agent') {
      const star = m[2].trim() === '*'
      mine = lastWasAgent ? mine || star : star
      lastWasAgent = true
      continue
    }
    lastWasAgent = false
    if (mine && (key === 'disallow' || key === 'allow') && m[2].trim()) rules.push({ allow: key === 'allow', path: m[2].trim() })
  }
  return rules
}

const ruleRe = (p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'))

/** En uzun eşleşen kural kazanır (Google'ın yorumu) */
export function allowedByRobots(rules, url) {
  const u = new URL(url)
  const path = u.pathname + u.search
  let best = null
  for (const r of rules) {
    if (ruleRe(r.path).test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r
  }
  return !best || best.allow
}

// ---------- ürün sayfası ----------
const num = (v) => {
  if (v === null || v === undefined || v === '') return null
  let s = String(v).replace(/[\s₺]|TL/g, '')
  // "1.027,15" (Türkçe) / "1,027.15" / "1027.15" / "1.500"
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.')
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '')
  else s = s.replace(/,/g, '')
  const n = typeof v === 'number' ? v : Number(s)
  return Number.isFinite(n) && n > 0 ? n : null
}
const round2 = (n) => Math.round(n * 100) / 100

function ldProducts(html) {
  const out = []
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j
    try {
      j = JSON.parse(m[1].trim())
    } catch {
      continue
    }
    const stack = [j]
    while (stack.length) {
      const x = stack.pop()
      if (!x || typeof x !== 'object') continue
      if (Array.isArray(x)) {
        stack.push(...x)
        continue
      }
      if (/(^|\b)Product$/.test(String(x['@type']))) out.push(x)
      if (x['@graph']) stack.push(x['@graph'])
      if (x.hasVariant) stack.push(x.hasVariant)
    }
  }
  return out
}

const decode = (s) =>
  String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()

/** Sayfadaki indirim öncesi fiyat (platforma göre); bulunamazsa null */
export function oldPriceOf(html, price, offer) {
  const specs = [offer?.priceSpecification].flat().filter(Boolean)
  for (const s of specs) if (/Strikethrough|ListPrice/i.test(String(s.priceType ?? ''))) return num(s.price)
  // ikas: varyantın satış ve indirimli fiyatı
  for (const m of html.matchAll(/\{[^{}]{0,400}?"discountPrice":([\d.]+)[^{}]{0,400}?\}/g)) {
    const sell = /"sellPrice":([\d.]+)/.exec(m[0])
    if (sell && Math.abs(Number(m[1]) - price) < 0.02) return num(sell[1])
  }
  // Ticimax: piyasa fiyatı + KDV
  const pf = /"piyasaFiyati":([\d.]+)/.exec(html)
  const pk = /"piyasaFiyatiKDV":([\d.]+)/.exec(html)
  if (pf && Number(pf[1]) > 0) return round2(Number(pf[1]) + (pk ? Number(pk[1]) : 0))
  return null
}

/** Stok: önce yapısal bilgi, yoksa platformun sayfa verisi; bilinmiyorsa null */
export function stockOf(html, offer) {
  const a = String(offer?.availability ?? '')
  if (/InStock|LimitedAvailability|PreOrder|OnlineOnly/i.test(a)) return true
  if (/OutOfStock|SoldOut|Discontinued/i.test(a)) return false
  const t = /"stokAdedi":([\d.]+)/.exec(html)
  if (t) return Number(t[1]) > 0
  const av = /"available\\?":\s*(true|false)/.exec(html)
  if (av) return av[1] === 'true'
  return null
}

export function parseProductPage(html, url) {
  const p = ldProducts(html)[0]
  if (!p) return null
  let offer = p.offers
  if (Array.isArray(offer)) offer = offer[0]
  if (offer?.['@type'] === 'AggregateOffer') offer = { ...offer, price: offer.lowPrice }
  const price = num(offer?.price)
  if (!price) return null
  if (offer?.priceCurrency && offer.priceCurrency !== 'TRY') return null
  let old = oldPriceOf(html, price, offer)
  if (old !== null && (old <= price * 1.01 || old > price * 2)) old = null
  const brand = typeof p.brand === 'string' ? p.brand : (p.brand?.name ?? null)
  return { u: url, n: decode(p.name), b: brand ? decode(brand) : null, p: round2(price), o: old !== null ? round2(old) : null, st: stockOf(html, offer) }
}

/** Ürün adından filament makarası mı (aksesuar değil) */
export function looksLikeSpool(name) {
  return MATERIAL_RE.test(name) && !NOT_SPOOL_RE.test(name)
}

// ---------- ücretsiz kargo sınırı ----------
export function freeShippingOf(html) {
  const text = decode(String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
  const res = [
    /(\d{1,3}(?:[.,]\d{3})+|\d{3,5})(?:[.,]\d{2})?\s*(?:TL|₺)\s*(?:ve\s+)?(?:üzeri|üstü)[^.!]{0,50}?(?:ücretsiz|bedava)\s+kargo/i,
    /(?:ücretsiz|bedava)\s+kargo[^.!]{0,30}?(\d{1,3}(?:[.,]\d{3})+|\d{3,5})(?:[.,]\d{2})?\s*(?:TL|₺)/i
  ]
  for (const re of res) {
    const m = re.exec(text)
    if (m) {
      const n = Number(m[1].replace(/[.,]/g, ''))
      if (n >= 100 && n <= 20000) return n
    }
  }
  return null
}

// ---------- site haritası ----------
const locs = (x) => [...String(x).matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/g)].map((m) => decode(m[1]))

export async function sitemapUrls(base, robotsTxt) {
  const maps = [...robotsTxt.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1])
  if (!maps.length) maps.push(base + '/sitemap.xml')
  const out = new Set()
  const fromProductMaps = new Set()
  const seen = new Set()
  const queue = [...maps]
  while (queue.length && seen.size < 40) {
    const m = queue.shift()
    if (seen.has(m)) continue
    seen.add(m)
    const r = await get(m)
    await sleep(300)
    if (!r.ok) continue
    const productMap = /product|urun/i.test(m)
    for (const l of locs(r.text)) {
      if (/\.xml(\.gz)?(\?|$)/i.test(l)) {
        // Kategori, blog, marka, etiket haritaları atlanır
        if (/blog|categor|kategori|brand|marka|content|icerik|page|sayfa|label|etiket|tag|collection/i.test(l)) continue
        queue.unshift(l)
      } else {
        out.add(l)
        if (productMap) fromProductMaps.add(l)
      }
    }
  }
  // Ürün haritası varsa yalnızca ondakiler (kategori sayfalarına boşuna gidilmez)
  return [...(fromProductMaps.size ? fromProductMaps : out)]
}

/** Adresinden filament olabilecek ürün sayfaları */
export function filamentUrl(u) {
  let path
  try {
    path = decodeURIComponent(new URL(u).pathname).toLowerCase()
  } catch {
    return false
  }
  const slug = path.split('/').filter(Boolean).pop() ?? ''
  const words = slug.split(/[-_.]+/)
  const hasMat = words.some((w) => /^(pla|plus|petg|abs|asa|tpu|tpe|nylon|pa|pc|pva|hips|filament|filamenti|filamentler)$/.test(w))
  if (!hasMat) return false
  return !NOT_SPOOL_RE.test(slug.replace(/[-_]+/g, ' '))
}

// ---------- mağaza ----------
async function scrapeShopify(store, log) {
  const items = []
  for (let page = 1; page <= 20; page++) {
    const r = await get(`${store.url}/products.json?limit=250&page=${page}`)
    await sleep(DELAY_MS)
    if (!r.ok) break
    let j
    try {
      j = JSON.parse(r.text)
    } catch {
      break
    }
    const products = j.products ?? []
    if (!products.length) break
    for (const pr of products) {
      const title = decode(pr.title)
      if (!looksLikeSpool(`${title} ${pr.product_type ?? ''}`) && !/filament/i.test(title)) continue
      if (NOT_SPOOL_RE.test(title)) continue
      for (const v of pr.variants ?? []) {
        const price = num(v.price)
        if (!price) continue
        let old = num(v.compare_at_price)
        if (old !== null && (old <= price * 1.01 || old > price * 2)) old = null
        const vt = decode(v.title)
        items.push({
          // variant numarası her zaman: program bununla sepete ekli link kurar (/cart/numara:adet)
          u: `${store.url}/products/${pr.handle}?variant=${v.id}`,
          n: vt && vt !== 'Default Title' ? `${title} ${vt}` : title,
          b: pr.vendor ? decode(pr.vendor) : null,
          p: round2(price),
          o: old !== null ? round2(old) : null,
          st: v.available === true ? true : v.available === false ? false : null
        })
      }
    }
  }
  log(`${store.id}: ${items.length} varyant`)
  return items
}

async function scrapeSitemapStore(store, robotsRulesList, robotsTxt, max, log) {
  const urls = (await sitemapUrls(store.url, robotsTxt)).filter((u) => filamentUrl(u) && allowedByRobots(robotsRulesList, u))
  log(`${store.id}: ${urls.length} aday sayfa`)
  const items = []
  let failed = 0
  const again = []
  const take = (r, u) => {
    const it = parseProductPage(r.text, u)
    if (it && looksLikeSpool(it.n)) items.push(it)
  }
  for (const u of urls.slice(0, max)) {
    const r = await get(u)
    await sleep(DELAY_MS)
    if (r.ok) take(r, u)
    // kaldırılmış ürün (404/410) tekrar denenmez; yoğunluk ya da bağlantı hatası sonda bir kez daha
    else if (r.status !== 404 && r.status !== 410) again.push(u)
    else failed++
  }
  if (again.length) {
    log(`${store.id}: ${again.length} sayfa yavaşça yeniden deneniyor`)
    await sleep(30_000)
    for (const u of again) {
      const r = await get(u)
      await sleep(DELAY_MS * 3)
      if (r.ok) take(r, u)
      else failed++
    }
  }
  log(`${store.id}: ${items.length} ürün (${failed} sayfa alınamadı)`)
  return items
}

async function scrapeStore(store, max, log) {
  const started = Date.now()
  const home = await get(store.url)
  const robotsTxt = (await get(store.url + '/robots.txt')).text
  const rules = robotsRules(robotsTxt)
  const items = store.shopify ? await scrapeShopify(store, log) : await scrapeSitemapStore(store, rules, robotsTxt, max, log)
  return { store, items, freeShip: home.ok ? freeShippingOf(home.text) : null, seconds: Math.round((Date.now() - started) / 1000) }
}

// ---------- geçmiş ----------
const dayOf = (iso) => String(iso).slice(0, 10)
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000)

/**
 * Bugünkü fiyatları önceki dosyanın geçmişine ekler: h = son 30 günün fiyatı (eski → yeni, bilinmeyen gün null).
 * x = 1: fiyat bir günde yarıdan fazla değişti (okuma hatası olabilir; program ertesi güne kadar göstermez).
 */
export function withHistory(items, prev, nowIso) {
  const today = dayOf(nowIso)
  const prevDay = prev?.generatedAt ? dayOf(prev.generatedAt) : null
  const gap = prevDay ? Math.max(0, daysBetween(prevDay, today)) : 0
  const old = new Map((prev?.items ?? []).map((i) => [`${i.s}|${i.u}`, i]))
  return items.map((it) => {
    // eski listelerde tek seçenekli Shopify ürünlerinin adresinde ?variant= yoktu: geçmiş kaybolmasın
    const before = old.get(`${it.s}|${it.u}`) ?? old.get(`${it.s}|${it.u.replace(/\?variant=\d+$/, '')}`)
    let h = Array.isArray(before?.h) ? before.h.slice() : []
    if (before && gap === 0) h.pop()
    else for (let i = 1; i < gap; i++) h.push(null)
    const last = [...h].reverse().find((x) => typeof x === 'number') ?? null
    h.push(it.st === false ? null : it.p)
    h = h.slice(-HISTORY_DAYS)
    const out = { ...it, h, f: before?.f ?? today }
    if (last && it.st !== false && Math.abs(it.p - last) / last > 0.5) out.x = 1
    return out
  })
}

// ---------- çalıştır ----------
async function main() {
  const args = process.argv.slice(2)
  const arg = (k) => {
    const i = args.indexOf(k)
    return i >= 0 ? args[i + 1] : null
  }
  const outFile = arg('--out') ?? 'filament-fiyatlari.json'
  const prevFile = arg('--prev') ?? outFile
  const only = arg('--only')?.split(',')
  const max = Number(arg('--max') ?? 5000)
  const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`)
  const prev = existsSync(prevFile) ? JSON.parse(readFileSync(prevFile, 'utf8')) : null
  const stores = STORES.filter((s) => !only || only.includes(s.id))
  // Mağazalar aynı anda, her mağazanın içinde sırayla
  const results = await Promise.all(
    stores.map((s) =>
      scrapeStore(s, max, log).catch((e) => {
        log(`${s.id}: HATA ${e?.message ?? e}`)
        return { store: s, items: [], freeShip: null, seconds: 0, error: true }
      })
    )
  )
  const nowIso = new Date().toISOString()
  const items = []
  const storesOut = []
  for (const r of results) {
    const seen = new Set()
    let list = r.items.filter((i) => !seen.has(i.u) && seen.add(i.u)).map((i) => ({ s: r.store.id, ...i }))
    // Mağaza bu sefer okunamadıysa (site değişti, kapalı) önceki günün kaydı bir gün daha kalır
    const prevStore = prev?.stores?.find((x) => x.id === r.store.id)
    const stale = list.length === 0 && prevStore && prev.items.some((i) => i.s === r.store.id)
    if (stale) list = prev.items.filter((i) => i.s === r.store.id && prevStore.stale !== true).map(({ h: _h, f: _f, x: _x, ...rest }) => rest)
    items.push(...list)
    storesOut.push({
      id: r.store.id,
      name: r.store.name,
      url: r.store.url,
      freeShipping: r.freeShip ?? prevStore?.freeShipping ?? null,
      // Shopify: ürünler tek linkle sepete eklenebilir
      cart: r.store.shopify ? 'shopify' : null,
      count: list.length,
      inStock: list.filter((i) => i.st !== false).length,
      updatedAt: stale ? prevStore.updatedAt : nowIso,
      stale: !!stale
    })
  }
  const out = { version: 1, generatedAt: nowIso, stores: storesOut, items: withHistory(items, prev, nowIso) }
  writeFileSync(outFile, JSON.stringify(out))
  log(`Bitti: ${items.length} ürün, ${storesOut.filter((s) => !s.stale && s.count).length}/${storesOut.length} mağaza → ${outFile}`)
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/').replace(/^\//, '')}`) await main()
