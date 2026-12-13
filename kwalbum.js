'use strict';
/**
 * kwalbum.js —— 酷我 albuminfo 直连（v1.7.65 新增）
 *
 * 用途（两条，都是**精确单请求**，不对上游大批量扫描，符合风控红线）：
 *   ① probe(albumId)：rn=1 探针，~120ms 拿到整本精确总集数 songnum / 封面 / 播音 / 简介
 *      —— 治「在线搜索显示集数不准」（上游无集数字段，原来只能拿聚簇条数当集数）。
 *   ② page(albumId, ep, size)：只拉目标那 1 页（默认 50 集），~200ms
 *      —— 治「点开一本生书冷查 15~24s」（原来是 lxSearchAll 'all' 单发全量翻页）。
 *
 * ★★ 酷我 albuminfo 的两个反直觉事实（实测 遮天 53327518，2026-11-29）：
 *   · 是**倒序**（最新集在前），且开头夹若干宣传/感言花絮（这本是 8 条，ep 解析不出）。
 *   · songnum 把花絮也算进去了（3374），真实最大集号是 3366。
 *   ⇒ 物理页 pn 与集号 ep 的映射是 **pn = floor((songnum - ep) / rn)**，
 *     不是网友代码里的 pn = ep/size。实测 ep=3325 → pn=0（pn=0 最后一条正是第3325集），
 *     pn=1(rn=10) → 3364~3355 集，公式逐条吻合。
 *   ⇒ 集号一律从标题用「第N集」解析（不靠 seq 推算），花絮行 ep=0 由调用方过滤。
 *
 * 三重保险（任何一步不成立都安全回落，绝不把错集表交给设备）：
 *   1. 按倒序公式拉目标页 → 用标题解析出的 ep 校验是否覆盖目标集号；
 *   2. 不覆盖 → 再按正序公式 floor((ep-1)/rn) 试一次（不同专辑排序可能相反）；
 *   3. 仍不覆盖 → 返回 ok:false，让 server.js 回落原有 lxSearchAll 全量路径。
 *   最多 2 次精确单页请求；probe 另有 6h 内存缓存 + inflight 单飞。
 */
const KW_TIMEOUT = 8000;
const PROBE_TTL = 21600000;          // 专辑摘要 6h
const probeCache = new Map();        // albumId -> { t, v }
const probeInflight = new Map();     // albumId -> Promise
let lastReqAt = 0;
const GAP_MS = 55;                   // 拟人间隔，防风控

/** 把酷我的单引号 JSON 转成合法 JSON 再 parse（不用 eval，避免上游数据注入） */
function parseKuwo(txt) {
  let out = '', i = 0;
  const s = String(txt || '');
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      i++;
      let str = '';
      while (i < s.length) {
        if (s[i] === '\\') {
          const n = s[i + 1] || '';
          const map = { "'": "'", 'n': '\\n', 't': '\\t', 'r': '\\r',
                        '\\': '\\\\', '"': '\\"' };
          str += (n in map) ? map[n] : (s[i] + n);
          i += 2; continue;
        }
        if (s[i] === "'") break;
        if (s[i] === '"') { str += '\\"'; i++; continue; }
        if (s.charCodeAt(i) < 0x20) { str += '\\n'; i++; continue; }
        str += s[i]; i++;
      }
      i++;
      out += '"' + str + '"';
    } else { out += c; i++; }
  }
  return JSON.parse(out);
}

function dec(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

/** 从标题里抠集号：「遮天 第3325集 一个轮回1」→ 3325 */
function epOf(title) {
  const t = dec(title);
  let m = t.match(/第\s*(\d{1,6})\s*[集回话章讲期]/);
  if (m) return parseInt(m[1], 10) || 0;
  /* ★ v1.7.68：上游有些集**漏了单位字**（实测《遮天广播剧》第0039 集标题写成
     「第0039 阿猫阿狗」）⇒ 前两条正则全落空、ep=0，那一集永远不出现在集表里。
     「第+数字」本身就是很强的前缀信号，放在后面当兜底。 */
  m = t.match(/第\s*(\d{1,6})(?!\d)/);
  if (m) return parseInt(m[1], 10) || 0;
  m = t.match(/(?:^|[\s_丨|·\-])(\d{2,4})(?:\s*集|[\s_.\-]|$)/);
  return m ? (parseInt(m[1], 10) || 0) : 0;
}

function durFmt(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '';
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

async function polite() {
  const wait = GAP_MS - (Date.now() - lastReqAt);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastReqAt = Date.now();
}

/** 直连一次 albuminfo；pn 从 0 起，rn 1~100 */
async function raw(albumId, pn, rn) {
  await polite();
  const url = 'http://search.kuwo.cn/r.s?stype=albuminfo&albumid=' + encodeURIComponent(albumId)
    + '&pn=' + pn + '&rn=' + rn
    + '&ft=music&rformat=json&encoding=utf8&show_copyright_off=1&alflac=1&vipver=1';
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(KW_TIMEOUT),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return parseKuwo(await r.text());
}

/** 把 musiclist 映射成 /api/ab/episodes 的 full.list 行 */
function rows(d, pn, rn) {
  const ml = Array.isArray(d && d.musiclist) ? d.musiclist : [];
  const out = [];
  for (let i = 0; i < ml.length; i++) {
    const m = ml[i] || {};
    const rid = String(m.id || m.musicrid || m.MUSICRID || '').replace(/^MUSIC_/i, '');
    if (!rid) continue;
    const title = dec(m.name || m.SONGNAME || '');
    out.push({
      ep: epOf(title), seq: pn * rn + i + 1, title,
      rid, source: 'kw', artist: dec(m.artist || ''),
      duration: durFmt(m.duration),
    });
  }
  return out;
}

/** ① rn=1 探针：精确总集数 + 元信息（6h 缓存 + 单飞） */
async function probe(albumId) {
  const id = String(albumId || '').trim().replace(/^\w+\|/, '');
  if (!/^\d+$/.test(id)) return null;
  const hit = probeCache.get(id);
  if (hit && Date.now() - hit.t < PROBE_TTL) return hit.v;
  if (probeInflight.has(id)) return probeInflight.get(id);
  const p = (async () => {
    try {
      /* ★ v1.7.66：rn=1 探针偶发超时/空响应（实测 25541453 第一次 null、隔 250ms 再来就成功），
         一次失败就放弃会让 logicPage 判 probe-failed ⇒ 整本集表退回 15s 全量路径甚至 404。
         这里补一次重试，仍失败才返回 null（保持「绝不阻塞主链路」的原有约定）。 */
      let d = null;
      for (let attempt = 0; attempt < 2 && !d; attempt++) {
        try {
          d = await raw(id, 0, 1);
        } catch (e) {
          if (attempt === 1) throw e;
          await new Promise(r => setTimeout(r, 250));
        }
      }
      const rowsN = Number(d && (d.songnum || d.total)) || 0;
      if (!rowsN) return null;
      /* ★ v1.7.68 探针顺手读「最新一行」的集号：rn=1 回的是倒序第一行（最新集），
         标题里的集号就是全本**真实最大集号**，零额外请求。
         · 正常书 maxEp 略小于行数（songnum 把开头若干宣传/感言花絮也算进去了，
           如遮天 3374 行 / 最大 3366 集；遮天广播剧 4115 行 / 4114 集）；
         · maxEp > 行数 说明 songnum 只是「已上架集数」或字段滞后 ⇒ 真实集号已经超出，
           原来拿 songnum 当分页硬上限，这些集永远拉不到（用户报的「探针范围外的集不拉取」）。
         只信合理区间（1.5 倍 / +60），防某条「预告：第9999集」把总页数撑爆。 */
      const firstRow = (Array.isArray(d && d.musiclist) && d.musiclist[0]) || null;
      const maxEp = firstRow ? epOf(firstRow.name || firstRow.SONGNAME || firstRow.songname || '') : 0;
      /* 分页口径：maxEp 与行数**接近**（≥90%）时以 maxEp 为准 ——
         既治「songnum 截断/滞后、真实集号更高」（都市极品医神 10000 行 / 集号 10187），
         也顺手去掉末尾那些「集号不存在」的幽灵页（遮天广播剧 4115 行 / 最大集号 4114）。
         差得远则说明这本根本不是按集号排的（章节目录书 1146 行只到第 70 章），保留行数。 */
      let total = rowsN;
      if (maxEp > 0 && maxEp <= Math.max(rowsN * 1.5, rowsN + 60) && maxEp >= rowsN * 0.9) {
        total = maxEp;
      }
      if (total !== rowsN) {
        console.log('[kwalbum] 探针校正集数 ' + id + '：songnum ' + rowsN
          + ' 最新集号 ' + maxEp + ' ⇒ 按 ' + total + ' 集分页');
      }
      const v = {
        albumId: id, total, rows: rowsN, maxEp,
        book: dec(d && (d.name || d.album || '')),
        narrator: dec(d && d.artist || ''),
        cover: String(d && (d.hts_img || d.img) || '').trim(),
        desc: dec(d && d.info || '').slice(0, 360),
        ts: Date.now(),
      };
      probeCache.set(id, { t: Date.now(), v });
      if (probeCache.size > 500) probeCache.delete(probeCache.keys().next().value);
      return v;
    } catch (e) {
      return hit ? hit.v : null;         // 探针失败保留旧值，绝不阻塞主链路
    } finally {
      probeInflight.delete(id);
    }
  })();
  probeInflight.set(id, p);
  return p;
}

/** ★ v1.7.68 把实测到的真实集数写回探针缓存（只增不减）：
 *  下一页、骨架接口、搜索结果集数立刻用上校正后的值，不必等 6h TTL 过期。 */
function bumpTotal(id, t) {
  const hit = probeCache.get(id);
  if (!hit || !hit.v) return;
  const n = Number(t) || 0;
  if (n > (Number(hit.v.total) || 0)) {
    hit.v.total = n;
    hit.v.rows = Math.max(Number(hit.v.rows) || 0, n);
    hit.v.fixed = (Number(hit.v.fixed) || 0) + 1;
  }
}

/** ② 单页直拉：只取覆盖目标 ep 的那一页 */
async function page(albumId, ep, size = 50) {
  const id = String(albumId || '').trim().replace(/^\w+\|/, '');
  if (!/^\d+$/.test(id) || !(ep > 0)) return { ok: false, reason: 'bad-args' };
  const rn = Math.max(1, Math.min(100, Number(size) || 50));
  let meta = await probe(id);
  if (!meta) return { ok: false, reason: 'probe-failed' };
  const total = meta.total;
  /* ★ v1.7.68：物理页映射用的是**上游行数**（songnum），不是校正后的集号总数。
     两者在「集号超出已上架集数」的书上不相等，混用会把目标页算偏。 */
  const rowsN = Math.max(Number(meta.rows) || 0, total);

  // 候选物理页：倒序公式优先，正序公式兜底
  const cands = [];
  const desc = Math.max(0, Math.floor((rowsN - ep) / rn));
  cands.push(desc);
  const asc = Math.max(0, Math.floor((ep - 1) / rn));
  if (asc !== desc) cands.push(asc);
  if (desc > 0 && cands.indexOf(desc - 1) < 0) cands.push(desc - 1);  // 花絮偏移容错

  for (const pn of cands) {
    let d;
    try { d = await raw(id, pn, rn); } catch { continue; }
    const list = rows(d, pn, rn);
    // 校验：这一页真的覆盖目标集号吗？（花絮行 ep=0 不算）
    const real = list.filter(x => x.ep > 0);
    if (!real.length) continue;
    if (ep > 0 && !real.some(x => x.ep === ep)
        && !(ep >= real[real.length - 1].ep && ep <= real[0].ep)) continue;
    return {
      ok: true, albumId: id, total, book: meta.book, narrator: meta.narrator,
      cover: meta.cover, desc: meta.desc, pn, rn,
      list, hasMore: pn * rn + list.length < rowsN,
      cache: 'kuwo-direct',
    };
  }
  return { ok: false, reason: 'no-page-covered', total };
}

/**
 * ②-b 逻辑页直拉（供 /api/ab/episodes 的 page=N 使用）
 *
 * ★ 设备端 page 是**正序逻辑页**（page=1 ⇒ 第 1~size 集），而酷我 albuminfo 是
 *   **倒序物理页**。物理全局索引 g = songnum - ep ⇒ 物理页 pn = floor(g/rn)。
 *   逻辑页 L 覆盖 ep∈[lo,hi]，可能跨 2 个物理页，所以最多拉 2 页（仍是精确按需，
 *   不是全本 34 页扫描，符合风控红线）。
 *   验算（遮天 3374 / rn=50）：L=1 ⇒ pn=66,67（实测 ep=1 在 pn=67）；
 *   ep=1000 ⇒ pn=47（实测一致）。
 * 返回结果已按 ep **升序**排好，且只保留 [lo,hi] 内的集 —— 直接可当 full.list 用。
 * 倒序公式没覆盖到就试正序公式（不同专辑排序可能相反），都不行 ⇒ ok:false 让上层回落。
 */
/**
 * ★ v1.7.66：整页集号兜底 —— 有些专辑标题是「书名+序号」直贴（「火神001」），
 * epOf 只认「第N集」⇒ 整页 ep=0 ⇒ logicPage 的覆盖校验永远不成立，
 * 返回 no-page-covered，集表只能退 15s 全量路径甚至 404。
 * 只在**本页有效集号不足一半**时启用，用标题尾部序号补；覆盖率/唯一率不够就不补。
 */
function fillTailEps(arr) {
  const a = arr || [];
  if (!a.length) return 0;
  const good = a.filter(x => Number(x.ep) > 0).length;
  if (good >= a.length * 0.5) return 0;
  const tails = [];
  for (const x of a) {
    const m = String(x.title || '').match(/(\d{1,5})\s*$/);
    x.__t = m ? (parseInt(m[1], 10) || 0) : 0;
    if (x.__t > 0) tails.push(x.__t);
  }
  const drop = () => { for (const x of a) delete x.__t; return 0; };
  if (tails.length < a.length * 0.6) return drop();
  if (new Set(tails).size < tails.length * 0.9) return drop();
  let n = 0;
  for (const x of a) {
    if (!(Number(x.ep) > 0) && x.__t > 0) { x.ep = x.__t; n++; }
    delete x.__t;
  }
  return n;
}

/**
 * ★ v1.7.66 最后一级兜底：标题里压根没有全局集号（「第十章 二上龙虎山08」——只有章号和
 * 章内序号，尾数还重复）时，按上游顺序位置编号。酷我 albuminfo 实测以**倒序**为主，
 * 倒序时 ep = total - seq + 1。返回行带 epSeq=true，表示这是推算集号不是解析集号。
 */
function fillSeqEps(a, total, desc) {
  let n = 0;
  for (const x of a) {
    const s = Number(x.seq) || 0;
    if (!s) continue;
    const ep = desc ? (total - s + 1) : s;
    if (ep >= 1 && ep <= total + 2) { x.ep = ep; n++; }
  }
  return n;
}

/**
 * ②-b 逻辑页直拉（供 /api/ab/episodes 的 page=N 使用）
 *
 * ★ 设备端 page 是**正序逻辑页**（page=1 ⇒ 第 1~size 集），而酷我 albuminfo 是
 *   **倒序物理页**。物理全局索引 g = songnum - ep ⇒ 物理页 pn = floor(g/rn)。
 *   逻辑页 L 覆盖 ep∈[lo,hi]，可能跨 2 个物理页，所以最多拉 2 页（仍是精确按需，
 *   不是全本 34 页扫描，符合风控红线）。
 *   验算（遮天 3374 / rn=50）：L=1 ⇒ pn=66,67（实测 ep=1 在 pn=67）；
 *   ep=1000 ⇒ pn=47（实测一致）。
 * 返回结果已按 ep **升序**排好，且只保留 [lo,hi] 内的集 —— 直接可当 full.list 用。
 * 倒序公式没覆盖到就试正序公式（不同专辑排序可能相反），都不行 ⇒ ok:false 让上层回落。
 */
async function logicPageRaw(albumId, logical, size = 50) {
  const id = String(albumId || '').trim().replace(/^\w+\|/, '');
  if (!/^\d+$/.test(id)) return { ok: false, reason: 'bad-album' };
  /* ★ v1.7.67：物理取数窗口 rn 与逻辑页大小 sz 保持一致。
     试过把 rn 固定成酷我上限 100（想一次覆盖整页），线上实测**更慢** ——
     单次 albuminfo 返回体翻倍，跨网请求从 ~2s 涨到 ~4s，省下的那一次往返赔进去了
     （《鬼吹灯26年》冷查 4.9s → 9.2s）。所以窗口不放大；
     「倒序跨页漏集」改用「覆盖不足时扩页补齐」解决（见下面 round）。 */
  const sz = Math.max(1, Math.min(100, Number(size) || 50));
  const rn = sz;
  const L = Math.max(1, Math.floor(Number(logical) || 1));
  const meta = await probe(id);
  if (!meta) return { ok: false, reason: 'probe-failed' };
  /* ★ v1.7.68 探针数字只是**起点，不是天花板**。
     物理页锚点 A = 「上游索引 0 那一行的集号」，倒序表里 pn = floor((A - ep)/rn)。
     · 大多数书 A == songnum：编号从 1 连续，开头几条宣传/感言花絮正好被 songnum 数进去
       （遮天 3374 行 / 最大集号 3366，8 条花絮 ⇒ 索引 0..7 是花絮，ep 的索引仍等于 3374-ep）；
     · 但也有一类书 songnum 只数到整数截断、真实集号更高
       （实测《都市极品医神》37515019：songnum=10000，集号到 10187，差 187 集 ⇒ 原来永远点不开）；
     · 反过来 songnum 也可能比真实行数少（更新滞后）。
     所以锚点取 max(songnum, 最新一行集号)，下面每次取到真实数据再用观测集号回头修正，
     并写回 probe 缓存 —— 下一页 / 骨架 / 搜索结果集数立刻跟上。 */
  let total = Number(meta.total) || Math.max(Number(meta.rows) || 0, 0);
  const rowsRaw = Number(meta.rows) > 0 ? Number(meta.rows) : total;   // 上游真实行数（≠ 最大集号）
  const lo = (L - 1) * sz + 1;
  const hi = L * sz;                                   // ★ 不再被 total 截断（那是硬天花板的老病根）
  const expect = Math.max(1, Math.min(sz, Math.min(total, hi) - lo + 1 || 1));
  const need = Math.max(1, Math.ceil(expect * 0.9));
  let calibN = 0;                                      // 本页校准次数（最多 2 次，防止抖动）

  /* 候选物理页集合：倒序优先，正序兜底。超出锚点的页一律钳到 0 / 末页，
     而不是像原来那样直接判 page-out-of-range 404 —— 「探针范围外」正好是新集所在的那一页。 */
  const plan = (a0, desc) => {
    const mk = (a, b) => { const v = []; for (let p = a; p <= b && v.length < 4; p++) v.push(p); return v; };
    if (desc) {
      const a = Math.floor(Math.max(0, a0 - hi) / rn);
      const b = Math.floor(Math.max(0, a0 - lo) / rn);
      return mk(a, Math.max(a, b));
    }
    return mk(Math.floor((lo - 1) / rn), Math.floor((hi - 1) / rn));
  };

  /* 用一批真实行校准集数（只在集号解析可信时做） */
  const calib = (src, desc) => {
    if (calibN >= 2) return;
    const eps = src.map(x => Number(x.ep) || 0).filter(e => e > 0);
    if (eps.length < src.length * 0.7) return;         // 「第十章 xx08」这类解析不出集号 → 不校准
    const mx = Math.max.apply(null, eps);
    const mn = Math.min.apply(null, eps);
    let nt = total;
    if (mx > total) nt = mx;                           // 观测集号已超出探针总数 ⇒ 探针给少了
    /* 第 1 页却拿不到第 1 集（本轮确实抓到了整页 rn 行）⇒ 更早的行还有一截没算进去 */
    if (desc && lo === 1 && src.length >= rn && mn > lo + 1) {
      const tailMiss = mn - lo;
      if (tailMiss > 0 && tailMiss < rowsRaw) nt = Math.max(nt, total + tailMiss);
    }
    if (nt <= total) return;
    if (nt > Math.max(total * 3, total + 800)) return;  // 离谱值（预告/彩蛋编号）不认
    console.log('[kwalbum] 集数自校准 ' + id + '：' + total + ' → ' + nt
      + '（本批观测 ep ' + mn + '~' + mx + '）');
    total = nt;
    calibN++;
    bumpTotal(id, total);                              // 写回探针缓存，后续页/骨架共用
  };

  /* 拉一批物理页的**原始行**（ep 由标题解析、seq 是上游顺序位），不做任何兜底改写 */
  const pullRaw = async (pns) => {
    const uniq = [...new Set(pns)].filter(p => p >= 0);
    if (!uniq.length) return null;
    const arrs = await mapPolite(uniq, 2, 55, async pn => {
      try { return rows(await raw(id, pn, rn), pn, rn); } catch { return []; }
    });
    const out = [];
    for (const arr of arrs) for (const x of (arr || [])) out.push(x);
    return out.length ? out : null;
  };

  /* 同一批原始行的两种投影：真集号（含「标题尾部序号」兜底）/ 上游顺序号 */
  const project = (src, seqMode, desc) => {
    const arr = src.map(x => Object.assign({}, x));     // 浅拷贝，两种投影互不污染
    if (seqMode) fillSeqEps(arr, total, desc);
    else fillTailEps(arr);
    const seen = new Set();
    const list = [];
    for (const x of arr) {
      if (!(Number(x.ep) >= lo) || Number(x.ep) > hi || seen.has(x.ep)) continue;
      seen.add(x.ep); list.push(x);
    }
    list.sort((a, b) => a.ep - b.ep);
    return list;
  };

  /* 一轮 = 拉候选页，然后**在本批数据上同时试真集号与顺序号**，谁覆盖得多用谁。
     ★ v1.7.67 关键改动：顺序兜底不再额外发请求。
     原来「真集号不足 → 再拉一轮顺序号」在线上（单请求 ~2s）是直接翻倍的开销；
     实测《鬼吹灯26年》这类「第N章 + 章内拆条」的专辑真集号去重后只有 41 条，
     必须靠顺序号补满 50 —— 但同一批 100 行本来就带 seq，本地投影即可，无需重拉。 */
  /* 本批行的集号**可不可信**：解析率 ≥70% 且去重率 ≥90%。
     ★ v1.7.68：这一条是「顺序号兜底」的闸门 ——
     原来只要顺序号能凑更多行就用它，于是「集号从 191 开始」这类书（都市极品医神）
     的第 1 页会把**别的集**塞进 1~50（内容错位、还和后面的页重复）。
     集号本身可信时就不能拿顺序号硬凑：宁可这一页是空的。
     ★ 另外先用探针的「最新集号」判一次全本口径：maxEp 明显小于行数
     （《鬼吹灯》大合集 877 行但集号只到 459、章节目录书 1146 行只到第 70 章）
     ⇒ 这本根本不用集号排序，整套走顺序号，否则后面的页会全变空。 */
  const epCovers = (Number(meta.maxEp) > 0 && rowsRaw > 0)
    ? (Number(meta.maxEp) >= rowsRaw * 0.9) : null;
  const trustEps = (src) => {
    if (epCovers === false) return false;
    const eps = src.map(x => Number(x.ep) || 0).filter(e => e > 0);
    if (eps.length < src.length * 0.7) return false;
    if (eps.length < 8) return true;
    return (new Set(eps).size / eps.length) >= 0.9;
  };

  /* 一轮 = 拉候选页，然后**在本批数据上试真集号（+顺序号兜底）**，谁覆盖得多用谁。
     ★ v1.7.67：顺序兜底不再额外发请求（同一批 100 行本来就带 seq）。
     ★ v1.7.68：集号可信时禁用顺序兜底（见 trustEps 注释）。 */
  const round = async (pns, desc) => {
    const src = await pullRaw(pns);
    if (!src) return null;
    calib(src, desc);                                    // ★ v1.7.68 用真实行回头校正集数
    const byEp = project(src, false, desc);
    if (trustEps(src)) {
      trusted = true;
      const eps = src.map(x => Number(x.ep) || 0).filter(e => e > 0);
      if (eps.length) {
        const mn = Math.min.apply(null, eps);
        minSeen = minSeen ? Math.min(minSeen, mn) : mn;
      }
      return { list: byEp, seq: false };
    }
    const bySeq = project(src, true, desc);
    return bySeq.length > byEp.length ? { list: bySeq, seq: true } : { list: byEp, seq: false };
  };

  const wrap = (list, seqMode) => Object.assign({
    ok: true, albumId: id, total, logical: L, rn: sz, physRn: rn,
    book: meta.book, narrator: meta.narrator,
    cover: meta.cover, desc: meta.desc,
    list, hasMore: hi < total, cache: 'kuwo-direct',
  }, seqMode ? { epSeq: true } : {});

  let best = null, bestSeq = false;
  let trusted = false, minSeen = 0;      // 本页是否见过可信集号 / 见过的最小集号（判「集号不从 1 起」）
  const take = (r) => {
    if (!r) return null;
    if (!best || r.list.length > best.length) { best = r.list; bestSeq = r.seq; }
    return r;
  };

  /* 两轮：第一轮按探针锚点规划；若这批数据把集数校准掉了（total 变大），
     按新锚点**重规划**再跑一轮 —— 否则「探针给少了」的书永远拿不到后面的页。
     没有校准就只跑一轮，和 v1.7.67 的开销完全一致。 */
  let planned = total;
  for (let attempt = 0; attempt < 2; attempt++) {
    // ① 倒序候选（酷我 albuminfo 实测是倒序，绝大多数书这一轮就够）
    let got = take(await round(plan(planned, true), true));
    if (got && got.list.length >= need) return wrap(got.list, got.seq);
    // ② 正序候选（以防个别上游专辑其实是正序）
    got = take(await round(plan(planned, false), false)) || got;
    if (got && got.list.length >= need) return wrap(got.list, got.seq);
    if (total === planned) break;                        // 本轮没校准出新集数 → 收工
    planned = total;
  }
  console.log('[kwalbum] 覆盖不足（' + (best ? best.length : 0) + '/' + expect
    + '），返回已拿到的最大一份：' + id);
  if (best && best.length) return wrap(best, bestSeq);
  /* ★ v1.7.68：请求页已在集号范围之外 ⇒ 回**空页**（ok:true, hasMore:false），
     让前端骨架自然收掉；原来抛 ok:false 会被上层判 404，Web 弹「加载失败」，
     设备也会以为整本集表取不到而回落 15s 全量路径。 */
  if (lo > total || trusted) {
    /* 「集号不从 1 起」的书（实测都市极品医神 37515019：行数 10000、集号 191~10187）：
       第 1~3 页本来就是空的。这里补**一次**对「最旧一页」的精确请求拿到真实第一集，
       前端据此直接跳到有内容的那一页（只在第 1 页且确实空的时候发生，代价可忽略）。 */
    let epFirst = 0;
    if (lo === 1 && trusted) {
      const pn = Math.max(0, Math.floor((Math.min(rowsRaw, total) - 1) / rn));
      const src = await pullRaw([pn]);
      const eps = (src || []).map(x => Number(x.ep) || 0).filter(e => e > 0);
      const mn = eps.length ? Math.min.apply(null, eps) : 0;
      if (mn > 1) epFirst = mn;
    }
    console.log('[kwalbum] 空页：' + id + ' 第' + L + '页（lo=' + lo + ' 共' + total + '集'
      + (epFirst ? '，实际第一集 ' + epFirst : '') + '）');
    return Object.assign(wrap([], false), epFirst ? { epFirst } : {});
  }
  return { ok: false, reason: 'no-page-covered', total };
}

/** 礼貌并发控制器：concurrency + gapMs，供搜书页批量 probe 用 */
async function mapPolite(items, concurrency, gapMs, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try { out[idx] = await worker(items[idx], idx); } catch { out[idx] = null; }
      if (gapMs > 0 && cursor < items.length) await new Promise(r => setTimeout(r, gapMs));
    }
  });
  await Promise.all(runners);
  return out;
}

/* ★ v1.7.67 单页内存缓存（60s）+ 单飞：
   同一本书同一页在短时间内被反复点开 / 翻回来时直接命中，不再打上游（前端 ABPAGES
   只管当前会话，刷新页面就没了；这一层跨会话、跨设备共享）。只缓存成功结果，
   TTL 很短不会让集表长期失真（整本持久缓存仍由 abookcache 管）。 */
const PAGE_TTL = 60000;
const pageMem = new Map();
const pageFly = new Map();

async function logicPage(albumId, logical, size = 50) {
  const id = String(albumId || '').trim().replace(/^\w+\|/, '');
  if (!/^\d+$/.test(id)) return logicPageRaw(albumId, logical, size);   // 交给原函数报错
  const L = Math.max(1, Math.floor(Number(logical) || 1));
  const sz = Number(size) || 50;
  const ck = id + '|' + L + '|' + sz;
  const hit = pageMem.get(ck);
  if (hit && Date.now() - hit.t < PAGE_TTL) return Object.assign({}, hit.v, { cache: 'page-mem' });
  if (pageFly.has(ck)) return pageFly.get(ck);
  const p = logicPageRaw(albumId, logical, size).then(v => {
    if (v && v.ok) {
      pageMem.set(ck, { t: Date.now(), v });
      if (pageMem.size > 400) {                     // 简易 LRU：超 400 页先清最早的一半
        for (const k of [...pageMem.keys()].slice(0, 200)) pageMem.delete(k);
      }
    }
    return v;
  }).finally(() => { pageFly.delete(ck); });
  pageFly.set(ck, p);
  return p;
}

module.exports = { probe, page, logicPage, mapPolite, parseKuwo, epOf, dec };
