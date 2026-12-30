/**
 * Qoder 签到（官方活动平台 campaigns）的纯逻辑。
 *
 * 依据 shuishuipingan/qoder2api-hub（MIT）的 campaign_checkin：
 *   · 活动列表：GET {openapi}/sash/api/v1/me/campaigns
 *     必须带**桌面端**头（cosy-clienttype: 10 / cosy-version: 0.4.8 / UA: Qoder）；
 *     用普通 openapi 头会 200 但 showCampaign:false + 空活动列表（实测）
 *   · 只领 benefit.kind === CREDITS 的「每日 100 Credits」类活动
 *   · 领取：POST /sash/api/v1/me/campaigns/{campaignId}/claim（body {}，官方幂等）
 *
 * 这个文件只放纯函数（离线单测直接 import），发请求的在 api.mjs。
 */

/** 从 campaign 的 placements 里取中文标题（拿不到退回 campaignKey）。 */
export function campaignTitle(c) {
  const placements = Array.isArray(c?.placements) ? c.placements : [];
  for (const p of placements) {
    const zh = p?.content?.zh;
    if (zh && typeof zh.title === 'string' && zh.title.trim()) return zh.title.trim();
  }
  return String(c?.campaignKey || c?.campaignId || 'Qoder 活动');
}

/** 只要「签到类」活动：benefit.kind 为 CREDITS 且 action 可领（CLAIM_BENEFIT）。 */
export function qoderCreditsCampaigns(json) {
  const list = Array.isArray(json?.campaigns) ? json.campaigns : [];
  return list.filter((c) => {
    if (!c || typeof c !== 'object') return false;
    const kind = String(c?.benefit?.kind || '').toUpperCase();
    if (kind && kind !== 'CREDITS') return false;
    const action = String(c?.actionType || '').toUpperCase();
    if (action && action !== 'CLAIM_BENEFIT') return false;
    return true;
  });
}

/** 活动列表 → 签到状态（钱包总览用）。 */
export function qoderCampaignState(json) {
  const list = qoderCreditsCampaigns(json);
  const claimable = list.filter((c) => String(c?.claimStatus || '').toUpperCase() === 'CLAIMABLE');
  const claimed = list.filter((c) => String(c?.claimStatus || '').toUpperCase() === 'CLAIMED');
  return { campaigns: list, checkedIn: claimed.length > 0, claimable: claimable.length > 0 };
}

// 领取失败的常见 code → 中文说明（与官方 growth-page 前端一致）
export const CAMPAIGN_FAILURE_CN = {
  REDEMPTION_CODE_OUT_OF_STOCK: '今日名额已发完（每日 10:00 刷新）',
  ACHIEVEMENT_NOT_COMPLETED: '需先完成新人任务（成就未完成）',
  CAMPAIGN_NOT_ACTIVE: '活动已结束/未开始',
  RISK_BLOCKED: '风控拦截（当前设备/账号不可领取）',
  RISK_DEPENDENCY_UNAVAILABLE: '风控服务不可用，稍后重试',
  SAME_PERSON_ALREADY_CLAIMED: '同人已领取（同一设备/身份下其他账号本轮已领）',
};

/**
 * claim 接口响应 → 归一化结论。
 * 上游字段有 camelCase，也有大小写混用；全部防御性读取。
 * 返回 { result: 'CLAIMED' | 'ALREADY' | 'FAILED', credit, message }
 */
export function classifyClaimResponse(j, fallbackAmount = 0) {
  const raw = j && typeof j === 'object' ? j : {};
  const status = String(raw.status || '').toUpperCase();
  const failure = String(raw.failureCode || raw.failure_code || '').toUpperCase();
  const replayed = raw.replayed === true;
  const amountRaw = raw?.benefit?.amount ?? raw.amount;
  const amount = Number.isFinite(Number(amountRaw)) ? Number(amountRaw) : fallbackAmount;

  if (failure === 'SAME_PERSON_ALREADY_CLAIMED') {
    return { result: 'ALREADY', credit: 0, message: CAMPAIGN_FAILURE_CN.SAME_PERSON_ALREADY_CLAIMED };
  }
  if (failure && CAMPAIGN_FAILURE_CN[failure]) {
    return { result: 'FAILED', credit: 0, message: CAMPAIGN_FAILURE_CN[failure] };
  }
  if (failure) {
    return { result: 'FAILED', credit: 0, message: `领取失败（${failure}）` };
  }
  const ok = raw.success !== false && ['CLAIMED', 'GRANTED', 'SUCCESS', ''].includes(status);
  if (!ok) {
    return { result: 'FAILED', credit: 0, message: `上游未确认领取（status=${status || '?'}）` };
  }
  if (replayed) return { result: 'ALREADY', credit: amount, message: '今日已领取（上游幂等确认）' };
  return { result: 'CLAIMED', credit: amount, message: `签到成功 +${amount} Credits` };
}
