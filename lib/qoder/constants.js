/**
 * Qoder API constants.
 *
 * ⚠️ 快照说明 —— 本文件不是手写的协议研究，是从成熟项目移植的快照：
 *   repo   decolua/9router @ e6214d74f5830fb8f2301cdf449d471031f0e154 (2026-12-22)
 *   path   open-sse/shared/qoder/constants.js
 *   license MIT（原版权见 THIRD-PARTY-NOTICES.md）
 *   来源链 9router → CLIProxyAPIPlus (kaitranntt) internal/auth/qoder/*
 *
 * 改动原则：**只删不改**。删掉本项目用不到的部分（attachments / contextTier /
 * queue 等），保留端点、COSY 常量、RSA 公钥这些「协议真相」。
 * 上游若改协议，对照 9router 的更新人工比对（同 lib/host-heartbeat 的流程）。
 */

export const QODER_REGION_INTL = 'intl';
export const QODER_REGION_CN = 'cn';

/**
 * 两个站点（intl / cn）的并行端点：
 *   intl (qoder)                 CN (qoder-cn)
 *   openapi.qoder.sh             openapi.qoder.com.cn   — 设备流 + userinfo + quota usage
 *   center.qoder.sh              gateway.qoder.com.cn   — token refresh（device token 返 403，best-effort）
 *   api3.qoder.sh                gateway.qoder.com.cn   — 推理（chat）+ model list，需要 COSY 签名
 *   qoder.com/device             qoder.com.cn/device    — 设备授权的浏览器落地页
 * 路径后缀两区完全相同，只有 host 不同。
 */
const QODER_REGION_BASES = {
  [QODER_REGION_INTL]: {
    chat: 'https://api3.qoder.sh',
    chatAlt: 'https://api2.qoder.sh',
    openApi: 'https://openapi.qoder.sh',
    center: 'https://center.qoder.sh',
    login: 'https://qoder.com/device/selectAccounts',
    website: 'https://qoder.com',
  },
  [QODER_REGION_CN]: {
    chat: 'https://gateway.qoder.com.cn',
    chatAlt: 'https://gateway.qoder.com.cn',
    openApi: 'https://openapi.qoder.com.cn',
    center: 'https://gateway.qoder.com.cn',
    login: 'https://qoder.com.cn/device/selectAccounts',
    website: 'https://qoder.com.cn',
  },
};

/** Region base URLs; unknown region falls back to intl. */
export function qoderRegionBases(region) {
  return QODER_REGION_BASES[region] || QODER_REGION_BASES[QODER_REGION_INTL];
}

export function qoderOpenApiBase(region) {
  return qoderRegionBases(region).openApi;
}

/**
 * openapi 的候选基址（按顺序试，第一个成功的记住）。
 * ⚠️ 区域差异（qoder2api-hub 2026-12 实测）：
 *   · CN：openapi.qoder.com.cn 为主，gateway.qoder.com.cn 为回退
 *   · intl：新版客户端把 openapi 指到 api.qoder.sh，旧的 openapi.qoder.sh 仍可用
 * 只认一个会在一侧失效时整个额度/用户信息挂掉。
 */
export function qoderOpenApiCandidates(region) {
  const r = region === QODER_REGION_INTL ? QODER_REGION_INTL : QODER_REGION_CN;
  if (r === QODER_REGION_INTL) {
    return ['https://api.qoder.sh', 'https://openapi.qoder.sh'];
  }
  return ['https://openapi.qoder.com.cn', 'https://gateway.qoder.com.cn'];
}

export function qoderDeviceTokenUrl(region) {
  return `${qoderOpenApiBase(region)}/api/v1/deviceToken/poll`;
}

export function qoderUserInfoUrl(region) {
  return `${qoderOpenApiBase(region)}/api/v1/userinfo`;
}

export function qoderQuotaUsageUrl(region) {
  return `${qoderOpenApiBase(region)}/api/v2/quota/usage`;
}

export function qoderRefreshTokenUrl(region) {
  return `${qoderRegionBases(region).center}/algo/api/v3/user/refresh_token`;
}

export function qoderLoginUrl(region) {
  return qoderRegionBases(region).login;
}

export function qoderWebsiteUrl(region) {
  return qoderRegionBases(region).website;
}

/**
 * PAT (Personal Access Token, `pt-...`) → 短期 job token (`jt-...`) 交换。
 * PAT 不能直接做 COSY 签名，必须先交换。本端点**不是** COSY 签名（普通 JSON POST）。
 */
export function qoderJobTokenExchangeUrl(region) {
  return `${qoderOpenApiBase(region)}/api/v1/jobToken/exchange`;
}

// ── 推理端点（都在 chat host 的 /algo 下，全部 COSY 签名）──────────────
export const QODER_CHAT_SIG_PATH = '/api/v2/service/pro/sse/agent_chat_generation';

export function qoderChatUrl(region) {
  return `${qoderRegionBases(region).chat}/algo${QODER_CHAT_SIG_PATH}?FetchKeys=llm_model_result&AgentId=agent_common`;
}

export function qoderChatUrlEncoded(region) {
  return `${qoderChatUrl(region)}&Encode=1`;
}

export function qoderModelListUrl(region) {
  return `${qoderRegionBases(region).chat}/algo/api/v2/model/list`;
}

/**
 * job token（jt-...）在国际站必须走 api2.qoder.sh —— api3 对 jt- 返
 * "Login expired" (403)；device token（dt-...）走 api3。
 * CN 单一网关，所有 token 都走同一个 host。
 */
export function qoderInferenceBase(credentials, region = QODER_REGION_INTL) {
  if (region === QODER_REGION_CN) return QODER_REGION_BASES[QODER_REGION_CN].chat;
  const raw = credentials?.accessToken || credentials?.apiKey;
  if (typeof raw === 'string' && !raw.startsWith('pt-') && raw.startsWith('jt-')) {
    return QODER_REGION_BASES[QODER_REGION_INTL].chatAlt;
  }
  return QODER_REGION_BASES[QODER_REGION_INTL].chat;
}

// ── COSY 常量（签名校验会与这些值比对，不能随意改）────────────────────
export const QODER_IDE_VERSION = '1.0.0';
export const QODER_CLIENT_TYPE = '5';
export const QODER_DATA_POLICY = 'disagree';
export const QODER_LOGIN_VERSION = 'v2';
export const QODER_MACHINE_OS = 'x86_64_windows';
export const QODER_MACHINE_TYPE = '5';

// ── RSA public key for COSY encryption (extracted from Qoder IDE v0.9) ─
export const QODER_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`;

/**
 * 静态 `model_config`：按账号的目录（`/algo/api/v2/model/list`）**经常不下发**
 * 这两个前沿模型（Sonus / Cantus），但 chat 端点照样接受 —— 没有 `model_config`
 * 就发不出去（「model_config ... not yet known」）。目录里有就用目录的，没有才用这个。
 */
const QODER_STATIC_MODEL_CONFIG_BASE = Object.freeze({
  model: '',
  format: 'openai',
  source: 'system',
  url: '',
});

export const QODER_STATIC_MODEL_CONFIGS = Object.freeze({
  smodel: Object.freeze({
    ...QODER_STATIC_MODEL_CONFIG_BASE,
    key: 'smodel',
    display_name: 'Sonus',
    is_vl: true,
    is_reasoning: true,
    max_input_tokens: 180000,
  }),
  cmodel: Object.freeze({
    ...QODER_STATIC_MODEL_CONFIG_BASE,
    key: 'cmodel',
    display_name: 'Cantus',
    is_vl: true,
    is_reasoning: true,
    max_input_tokens: 180000,
  }),
});

/** Static `model_config` for a known key, else null. Returns a fresh copy. */
export function getQoderStaticModelConfig(key) {
  const cfg = QODER_STATIC_MODEL_CONFIGS[key];
  return cfg ? { ...cfg, key } : null;
}
