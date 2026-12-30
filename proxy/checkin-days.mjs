/**
 * 本地签到日期记录 → 自己算「真连签天数」。
 *
 * 为什么需要自己算（2026-12-30 用户指出）：
 *   · 上游国内站的 `streak_days` **恒等于** `cumulative_days`（不重置）——
 *     它是「累计天数」，不是连签。直接拿它当「连签 N 天」显示就是伪造。
 *   · 国际站的 `streak_days` 是真连签（streak != cumulative），可以直接用。
 *   · 国内站算不出真连签 → 由本地记录每天签到的日期，自己往前数连续天数。
 *     本地记录不足（只有今天一条）时不报数（返回 0），宁可不显示也不误导。
 *
 * 存 `<WB_VAULT_DIR>/checkin-days.json`：`{ [accountId]: ["2026-12-30", ...] }`
 * （只留最近 120 天，够用了）。WorkBuddy 和 Qoder 的账号 id 形态不同，不会撞。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const VAULT_ROOT = process.env.WB_VAULT_DIR || '';
const FILE = VAULT_ROOT
  ? path.join(VAULT_ROOT, 'checkin-days.json')
  : path.join(os.homedir(), '.workbuddy-checkin-days.json');

const KEEP_DAYS = 120;

/** 本地日期键 `YYYY-MM-DD`（用户在国内，按本地时区即可）。 */
export function todayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 日期键的「前一天」。 */
export function prevDayKey(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  const t = new Date(y, (m || 1) - 1, d || 1);
  t.setDate(t.getDate() - 1);
  return todayKey(t);
}

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cache = j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save() {
  try {
    const dir = path.dirname(FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, FILE);
  } catch { /* 落盘失败不影响签到本身 */ }
}

/** 记下某个账号「今天已签」。幂等。 */
export function recordCheckinDay(accountId, day = todayKey()) {
  if (!accountId || !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return;
  const st = load();
  const list = Array.isArray(st[accountId]) ? st[accountId] : [];
  if (!list.includes(day)) {
    list.push(day);
    list.sort();
    st[accountId] = list.slice(-KEEP_DAYS);
    save();
  }
}

/**
 * 本地记录算出的「真连签天数」。
 * 规则：今天签了从今天往前数；今天还没签则从昨天往前数（今天还没过完，不算断）。
 * 只有今天一条记录（本地记录刚启用）→ 返回 0：无法确认是不是真的只连签 1 天。
 */
export function localStreakDays(accountId, today = todayKey()) {
  if (!accountId) return 0;
  const st = load();
  const dates = new Set(Array.isArray(st[accountId]) ? st[accountId] : []);
  if (!dates.size) return 0;
  let cur = today;
  if (!dates.has(cur)) {
    cur = prevDayKey(today);
    if (!dates.has(cur)) return 0;
  }
  let n = 0;
  while (dates.has(cur)) {
    n++;
    cur = prevDayKey(cur);
  }
  // 刚启用本地记录（只有今天这一条）→ 分不清是不是真连签 1 天，不报数
  if (n === 1 && dates.has(today) && dates.size <= 1) return 0;
  return n;
}

/** 测试用：清内存缓存。 */
export function resetCheckinDaysCache() {
  cache = null;
}
