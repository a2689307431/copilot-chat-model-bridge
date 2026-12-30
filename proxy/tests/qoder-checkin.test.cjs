#!/usr/bin/env node
/**
 * Qoder 签到的纯逻辑离线单测（活动平台 campaigns）。
 *
 * 依据 shuishuipingan/qoder2api-hub 的 campaign_checkin：
 *   · 活动平台必须带桌面端头（这是 api.mjs 的职责，不在这里测）
 *   · 只领 benefit.kind = CREDITS / actionType = CLAIM_BENEFIT 的活动
 *   · 领取响应：status=CLAIMED / replayed=true / failureCode 等
 *
 *   node proxy/tests/qoder-checkin.test.cjs
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// checkin-days.mjs 按 WB_VAULT_DIR 决定落盘位置 —— 测试必须指向临时目录，
// 不能碰真实 vault。必须在 import 之前设置。
const TMP_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-checkin-test-'));
process.env.WB_VAULT_DIR = TMP_VAULT;

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const QODER = path.join(__dirname, '..', '..', 'proxy', 'qoder');
const PROXY = path.join(__dirname, '..', '..', 'proxy');
const imp = (f) => import(pathToFileURL(path.join(QODER, f)).href);
const impProxy = (f) => import(pathToFileURL(path.join(PROXY, f)).href);

// 2026-12-30 实测的 auth 活动列表形状（每天领 100 Credits + 首次订阅福利）
const LIST = {
  showCampaign: true,
  claimable: false,
  campaigns: [
    {
      campaignId: '01a2969d-0eda-7b1a-8957-e0087386638b',
      campaignKey: 'act-20261221-684',
      actionType: 'CLAIM_BENEFIT',
      claimStatus: 'CLAIMED',
      benefit: { kind: 'CREDITS', amount: 100 },
      placements: [{ content: { zh: { title: '每天领 100 Credits' }, en: { title: 'Claim 100 Credits Daily' } } }],
    },
    {
      campaignId: '01a22b7b-6adf-71bf-a561-59ea5dd7c3b5',
      campaignKey: 'act-20261130-824',
      actionType: 'VIEW_DETAILS',
      claimStatus: 'CLAIMED',
      placements: [{ content: { zh: { title: '首次订阅福利' } } }],
    },
  ],
};

const LIST_CLAIMABLE = {
  showCampaign: true,
  claimable: true,
  campaigns: [
    { ...LIST.campaigns[0], claimStatus: 'CLAIMABLE' },
    LIST.campaigns[1],
  ],
};

(async () => {
  const ck = await imp('checkin.mjs');

  console.log('=== campaignTitle ===');
  ok('取中文标题', ck.campaignTitle(LIST.campaigns[0]) === '每天领 100 Credits');
  ok('无 placement → campaignKey 兜底', ck.campaignTitle({ campaignKey: 'k1' }) === 'k1');

  console.log('=== qoderCreditsCampaigns ===');
  const cs = ck.qoderCreditsCampaigns(LIST);
  ok('只留 CREDITS + CLAIM_BENEFIT', cs.length === 1 && cs[0].campaignKey === 'act-20261221-684');
  ok('空文件/坏响应 → []', ck.qoderCreditsCampaigns(null).length === 0 && ck.qoderCreditsCampaigns({}).length === 0);

  console.log('=== qoderCampaignState ===');
  const s1 = ck.qoderCampaignState(LIST);
  ok('CLAIMED → checkedIn=true', s1.checkedIn === true && s1.claimable === false);
  const s2 = ck.qoderCampaignState(LIST_CLAIMABLE);
  ok('CLAIMABLE → claimable=true', s2.claimable === true && s2.checkedIn === false);

  console.log('=== classifyClaimResponse ===');
  const r1 = ck.classifyClaimResponse({ status: 'CLAIMED', replayed: false, benefit: { amount: 100 } }, 0);
  ok('CLAIMED → credit 100', r1.result === 'CLAIMED' && r1.credit === 100);
  const r2 = ck.classifyClaimResponse({ status: 'CLAIMED', replayed: true }, 100);
  ok('replayed → ALREADY', r2.result === 'ALREADY');
  const r3 = ck.classifyClaimResponse({ failureCode: 'SAME_PERSON_ALREADY_CLAIMED' }, 0);
  ok('SAME_PERSON → ALREADY', r3.result === 'ALREADY');
  const r4 = ck.classifyClaimResponse({ failureCode: 'REDEMPTION_CODE_OUT_OF_STOCK' }, 0);
  ok('OUT_OF_STOCK → FAILED + 中文', r4.result === 'FAILED' && /名额/.test(r4.message));
  const r5 = ck.classifyClaimResponse({}, 0);
  ok('空对象 → CLAIMED（上游成功无 status）', r5.result === 'CLAIMED');

  // ── 本地连签（checkin-days.mjs）──────────────────────────────────
  console.log('=== 本地连签计算（checkin-days） ===');
  const cd = await impProxy('checkin-days.mjs');
  ok('todayKey 格式 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(cd.todayKey(new Date(2026, 11, 30))));
  ok('todayKey 本地日期 = 2026-12-30', cd.todayKey(new Date(2026, 11, 30)) === '2026-12-30');
  ok('prevDayKey 跨月', cd.prevDayKey('2027-01-01') === '2026-12-31');
  ok('prevDayKey 普通', cd.prevDayKey('2026-12-30') === '2026-12-29');

  const A = 'test-acc-a';
  ok('无记录 → 0', cd.localStreakDays(A, '2026-12-30') === 0);
  cd.recordCheckinDay(A, '2026-12-30');
  ok('只有今天一条（刚启用记录）→ 0（不冒充连签）', cd.localStreakDays(A, '2026-12-30') === 0);
  cd.recordCheckinDay(A, '2026-12-29');
  ok('今天+昨天 → 连签 2', cd.localStreakDays(A, '2026-12-30') === 2);
  cd.recordCheckinDay(A, '2026-12-28');
  ok('连续 3 天 → 3', cd.localStreakDays(A, '2026-12-30') === 3);
  cd.recordCheckinDay(A, '2026-12-30'); // 幂等
  ok('重复记录不重复计数', cd.localStreakDays(A, '2026-12-30') === 3);
  ok('今天没签、昨天签了 → 从昨天数（不断签）', cd.localStreakDays(A, '2026-12-31') === 3);
  ok('隔了一天没签 → 断了 → 0', cd.localStreakDays(A, '2027-01-01') === 0);

  const B = 'test-acc-b';
  cd.recordCheckinDay(B, '2026-12-28');
  cd.recordCheckinDay(B, '2026-12-30'); // 29 断了
  ok('中间断了一天 → 连签 1（只有今天）', cd.localStreakDays(B, '2026-12-30') === 1);

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  try { fs.rmSync(TMP_VAULT, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(fail ? 1 : 0);
})();
