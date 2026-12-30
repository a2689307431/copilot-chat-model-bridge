/**
 * Qoder 上游 API 封装（账号 / 目录 / 对话 / 额度）。
 *
 * 协议细节来自两个参考实现：
 *   · decolua/9router（MIT）—— COSY 签名 / body 编码在 lib/qoder/
 *   · shuishuipingan/qoder2api-hub（MIT）—— 设备授权参数、token 刷新、额度字段
 * 本文件是「薄封装」：只负责发请求、解析响应、把错误变成能看懂的话。
 * 反风控 / 签名 / 编码都不在这里（在 lib/qoder/，快照不动）。
 */

import crypto from 'node:crypto';

import { buildCosyHeaders, deriveMachineId } from '../../lib/qoder/cosy.js';
import { qoderEncodeBody } from '../../lib/qoder/encoding.js';
import {
  QODER_CLIENT_TYPE,
  QODER_IDE_VERSION,
  QODER_REGION_CN,
  QODER_REGION_INTL,
  getQoderStaticModelConfig,
  qoderChatUrlEncoded,
  qoderDeviceTokenUrl,
  qoderJobTokenExchangeUrl,
  qoderLoginUrl,
  qoderModelListUrl,
  qoderOpenApiBase,
  qoderOpenApiCandidates,
  qoderQuotaUsageUrl,
  qoderRegionBases,
  qoderUserInfoUrl,
} from '../../lib/qoder/constants.js';
import {
  applyQoderTier,
  estimatePromptTokens,
  getQoderThinking,
  getQoderTiers,
  maxQoderTierTokens,
  normalizeQoderEffort,
  resolveQoderTier,
} from './tier.mjs';
import { campaignTitle, classifyClaimResponse, qoderCampaignState } from './checkin.mjs';

const HTTP_TIMEOUT_MS = 30_000;
const CATALOG_TTL_MS = 60 * 60 * 1000;

export function normRegion(r) {
  return r === QODER_REGION_INTL ? QODER_REGION_INTL : QODER_REGION_CN;
}

/**
 * 对 openapi 系端点做「候选基址」调用：按 `qoderOpenApiCandidates(region)` 顺序试，
 * 返回第一个「响应成功（ok）或明确业务错误（4xx，不是 404）」的结果。
 * 404 / 网络异常才换下一个候选 —— 这样一侧域名失效时另一侧还能顶上。
 */
async function fetchOpenApi(region, path, init = {}) {
  const bases = qoderOpenApiCandidates(region);
  let last = null;
  for (const base of bases) {
    const r = await fetchJson(`${base}${path}`, init);
    last = r;
    if (r.res.ok) return r;
    if (r.res.status !== 404) return r; // 4xx/5xx 是明确结论，不用再换
  }
  return last;
}

/** 各区域官方客户端 UA（来自 qoder2api-hub 实测）。 */
function userAgent(region) {
  return region === QODER_REGION_INTL ? 'Qoder/1.1.75' : 'QoderWork/1.1.75';
}

/** 设备授权 URL 的区级参数（qoder2api-hub 逆向：CN 带 redirect_uri + 带横线 nonce）。 */
const DEVICE_FLOW = {
  [QODER_REGION_CN]: {
    clientId: '1c5e33e1-364d-4ce6-b02c-acaa81274a5c',
    redirectUri: 'qoder-work-cn://',
    nonceDashed: true,
  },
  [QODER_REGION_INTL]: {
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    redirectUri: '',
    nonceDashed: false,
  },
};

function base64url(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function pkcePair() {
  // 64 字符的 verifier（RFC 7636 允许的字符集）—— 与 qoder2api-hub 一致
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const raw = crypto.randomBytes(64);
  let verifier = '';
  for (const b of raw) verifier += alphabet[b % alphabet.length];
  const challenge = base64url(crypto.createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge };
}

async function fetchJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    ...(body != null ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON（HTML 错误页等） */ }
  return { res, text, json };
}

// ── 设备授权（OAuth device flow）────────────────────────────────────────

const pendingFlows = new Map(); // nonce → { verifier, region, startedAt, result }
const FLOW_TTL_MS = 15 * 60 * 1000;

/**
 * 发起设备授权：返回浏览器 URL + nonce（后续轮询用）。
 * 不改任何状态 —— 真正的账号在 poll 成功时才入库。
 */
export function startDeviceFlow(regionRaw) {
  const region = normRegion(regionRaw);
  const cfg = DEVICE_FLOW[region];
  const { verifier, challenge } = pkcePair();
  const nonce = cfg.nonceDashed ? crypto.randomUUID() : crypto.randomUUID().replace(/-/g, '');
  const machineId = crypto.randomUUID();

  const q = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce,
  });
  if (cfg.clientId) q.set('client_id', cfg.clientId);
  q.set('machine_id', machineId);
  if (cfg.redirectUri) q.set('redirect_uri', cfg.redirectUri);

  const verificationUriComplete = `${qoderLoginUrl(region)}?${q.toString()}`;

  // 清理过期流程
  const now = Date.now();
  for (const [k, v] of pendingFlows) if (now - v.startedAt > FLOW_TTL_MS) pendingFlows.delete(k);

  pendingFlows.set(nonce, { verifier, region, machineId, startedAt: now, result: null });
  return { nonce, region, verificationUriComplete, expiresIn: Math.round(FLOW_TTL_MS / 1000) };
}

async function fetchUserInfo(token, region) {
  try {
    const { res, json } = await fetchOpenApi(region, '/api/v1/userinfo', {
      headers: {
        Accept: 'application/json',
        'User-Agent': userAgent(region),
        Authorization: `Bearer ${token}`,
      },
      timeoutMs: 15_000,
    });
    if (!res.ok || !json) return { userId: '', name: '', email: '' };
    return {
      userId: String(json.id || json.userId || json.user_id || ''),
      name: String(json.name || json.username || '').trim(),
      email: String(json.email || '').trim(),
    };
  } catch {
    return { userId: '', name: '', email: '' };
  }
}

function parseExpiryMs(json) {
  if (!json) return 0;
  if (json.expires_at) {
    const n = Number(json.expires_at);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000; // 秒 → 毫秒
    const t = Date.parse(String(json.expires_at));
    if (!Number.isNaN(t)) return t;
  }
  if (typeof json.expires_in === 'number' && json.expires_in > 0) {
    // 上游 expires_in 单位是毫秒（qoder2api-hub 注释）
    return Date.now() + json.expires_in;
  }
  return 0;
}

/**
 * 轮询设备授权。必须用 start 返回的 nonce。
 * 返回：{ status: 'pending' } | { status: 'ok', account } | { status: 'error', message }
 */
export async function pollDeviceFlow(nonce, { upsertAccount, setActiveId } = {}) {
  const flow = pendingFlows.get(String(nonce || ''));
  if (!flow) return { status: 'error', message: '授权会话不存在或已过期，请重新发起登录' };
  if (flow.result) return flow.result;

  const url = `${qoderDeviceTokenUrl(flow.region)}?nonce=${encodeURIComponent(nonce)}`
    + `&verifier=${encodeURIComponent(flow.verifier)}&challenge_method=S256`;

  let r;
  try {
    r = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'QoderWork' },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    return { status: 'error', message: `轮询失败：${e?.message || e}` };
  }

  if (r.status === 202 || r.status === 404) return { status: 'pending' };
  const text = await r.text().catch(() => '');
  if (!r.ok) return { status: 'error', message: `设备授权失败：HTTP ${r.status} ${text.slice(0, 160)}` };

  let j; try { j = JSON.parse(text); } catch { return { status: 'error', message: '设备授权响应不是 JSON' }; }
  const token = j.token || j.device_token || '';
  if (!token) return { status: 'error', message: '设备授权成功但没有返回 token' };

  const info = await fetchUserInfo(token, flow.region);
  const userId = String(j.user_id || info.userId || '');
  if (!userId) return { status: 'error', message: '设备授权成功但拿不到用户 id（无法签名）' };

  const expiresAt = parseExpiryMs(j) || Date.now() + 30 * 24 * 3600 * 1000;
  const account = {
    id: `${flow.region}:${userId}`,
    userId,
    name: info.name || `Qoder ${userId.slice(-6)}`,
    email: info.email || '',
    region: flow.region,
    authType: 'oauth',
    accessToken: token,
    refreshToken: j.refresh_token || '',
    machineId: flow.machineId || '',
    expiresAt,
  };
  upsertAccount?.(account);
  setActiveId?.(account.id);
  const result = { status: 'ok', account: { id: account.id, name: account.name, region: account.region } };
  flow.result = result;
  pendingFlows.delete(nonce);
  return result;
}

/** 已授权（或失败）的流程状态；供扩展轮询时不再重复请求上游。 */
export function getFlowState(nonce) {
  const flow = pendingFlows.get(String(nonce || ''));
  return flow?.result || null;
}

// ── PAT 导入 ────────────────────────────────────────────────────────────

async function exchangePatForJobToken(pat, region) {
  const { res, json, text } = await fetchOpenApi(region, '/api/v1/jobToken/exchange', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': userAgent(region),
      'Cosy-Version': QODER_IDE_VERSION,
      'Cosy-ClientType': QODER_CLIENT_TYPE,
    },
    body: JSON.stringify({ personal_token: pat }),
  });
  if (!res.ok || !json?.token) {
    throw new Error(`PAT 交换失败：HTTP ${res.status} ${text.slice(0, 160)}`);
  }
  return {
    token: json.token,
    refreshToken: json.refresh_token || '',
    expiresAt: parseExpiryMs(json) || Date.now() + 24 * 3600 * 1000,
  };
}

export async function importPat(patRaw, regionRaw) {
  const pat = String(patRaw || '').trim();
  if (!pat.startsWith('pt-')) throw new Error('PAT 必须以 pt- 开头（Qoder 网页 → 设置 → Personal Access Token）');
  const region = normRegion(regionRaw);
  const ex = await exchangePatForJobToken(pat, region);
  const info = await fetchUserInfo(ex.token, region);
  if (!info.userId) throw new Error('PAT 交换成功但拿不到用户 id（无法签名）');

  const account = {
    id: `${region}:${info.userId}`,
    userId: info.userId,
    name: info.name || `Qoder ${info.userId.slice(-6)}`,
    email: info.email || '',
    region,
    authType: 'pat',
    pat,
    accessToken: ex.token,
    refreshToken: ex.refreshToken,
    machineId: deriveMachineId(info.userId),
    expiresAt: ex.expiresAt,
  };
  return account;
}

// ── 凭据解析 / 刷新 ──────────────────────────────────────────────────────

/**
 * 保证账号有一个可用的 access token（必要时刷新 / 重新交换 PAT）。
 * 返回更新后的 account 副本（并调用 onRefresh 落盘）。
 */
export async function ensureCredential(acc, { onRefresh } = {}) {
  if (!acc) throw new Error('没有 Qoder 账号，请先登录');
  const now = Date.now();
  const fresh = acc.accessToken && (!acc.expiresAt || acc.expiresAt - now > 60_000);
  if (fresh) return acc;

  const region = normRegion(acc.region);
  const persist = (patch) => {
    const next = { ...acc, ...patch };
    onRefresh?.(next);
    return next;
  };

  // 1) OAuth 设备令牌（drt-）→ deviceToken/refresh
  if (acc.refreshToken && acc.refreshToken.startsWith('drt-')) {
    try {
      const { res, json, text } = await fetchOpenApi(region, '/api/v1/deviceToken/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': userAgent(region),
        },
        body: JSON.stringify({ refresh_token: acc.refreshToken }),
      });
      if (res.ok && json?.token) {
        return persist({
          accessToken: json.token,
          refreshToken: json.refresh_token || acc.refreshToken,
          expiresAt: parseExpiryMs(json) || Date.now() + 24 * 3600 * 1000,
        });
      }
      // 刷新失败（401/403）→ 如果还有 PAT 兜底再试下，否则要求重新登录
      if (acc.pat) {
        // fallthrough to PAT exchange
      } else {
        throw new Error(`Qoder 登录已失效（HTTP ${res.status}）${text ? '，请重新登录' : ''}`);
      }
    } catch (e) {
      if (acc.pat) { /* fallthrough */ }
      else throw e;
    }
  }

  // 2) job token 族 / PAT → jobToken/exchange
  if (acc.pat) {
    const ex = await exchangePatForJobToken(acc.pat, region);
    return persist({ accessToken: ex.token, refreshToken: ex.refreshToken || acc.refreshToken, expiresAt: ex.expiresAt });
  }

  throw new Error('Qoder 登录已过期，请重新登录');
}

// ── 模型目录 ────────────────────────────────────────────────────────────

const catalogCache = new Map(); // accountId → { at, models, rawConfigs }

function cosyCreds(acc) {
  return {
    userId: acc.userId,
    authToken: acc.accessToken,
    name: acc.name || '',
    email: acc.email || '',
    machineId: acc.machineId || deriveMachineId(acc.userId),
  };
}

async function signedGet(acc, url, { timeoutMs = 20_000 } = {}) {
  const headers = {
    Accept: 'application/json',
    'Accept-Encoding': 'identity',
    ...buildCosyHeaders(Buffer.alloc(0), url, cosyCreds(acc)),
  };
  return fetchJson(url, { headers, timeoutMs });
}

/**
 * 拉取账号的实时模型目录（带 1 小时缓存）。
 * 返回 { models: [{id,name,contextLength,maxOutputTokens,isVL,isReasoning,description}],
 *        rawConfigs: Map<key, model_config> } | null
 */
/** 目录条目 → 对外展示用的元数据（价格 / 思考档位 / 上下文档位 / 错峰活动）。 */
function entryMeta(entry) {
  const th = getQoderThinking(entry);
  const tiers = getQoderTiers(entry);
  const pfRaw = entry.price_factor;
  const priceFactor = Number.isFinite(Number(pfRaw)) && pfRaw !== null && pfRaw !== undefined ? Number(pfRaw) : null;
  const promo = entry.promotion && typeof entry.promotion === 'object' ? entry.promotion : null;
  return {
    priceFactor,
    isFree: entry.is_free === true || priceFactor === 0,
    isDefault: entry.is_default === true,
    isNew: Array.isArray(entry.tags) && entry.tags.includes('new'),
    thinking: {
      hasConfig: th.hasConfig,
      canDisable: th.canDisable,
      efforts: th.efforts,
      defaultEffort: th.defaultEffort,
    },
    tiers,
    promotion: promo
      ? {
        active: promo.active === true,
        discountFactor: Number(promo.discount_factor) || 0,
        beforePriceFactor: Number(promo.before_promotion_price_factor) || 0,
        windowStart: promo.window_start || '',
        windowEnd: promo.window_end || '',
        badge: typeof promo.badge?.zh === 'string' ? promo.badge.zh : '',
      }
      : null,
  };
}

export async function fetchCatalog(acc, { force = false, onRefresh } = {}) {
  if (!acc) return null;
  const key = acc.id;
  const cached = catalogCache.get(key);
  if (!force && cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached;

  let cred = await ensureCredential(acc, { onRefresh });
  const region = normRegion(cred.region);
  const url = qoderModelListUrl(region);

  let r;
  try {
    r = await signedGet(cred, url);
  } catch (e) {
    throw new Error(`Qoder 模型目录请求失败：${e?.message || e}`);
  }
  if (!r.res.ok) {
    throw new Error(`Qoder 模型目录 HTTP ${r.res.status}：${r.text.slice(0, 160)}`);
  }
  const body = r.json;
  if (!body || !Array.isArray(body.chat)) {
    throw new Error('Qoder 模型目录响应格式不对（缺少 chat 数组）');
  }

  const models = [];
  const rawConfigs = new Map();
  for (const entry of body.chat) {
    if (!entry || typeof entry !== 'object' || !entry.key) continue;
    rawConfigs.set(entry.key, entry);
    const meta = entryMeta(entry);
    // 上下文窗口按「最大档」对外说（用户 2026-12-30 要求默认用最大档）：
    // context_config 的档位里取最大那个，没有档位才退回目录的 max_input_tokens。
    const maxTierTokens = maxQoderTierTokens(entry);
    models.push({
      id: entry.key,
      name: entry.display_name || entry.key,
      contextLength: maxTierTokens || Number(entry.max_input_tokens) || 131_072,
      maxOutputTokens: Number(entry.max_output_tokens) || 0,
      isVL: !!entry.is_vl,
      isReasoning: !!entry.is_reasoning,
      description: entry.description || '',
      ...meta,
    });
  }
  // 目录不下发 Sonus/Cantus 时补上（chat 端点接受，静态 model_config）
  for (const [k, cfg] of Object.entries({ smodel: getQoderStaticModelConfig('smodel'), cmodel: getQoderStaticModelConfig('cmodel') })) {
    if (!cfg || rawConfigs.has(k)) continue;
    rawConfigs.set(k, cfg);
    models.push({
      id: k,
      name: cfg.display_name || k,
      contextLength: Number(cfg.max_input_tokens) || 180_000,
      maxOutputTokens: 0,
      isVL: !!cfg.is_vl,
      isReasoning: !!cfg.is_reasoning,
      description: '',
      fromStatic: true,
      ...entryMeta(cfg),
    });
  }

  const entry = { at: Date.now(), models, rawConfigs };
  catalogCache.set(key, entry);
  return entry;
}

export function invalidateCatalog(accountId) {
  if (accountId) catalogCache.delete(accountId);
  else catalogCache.clear();
}

// ── 额度 ────────────────────────────────────────────────────────────────

/**
 * 查询额度（`GET /api/v2/quota/usage`，纯 Bearer）。
 * 返回 { total, used, remain, addOn, org, expiresAt } | null
 */
export async function fetchQuota(acc, { onRefresh } = {}) {
  const cred = await ensureCredential(acc, { onRefresh });
  const region = normRegion(cred.region);
  const { res, json, text } = await fetchOpenApi(region, '/api/v2/quota/usage', {
    headers: {
      Authorization: `Bearer ${cred.accessToken}`,
      Accept: 'application/json',
      'User-Agent': userAgent(region),
    },
  });
  if (!res.ok || !json) {
    throw new Error(`Qoder 额度查询失败：HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  const q = json.userQuota || {};
  const addOn = json.addOnQuota || {};
  const org = json.orgResourcePackage || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  const userTotal = num(q.total);
  const userUsed = num(q.used);
  const userRemain = num(q.remaining);
  const addOnTotal = num(addOn.total);
  const addOnUsed = num(addOn.used);
  const addOnRemain = Number.isFinite(Number(addOn.remaining))
    ? Number(addOn.remaining)
    : Math.max(0, addOnTotal - addOnUsed);

  // 团队/共享额度池（orgResourcePackage）：有就并入总可用
  const orgAvailable = org.available !== false;
  const orgRawTotal = num(org.cap ?? org.total);
  const orgRemain = orgAvailable ? num(org.remaining) : 0;
  const orgUsed = orgAvailable ? num(org.used) : 0;
  // cap = -1 表示不限量（qoder2api-hub 注释）→ total 用剩余代替，避免负数
  const orgTotal = orgAvailable ? (orgRawTotal < 0 ? orgRemain : orgRawTotal) : 0;

  // 对外主数字 = **全部可用积分**（套餐 + 签到/赠送 + 团队共享）。
  // 之前 remain/total 只取 userQuota → 签到送的 100 被漏掉（用户 2026-12-30 反馈）。
  // 分项都保留，供明细页 / tooltip 展示。
  return {
    total: userTotal + addOnTotal + orgTotal,
    used: userUsed + addOnUsed + orgUsed,
    remain: userRemain + addOnRemain + orgRemain,
    userTotal,
    userUsed,
    userRemain,
    addOnTotal,
    addOnUsed,
    addOnRemain,
    orgTotal,
    orgUsed,
    orgRemain,
    expiresAt: Number(json.expiresAt) || 0,
    isQuotaExceeded: json.isQuotaExceeded === true,
    raw: json,
  };
}

// ── 签到（官方活动平台 campaigns） ─────────────────────────────────────
// 依据 shuishuipingan/qoder2api-hub 的 campaign_checkin：
//   · 活动列表必须带**桌面端**头（cosy-clienttype: 10 / cosy-version: 0.4.8 / UA: Qoder）
//     —— 用普通 openapi 头会 200 但 showCampaign:false + 空列表（实测）
//   · 只领 benefit.kind = CREDITS 的「每天领 100 Credits」类活动
//   · 领取 POST /sash/api/v1/me/campaigns/{id}/claim（body {}，官方幂等）
const QODER_DESKTOP_CLIENT_TYPE = '10';
const QODER_DESKTOP_VERSION = '0.4.8';

function qoderCampaignHeaders(cred) {
  return {
    Accept: 'application/json',
    'User-Agent': 'Qoder',
    Authorization: 'Bearer ' + cred.accessToken,
    'cosy-clienttype': QODER_DESKTOP_CLIENT_TYPE,
    'cosy-version': QODER_DESKTOP_VERSION,
  };
}

/** 读活动平台列表（已归一成「签到类」活动）。 */
export async function fetchQoderCampaigns(acc, { onRefresh } = {}) {
  const cred = await ensureCredential(acc, { onRefresh });
  const region = normRegion(cred.region);
  const r = await fetchOpenApi(region, '/sash/api/v1/me/campaigns', {
    headers: qoderCampaignHeaders(cred),
    timeoutMs: 20_000,
  });
  if (!r.res.ok || !r.json) {
    throw new Error(`Qoder 活动列表查询失败：HTTP ${r.res.status} ${String(r.text || '').slice(0, 120)}`);
  }
  return { ...qoderCampaignState(r.json), showCampaign: r.json.showCampaign === true };
}

/** 领取一个活动的奖励（官方幂等：重复领取返回 replayed=true）。 */
export async function claimQoderCampaign(acc, campaignId, { onRefresh, amount = 0 } = {}) {
  const cred = await ensureCredential(acc, { onRefresh });
  const region = normRegion(cred.region);
  const r = await fetchOpenApi(region, `/sash/api/v1/me/campaigns/${encodeURIComponent(campaignId)}/claim`, {
    method: 'POST',
    headers: { ...qoderCampaignHeaders(cred), 'Content-Type': 'application/json' },
    body: '{}',
    timeoutMs: 20_000,
  });
  let json = r.json;
  if (!json && r.text) { try { json = JSON.parse(r.text); } catch { /* 非 JSON 错误页 */ } }
  if (!r.res.ok && !json) return { result: 'FAILED', credit: 0, message: `HTTP ${r.res.status}` };
  return classifyClaimResponse(json || {}, Number(amount) || 0);
}

/**
 * 跑一轮 Qoder 签到：领取所有 CLAIMABLE 的 Credits 活动。
 * 返回与 WorkBuddy /checkin 同形的单账号结论：
 *   { result: 'CLAIMED' | 'ALREADY' | 'NONE' | 'FAILED', credit, message }
 */
export async function qoderCheckin(acc, { onRefresh } = {}) {
  const st = await fetchQoderCampaigns(acc, { onRefresh });
  const list = Array.isArray(st.campaigns) ? st.campaigns : [];
  const claimable = list.filter((c) => String(c.claimStatus || '').toUpperCase() === 'CLAIMABLE');
  const claimedList = list.filter((c) => String(c.claimStatus || '').toUpperCase() === 'CLAIMED');
  if (!claimable.length) {
    if (claimedList.length) return { result: 'ALREADY', credit: 0, message: '今日已签' };
    return { result: 'NONE', credit: 0, message: '暂无可领取的签到活动' };
  }
  let earned = 0;
  let claimedCount = 0;
  let alreadyCount = 0;
  let lastErr = '';
  for (const c of claimable) {
    const amount = Number(c?.benefit?.amount) || 0;
    let r;
    try {
      r = await claimQoderCampaign(acc, c.campaignId, { onRefresh, amount });
    } catch (e) {
      r = { result: 'FAILED', credit: 0, message: String(e?.message || e) };
    }
    if (r.result === 'CLAIMED') {
      claimedCount++;
      earned += Number(r.credit) || amount;
    } else if (r.result === 'ALREADY') {
      alreadyCount++;
    } else {
      lastErr = r.message || lastErr;
    }
  }
  if (claimedCount) {
    const title = campaignTitle(claimable[0]);
    return {
      result: 'CLAIMED',
      credit: earned,
      message: `签到成功 +${earned} Credits（${title}）`,
    };
  }
  if (alreadyCount) return { result: 'ALREADY', credit: 0, message: '今日已签' };
  return { result: 'FAILED', credit: 0, message: lastErr || '签到失败' };
}

// ── 对话 ────────────────────────────────────────────────────────────────

function extractText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (item && typeof item === 'object') {
        if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        else if (typeof item.text === 'string') parts.push(item.text);
      }
    }
    return parts.join('\n');
  }
  return String(content);
}

/**
 * 把 OpenAI 风格的 messages 变成 Qoder 的形状：
 *   · 把 role:"system" 提到顶层 `system` 字段（Qoder 不接受 messages 里的 system）
 *   · 纯文本 content 摊平成字符串
 *   · 带图片时保留 OpenAI image_url blocks
 */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return { messages: [], systemText: '' };
  const systemParts = [];
  const out = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system') {
      const t = extractText(msg.content);
      if (t) systemParts.push(t);
      continue;
    }
    const cloned = { ...msg };
    cloned.content = normalizeContent(msg.content);
    out.push(cloned);
  }
  return { messages: out, systemText: systemParts.join('\n\n') };
}

function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) return String(content);

  const blocks = [];
  const textParts = [];
  let hasImage = false;
  const pushText = (t) => {
    if (!t) return;
    if (hasImage || blocks.length) blocks.push({ type: 'text', text: t });
    else textParts.push(t);
  };
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
      if (url) {
        blocks.push({ type: 'image_url', image_url: { url } });
        hasImage = true;
      }
    } else if (typeof item.text === 'string' && item.text) {
      pushText(item.text);
    }
  }
  if (!hasImage) return textParts.join('\n');
  if (textParts.length) blocks.unshift({ type: 'text', text: textParts.join('\n') });
  return blocks;
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return extractText(m.content);
  }
  return '';
}

function sha16(prefix, ...parts) {
  const h = crypto.createHash('sha256');
  h.update(prefix);
  for (const p of parts) {
    h.update('\0');
    h.update(String(p ?? ''));
  }
  return h.digest('hex').slice(0, 16);
}

function stableChatRecordId(model, messages, tools, maxTokens) {
  const h = crypto.createHash('sha256');
  h.update('qoder-record\0');
  h.update(String(model));
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role) { h.update('\0'); h.update(m.role); }
    if (typeof m.content === 'string' && m.content) { h.update('\0'); h.update(m.content); }
    else if (Array.isArray(m.content)) {
      h.update('\0');
      try { h.update(JSON.stringify(m.content)); } catch { /* ignore */ }
    }
  }
  if (tools) { h.update('\0'); try { h.update(JSON.stringify(tools)); } catch { /* ignore */ } }
  h.update(`\0mt=${maxTokens}`);
  return h.digest('hex').slice(0, 16);
}

function truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? `${str.slice(0, n)}...` : str;
}

/** 构造 Qoder `agent_chat_generation` 的请求体（纯数据，便于离线单测）。 */
export function buildQoderPayload({
  qoderKey,
  modelConfig,
  normMsgs,
  systemText,
  lastUser,
  tools,
  parameters,
  recordId,
  sessionId,
}) {
  return {
    request_id: crypto.randomUUID(),
    request_set_id: recordId,
    chat_record_id: recordId,
    session_id: sessionId,
    stream: true,
    chat_task: 'FREE_INPUT',
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    session_type: 'qodercli',
    agent_id: 'agent_common',
    task_id: 'common',
    code_language: '',
    chat_prompt: '',
    image_urls: null,
    aliyun_user_type: '',
    system: systemText,
    messages: normMsgs,
    tools: Array.isArray(tools) ? tools : [],
    parameters,
    chat_context: {
      chatPrompt: '',
      imageUrls: null,
      extra: {
        context: [],
        modelConfig: { key: qoderKey, is_reasoning: !!modelConfig.is_reasoning },
        originalContent: lastUser,
      },
      features: [],
      text: lastUser,
    },
    model_config: modelConfig,
    business: {
      product: 'cli',
      // 与 Cosy-Version 同源（别再写死旧版本号 —— 模板里残留的 0.1.43 就是坑）
      version: QODER_IDE_VERSION,
      type: 'agent',
      stage: 'start',
      id: crypto.randomUUID(),
      name: truncate(lastUser, 30),
      begin_at: Date.now(),
      // 上游计费归因读 business.model_key；缺了它，kmodel_latest 这类新模型会被
      // 后台静默记成 auto（qoder2api-hub #119 实测：补上后按正确 key 计费）。
      model_key: qoderKey,
    },
  };
}

/**
 * 调 Qoder 对话接口（流式）。返回 fetch Response（SSE，未解包）。
 * 调用方负责读取/解包 `{statusCodeValue, body}` 信封（见 routes.mjs 的 pipe）。
 *
 * @param acc   Qoder 账号（已 ensureCredential）
 * @param opts  { model, messages, tools, max_tokens, onRefresh }
 */
export async function sendChat(acc, opts) {
  const { model, messages = [], tools = null, max_tokens: maxTokensIn } = opts || {};
  const qoderKey = String(model || '');
  if (!qoderKey) throw new Error('缺少模型名');

  const catalog = await fetchCatalog(acc, { onRefresh: opts.onRefresh });
  let modelConfig = catalog?.rawConfigs?.get(qoderKey) || null;
  if (!modelConfig) modelConfig = getQoderStaticModelConfig(qoderKey);
  if (!modelConfig) {
    throw new Error(`Qoder 不认识模型 "${qoderKey}"（先刷新模型列表）`);
  }

  const { messages: normMsgs, systemText } = normalizeMessages(messages);
  const lastUser = lastUserText(normMsgs);
  const region = normRegion(acc.region);

  let maxTokens = 32_768;
  const cfgMaxOut = Number(modelConfig.max_output_tokens) || 0;
  if (cfgMaxOut > 0) maxTokens = cfgMaxOut;
  if (typeof maxTokensIn === 'number' && maxTokensIn > 0 && maxTokensIn < maxTokens) maxTokens = maxTokensIn;

  // 思考档位：上游对不支持的档位**不报错、只静默用默认档**（qoder2api-hub 实测），
  // 所以这里先按目录归一化。'' / 未传 → 不下发（上游用默认档）。
  const effort = normalizeQoderEffort(modelConfig, opts.reasoning_effort);

  // 上下文档位：用户 2026-12-30 要求「默认直接用最大档」→ 不看 prompt 大小，一律取
  // context_config 的最大档（1M）。resolveQoderTier('max') 返回 largest；
  // 没有 context_config 的模型返回 null（维持现状）。
  const promptTokens = estimatePromptTokens({ system: systemText, messages: normMsgs, tools });
  const tier = resolveQoderTier(modelConfig, promptTokens, 'max');

  const recordId = stableChatRecordId(qoderKey, normMsgs, tools, maxTokens);
  const sessionId = sha16('qoder-session', acc.userId, qoderKey);

  const parameters = { max_tokens: maxTokens };
  if (effort) parameters.reasoning_effort = effort;

  const payload = buildQoderPayload({
    qoderKey,
    modelConfig,
    normMsgs,
    systemText,
    lastUser,
    tools,
    parameters,
    recordId,
    sessionId,
  });
  if (tier) applyQoderTier(payload, tier);

  const url = qoderChatUrlEncoded(region);
  const encodedBody = Buffer.from(qoderEncodeBody(Buffer.from(JSON.stringify(payload), 'utf8')), 'latin1');

  let cosyHeaders;
  try {
    cosyHeaders = buildCosyHeaders(encodedBody, url, cosyCreds(acc));
  } catch (e) {
    const err = new Error(`Qoder 签名失败：${e?.message || e}`);
    err.status = 401;
    throw err;
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Model-Key': qoderKey,
    'X-Model-Source': modelConfig.source || 'system',
    // gzip 会破坏 COSY 签名校验；必须 identity
    'Accept-Encoding': 'identity',
    ...cosyHeaders,
  };

  const res = await fetch(url, { method: 'POST', headers, body: encodedBody });
  return { res, modelKey: qoderKey };
}

/** 测试用导出（不参与线上路径）。 */
export const __test__ = { entryMeta, buildQoderPayload, normalizeQoderEffort };

