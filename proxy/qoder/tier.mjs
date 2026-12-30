/**
 * Qoder 的「上下文档位」与「思考档位」处理（纯函数，无 I/O）。
 *
 * 为什么需要（2026-12-30 实测国内版目录）：
 *   · 每个模型的 `context_config` 写着可选档位（200K / 400K / 1M），而
 *     `max_input_tokens` 只是「官方客户端当前选中的档位」——大多数模型是 180K，
 *     dmodel 甚至只有 96K。我们按 180K 发，长会话会被上游拒。
 *     官方 IDE 有档位选择器，我们（qodercli 形态）没有 —— 这里按 prompt 估算
 *     自动升到「刚好装得下的最小档」，并镜像到官方客户端写的三个位置。
 *   · `thinking_config` 里写着该模型真正支持的思考档位（efforts）与默认档。
 *     上游对**不支持的档位不报错，只静默用默认档**（qoder2api-hub 实测），
 *     所以用户选了不合法的档位时要先归一化（最近合法档；距离相同偏默认档）。
 *
 * 参考实现思路：decolua/9router open-sse/shared/qoder/contextTier.js（MIT）
 * 与 shuishuipingan/qoder2api-hub 的 reasoning_effort 归一化（MIT）。
 * 本文件是为本项目重写的精简版（不拷原码），放在 proxy/ 而不是 lib/qoder/
 * ——lib/qoder 是从 9router 移植的协议快照，只删不改。
 */

const TIERS_HEADROOM = 0.15; // 估算留 15% 余量，避免刚过阈值又不够
const EFFORT_RANK = { minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const CJK_RE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/** "200K" / "1M" / 204800 / 204800 → 整数 token（解析不了返回 0）。 */
export function parseTierTokens(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  if (typeof value !== 'string') return 0;
  const m = value.trim().toUpperCase().match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) return 0;
  const mult = m[2] === 'M' ? 1_000_000 : m[2] === 'K' ? 1_000 : 1;
  const n = Math.floor(Number(m[1]) * mult);
  return n > 0 ? n : 0;
}

function tierLabel(name, tokens) {
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

/**
 * 把 `context_config` 规整成按 token 升序的数组。
 * 兼容两种形态：对象映射 `{ "200K": { token_count, is_default } }`（国内版实测）
 * 与数组 `[{ name, token_count | tokenCount | max_input_tokens, is_default }]`。
 */
export function getQoderTiers(modelConfig) {
  const cfg = modelConfig?.context_config ?? modelConfig?.contextConfig;
  if (!cfg || typeof cfg !== 'object') return [];
  const entries = Array.isArray(cfg)
    ? cfg
    : Object.entries(cfg).map(([name, v]) => ({ name, ...(v && typeof v === 'object' ? v : {}) }));
  const byCount = new Map();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const tokens = parseTierTokens(
      e.token_count ?? e.tokenCount ?? e.max_input_tokens ?? e.maxInputTokens ?? e.context_length ?? e.contextLength,
    );
    if (!tokens) continue;
    const isDefault = e.is_default === true || e.isDefault === true || e.default === true;
    const prev = byCount.get(tokens);
    byCount.set(tokens, {
      name: tierLabel(prev?.name ?? e.name ?? e.label ?? e.display_name, tokens),
      tokenCount: tokens,
      isDefault: (prev?.isDefault || false) || isDefault,
    });
  }
  return [...byCount.values()].sort((a, b) => a.tokenCount - b.tokenCount);
}

/** 最大档的 token 数（没有 context_config → 0）。「默认最大档」唯一取值处。 */
export function maxQoderTierTokens(modelConfig) {
  const tiers = getQoderTiers(modelConfig);
  return tiers.length ? tiers[tiers.length - 1].tokenCount : 0;
}

/** 粗略的 prompt 大小估算：中日韩字符 ≈ 1 token/字，其余 ≈ 4 字符/token。 */
export function estimatePromptTokens({ system = '', messages = [], tools = null } = {}) {
  let text = '';
  try {
    text = JSON.stringify({ system, messages, tools: tools || [] }) || '';
  } catch {
    return 0;
  }
  const cjk = (text.match(CJK_RE) || []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/**
 * 决定这次请求要不要升档。
 * 返回 `{ name, tokenCount, isDefault }`（要升到该档）或 `null`（保持现状）。
 *
 * preference：'auto'（默认，按估算升档）| 'max' | 'default' | 档位名（"1M"/"400K"）。
 */
export function resolveQoderTier(modelConfig, promptTokens, preference = 'auto') {
  const tiers = getQoderTiers(modelConfig);
  if (!tiers.length) return null;
  const largest = tiers[tiers.length - 1];
  const def = tiers.find((t) => t.isDefault) || tiers[0];
  const mode = String(preference || 'auto').trim();

  if (mode.toLowerCase() === 'max') return largest;
  if (mode.toLowerCase() === 'default') return def;
  if (mode.toLowerCase() !== 'auto') {
    const wanted = mode.replace(/\s+/g, '').toUpperCase();
    const asCount = parseTierTokens(wanted);
    const named = tiers.find((t) => t.name.replace(/\s+/g, '').toUpperCase() === wanted || (asCount && t.tokenCount === asCount));
    if (named) return named;
    // 未知档位名 → 退回 auto，别把请求搞挂
  }

  const currentMax = parseTierTokens(modelConfig?.max_input_tokens ?? modelConfig?.maxInputTokens) || def.tokenCount;
  const need = Math.ceil((Number(promptTokens) || 0) * (1 + TIERS_HEADROOM));
  if (need <= currentMax) return null;
  const fit = tiers.find((t) => t.tokenCount >= need && t.tokenCount > currentMax);
  const tier = fit || largest;
  if (tier.tokenCount <= currentMax) return null;
  return tier;
}

/**
 * 把档位写进出站 payload —— 镜像官方 IDE 写的三个位置：
 *   parameters.context_length
 *   chat_context.extra.ideModelConfigOverride.max_input_tokens
 *   model_config.max_input_tokens
 */
export function applyQoderTier(payload, tier) {
  if (!payload || !tier?.tokenCount) return payload;
  payload.parameters = { ...(payload.parameters || {}), context_length: tier.tokenCount };
  payload.chat_context = payload.chat_context || {};
  payload.chat_context.extra = {
    ...(payload.chat_context.extra || {}),
    ideModelConfigOverride: {
      ...(payload.chat_context.extra?.ideModelConfigOverride || {}),
      max_input_tokens: tier.tokenCount,
    },
  };
  if (payload.model_config && typeof payload.model_config === 'object') {
    payload.model_config = { ...payload.model_config, max_input_tokens: tier.tokenCount };
  }
  return payload;
}

/**
 * 读取 `thinking_config`：该模型支持哪些思考档位、默认哪档、能否关闭。
 * 没有配置（如 router 型 auto）返回 `{ hasConfig: false, canDisable: false, efforts: [], defaultEffort: '' }`。
 */
export function getQoderThinking(modelConfig) {
  const tc = modelConfig?.thinking_config;
  if (!tc || typeof tc !== 'object') {
    return { hasConfig: false, canDisable: false, efforts: [], defaultEffort: '' };
  }
  const enabled = tc.enabled && typeof tc.enabled === 'object' ? tc.enabled : null;
  const efforts = Object.keys(enabled?.efforts && typeof enabled.efforts === 'object' ? enabled.efforts : {});
  let defaultEffort = '';
  if (enabled?.efforts) {
    for (const [k, v] of Object.entries(enabled.efforts)) {
      if (v && typeof v === 'object' && v.is_default === true) { defaultEffort = k; break; }
    }
  }
  if (!defaultEffort && efforts.length && enabled?.is_default === true) defaultEffort = efforts[0];
  const canDisable = Object.prototype.hasOwnProperty.call(tc, 'disabled');
  const hasConfig = canDisable || efforts.length > 0 || enabled !== null;
  return { hasConfig, canDisable, efforts, defaultEffort };
}

/**
 * 把用户请求的思考档位归一化成上游认的取值。
 *   ''（没请求）          → null（不下发，由上游用默认档）
 *   none/off/disabled     → 'none'（关闭思考）—— 但目录说「不能关」时降到最低档
 *                           （GLM-5.3 这类模型对关闭思考直接回 400，实测）
 *   合法档位               → 原样
 *   不合法档位             → 最近合法档（距离相同偏向模型默认档）
 *   只有开关没有档位表     → null（上游会忽略档位；none 仍保留）
 *   没有 thinking_config   → 原样透传（auto 之类的路由模型不猜）
 */
export function normalizeQoderEffort(modelConfig, requestedRaw) {
  const raw = String(requestedRaw ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'none' || raw === 'off' || raw === 'disabled' || raw === 'false') {
    const th = getQoderThinking(modelConfig);
    if (!th.hasConfig) return 'none';
    if (th.canDisable) return 'none';
    if (!th.efforts.length) return null;
    const lowest = [...th.efforts].sort((a, b) => (EFFORT_RANK[a] ?? 99) - (EFFORT_RANK[b] ?? 99))[0];
    return lowest || null;
  }
  const mapped = raw === 'auto' ? '' : raw;
  if (!mapped) return null;

  const th = getQoderThinking(modelConfig);
  if (!th.hasConfig) return mapped; // 目录没给思考配置（如 auto）→ 不猜，原样透传
  if (!th.efforts.length) return null; // 只有开关、没档位表 → 不下发档位
  if (th.efforts.includes(mapped)) return mapped;

  const wantRank = EFFORT_RANK[mapped];
  if (wantRank === undefined) return null; // 认不出的写法，别硬发
  const preferred = th.defaultEffort && th.efforts.includes(th.defaultEffort) ? th.defaultEffort : null;
  let best = null;
  let bestDist = Infinity;
  for (const e of th.efforts) {
    const r = EFFORT_RANK[e];
    if (r === undefined) continue;
    const dist = Math.abs(r - wantRank);
    // 距离更近就换；距离相同偏向目录默认档（上游就是这么选档的）
    if (dist < bestDist || (dist === bestDist && e === preferred)) {
      best = e;
      bestDist = dist;
    }
  }
  return best;
}
