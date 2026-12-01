// 空檔計算（不依賴瀏覽器，可單獨測試）
// 時間一律用毫秒數 (ms)。區間格式 { s: 開始, e: 結束 }，結束不包含。

export function mergeIntervals(list) {
  const a = (list || [])
    .filter((x) => x && Number(x.e) > Number(x.s))
    .map((x) => ({ s: Number(x.s), e: Number(x.e) }))
    .sort((x, y) => x.s - y.s);
  const out = [];
  for (const it of a) {
    const last = out[out.length - 1];
    if (last && it.s <= last.e) last.e = Math.max(last.e, it.e);
    else out.push({ ...it });
  }
  return out;
}

function at(day, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
}

const QUARTER = 15 * 60 * 1000;

/**
 * 找出每天指定時段內、所有人都沒事的空檔
 * @param busy      所有成員的忙碌區間（會自動合併）
 * @param from,to   日期（Date，含頭含尾）
 * @param dayStart  每天開始時間 "09:00"
 * @param dayEnd    每天結束時間 "22:00"
 * @param minMinutes 至少要多長（分鐘）
 * @param now       現在時間 ms，早於現在的時段不列出（會往後取整到 15 分）
 */
export function findFreeSlots({ busy, from, to, dayStart, dayEnd, minMinutes, now = 0 }) {
  const merged = mergeIntervals(busy);
  const minMs = minMinutes * 60 * 1000;
  const nowRounded = Math.ceil(now / QUARTER) * QUARTER;
  const res = [];
  const last = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime();
  for (
    let d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
    d.getTime() <= last;
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  ) {
    const we = at(d, dayEnd);
    const ws = Math.max(at(d, dayStart), nowRounded);
    if (we - ws < minMs) continue;
    let cur = ws;
    for (const b of merged) {
      if (b.e <= cur) continue;
      if (b.s >= we) break;
      if (b.s - cur >= minMs) res.push({ s: cur, e: b.s });
      cur = Math.max(cur, b.e);
      if (cur >= we) break;
    }
    if (we - cur >= minMs) res.push({ s: cur, e: we });
  }
  return res;
}
