#!/usr/bin/env node
/**
 * Qoder 上下文档位 / 思考档位 / 目录元数据 / 请求体归因字段的离线单测。
 *
 * 这一层全是「上游不报错、但悄悄做别的事」的坑：
 *   · 超出默认档会被拒 → 要按 prompt 估算自动升档
 *   · 不支持的思考档位不报错、静默用默认档 → 要先归一化
 *   · business 缺 model_key 会按 auto 计费 → 必须钉住
 *
 *   node proxy/tests/qoder-tier.test.cjs
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const QODER = path.join(__dirname, '..', '..', 'proxy', 'qoder');
const imp = (f) => import(pathToFileURL(path.join(QODER, f)).href);

// 实测国内版目录 qmodel_38max 的形状（2026-12-30）
const CFG_38MAX = {
  key: 'qmodel_38max',
  display_name: 'Qwen3.8-Max',
  is_reasoning: true,
  max_input_tokens: 180000,
  price_factor: 0.5,
  context_config: {
    '1M': { token_count: 1000000 },
    '200K': { token_count: 200000, is_default: true },
    '400K': { token_count: 400000 },
  },
  thinking_config: {
    disabled: {},
    enabled: {
      efforts: { xhigh: {}, low: {}, medium: { is_default: true } },
      is_default: true,
    },
  },
};

const CFG_AUTO = { key: 'auto', display_name: 'Auto', is_reasoning: true, max_input_tokens: 200000 };
const CFG_GLM = {
  key: 'gmodel',
  display_name: 'GLM-5.3',
  is_reasoning: true,
  max_input_tokens: 180000,
  context_config: { '200K': { token_count: 200000, is_default: true }, '1M': { token_count: 1000000 } },
  thinking_config: { enabled: { efforts: { high: { is_default: true }, low: {}, max: {} }, is_default: true } },
};
const CFG_ONOFF = {
  key: 'qmodel',
  is_reasoning: false,
  max_input_tokens: 180000,
  thinking_config: { disabled: {}, enabled: { is_default: true } },
};

(async () => {
  const tier = await imp('tier.mjs');
  const api = await imp('api.mjs');
  const T = api.__test__;

  console.log('=== parseTierTokens ===');
  ok('"200K" → 200000', tier.parseTierTokens('200K') === 200000);
  ok('"1M" → 1000000', tier.parseTierTokens('1M') === 1000000);
  ok('数字直传', tier.parseTierTokens(400000) === 400000);
  ok('解析不了 → 0', tier.parseTierTokens('abc') === 0 && tier.parseTierTokens(null) === 0);

  console.log('=== getQoderTiers（对象映射 / 数组两种形态） ===');
  const tiers = tier.getQoderTiers(CFG_38MAX);
  ok('对象映射 → 升序 3 档', tiers.length === 3, JSON.stringify(tiers));
  ok('大小顺序 200K/400K/1M',
    tiers[0].tokenCount === 200000 && tiers[1].tokenCount === 400000 && tiers[2].tokenCount === 1000000);
  ok('默认档标记在 200K', tiers[0].isDefault === true && tiers[1].isDefault === false);
  ok('档位名保留原文', tiers[0].name === '200K' && tiers[2].name === '1M');
  const arrTiers = tier.getQoderTiers({
    context_config: [{ token_count: '400K', is_default: true }, { max_input_tokens: 1000000 }],
  });
  ok('数组形态也能读', arrTiers.length === 2 && arrTiers[0].tokenCount === 400000 && arrTiers[0].isDefault === true);
  ok('没有 context_config → []', tier.getQoderTiers(CFG_AUTO).length === 0 && tier.getQoderTiers(null).length === 0);
  ok('maxQoderTierTokens → 最大档 1M', tier.maxQoderTierTokens(CFG_38MAX) === 1000000);
  ok('maxQoderTierTokens: 无档位 → 0', tier.maxQoderTierTokens(CFG_AUTO) === 0);

  console.log('=== estimatePromptTokens ===');
  ok('CJK 字符 ≈ 1 token/字（比同长度 ASCII 多）',
    tier.estimatePromptTokens({ messages: [{ role: 'user', content: '中'.repeat(400) }] }) >
    tier.estimatePromptTokens({ messages: [{ role: 'user', content: 'a'.repeat(400) }] }));

  console.log('=== resolveQoderTier（auto 升档） ===');
  ok('短 prompt 不升档（留在默认 180K）', tier.resolveQoderTier(CFG_38MAX, 1000) === null);
  ok('170K 估算 → 升到 200K', (() => {
    const t = tier.resolveQoderTier(CFG_38MAX, 170000);
    return t && t.name === '200K';
  })());
  ok('190K 估算 → 200K 装不下，升 400K', (() => {
    const t = tier.resolveQoderTier(CFG_38MAX, 190000);
    return t && t.tokenCount === 400000;
  })());
  ok('1.2M 估算 → 兜底最大档 1M', (() => {
    const t = tier.resolveQoderTier(CFG_38MAX, 1200000);
    return t && t.tokenCount === 1000000;
  })());
  ok('没有档位的模型 → null', tier.resolveQoderTier(CFG_AUTO, 999999) === null);
  ok('已是最大档 → 不再升', tier.resolveQoderTier({ ...CFG_38MAX, max_input_tokens: 1000000 }, 2000000) === null);
  ok('forced max → 最大档', tier.resolveQoderTier(CFG_38MAX, 10, 'max').tokenCount === 1000000);
  ok('forced default → 默认档', tier.resolveQoderTier(CFG_38MAX, 10, 'default').tokenCount === 200000);
  ok('forced 档位名 "400K"', tier.resolveQoderTier(CFG_38MAX, 10, '400K').tokenCount === 400000);
  ok('未知档位名 → 退回 auto（短 prompt 不升）', tier.resolveQoderTier(CFG_38MAX, 10, '9M') === null);

  console.log('=== applyQoderTier（镜像官方 IDE 的 3 个位置） ===');
  const payload = {
    parameters: { max_tokens: 32768 },
    chat_context: { extra: { context: [], modelConfig: { key: 'qmodel_38max' } } },
    model_config: { ...CFG_38MAX },
  };
  tier.applyQoderTier(payload, { name: '1M', tokenCount: 1000000 });
  ok('parameters.context_length', payload.parameters.context_length === 1000000);
  ok('chat_context.extra.ideModelConfigOverride.max_input_tokens',
    payload.chat_context.extra.ideModelConfigOverride.max_input_tokens === 1000000);
  ok('model_config.max_input_tokens', payload.model_config.max_input_tokens === 1000000);
  ok('原 parameters.max_tokens 保留', payload.parameters.max_tokens === 32768);
  ok('原 modelConfig 保留', payload.chat_context.extra.modelConfig.key === 'qmodel_38max');
  const noop = { parameters: { max_tokens: 1 } };
  ok('无档位时不动 payload', tier.applyQoderTier(noop, null) === noop && !('context_length' in noop.parameters));

  console.log('=== normalizeQoderEffort（归一化） ===');
  ok('空 → null（不下发，用上游默认档）', tier.normalizeQoderEffort(CFG_38MAX, '') === null && tier.normalizeQoderEffort(CFG_38MAX, undefined) === null);
  ok('none → none（关闭思考）', tier.normalizeQoderEffort(CFG_38MAX, 'none') === 'none');
  ok('不能关闭思考的模型（GLM）→ none 降为最低档 low（否则上游 400）',
    tier.normalizeQoderEffort(CFG_GLM, 'none') === 'low');
  ok('off / disabled 也认', tier.normalizeQoderEffort(CFG_38MAX, 'off') === 'none' && tier.normalizeQoderEffort(CFG_38MAX, 'disabled') === 'none');
  ok('合法档位原样', tier.normalizeQoderEffort(CFG_38MAX, 'low') === 'low' && tier.normalizeQoderEffort(CFG_38MAX, 'xhigh') === 'xhigh');
  ok('high → medium（38max 没有 high，最近且撞默认档）', tier.normalizeQoderEffort(CFG_38MAX, 'high') === 'medium');
  ok('max → xhigh（38max）', tier.normalizeQoderEffort(CFG_38MAX, 'max') === 'xhigh');
  ok('GLM: medium → high（最近合法档）', tier.normalizeQoderEffort(CFG_GLM, 'medium') === 'high');
  ok('GLM: xhigh → high（与 high/max 等距，撞默认档 → high）',
    tier.normalizeQoderEffort(CFG_GLM, 'xhigh') === 'high');
  ok('38max: minimal → low（最近合法档）', tier.normalizeQoderEffort(CFG_38MAX, 'minimal') === 'low');
  ok('只有开关没档位表 → null（除了 none）',
    tier.normalizeQoderEffort(CFG_ONOFF, 'high') === null && tier.normalizeQoderEffort(CFG_ONOFF, 'none') === 'none');
  ok('没有 thinking_config（auto）→ 原样透传',
    tier.normalizeQoderEffort(CFG_AUTO, 'high') === 'high');
  ok('认不出的写法 → null', tier.normalizeQoderEffort(CFG_38MAX, 'ultra') === null);

  console.log('=== entryMeta（目录元数据映射） ===');
  const meta = T.entryMeta(CFG_38MAX);
  ok('priceFactor = 0.5', meta.priceFactor === 0.5 && meta.isFree === false);
  ok('thinking efforts + 默认档',
    meta.thinking.efforts.join('|') === 'xhigh|low|medium' && meta.thinking.defaultEffort === 'medium',
    JSON.stringify(meta.thinking));
  ok('canDisable = true（有 disabled 键）', meta.thinking.canDisable === true);
  ok('tiers 3 档且 200K 是默认', meta.tiers.length === 3 && meta.tiers[0].isDefault === true);
  ok('无 context_config 模型 → tiers []', T.entryMeta(CFG_AUTO).tiers.length === 0);
  ok('无 thinking_config 模型 → hasConfig false',
    T.entryMeta(CFG_AUTO).thinking.hasConfig === false && T.entryMeta(CFG_AUTO).thinking.efforts.length === 0);
  ok('is_free=true / price_factor 0 → isFree',
    T.entryMeta({ price_factor: 0, is_free: true }).isFree === true);
  ok('price_factor 缺失 → priceFactor null（不编造）',
    T.entryMeta({ key: 'x' }).priceFactor === null);
  const promoMeta = T.entryMeta({
    ...CFG_38MAX,
    promotion: {
      active: false,
      badge: { zh: '错峰 4 折' },
      discount_factor: 0.4,
      before_promotion_price_factor: 0.5,
      window_start: '22:00',
      window_end: '08:00',
    },
  });
  ok('promotion 提取 badge/折扣/窗口',
    promoMeta.promotion.badge === '错峰 4 折' &&
    promoMeta.promotion.discountFactor === 0.4 &&
    promoMeta.promotion.windowStart === '22:00' && promoMeta.promotion.active === false);
  ok('无 promotion → null', T.entryMeta(CFG_38MAX).promotion === null);

  console.log('=== buildQoderPayload（计费归因 / 参数 / 档位） ===');
  const baseArgs = {
    qoderKey: 'kmodel_latest',
    modelConfig: CFG_38MAX,
    normMsgs: [{ role: 'user', content: 'hi' }],
    systemText: '',
    lastUser: 'hi',
    tools: null,
    parameters: { max_tokens: 32768, reasoning_effort: 'medium' },
    recordId: 'rec123',
    sessionId: 'sess456',
  };
  const body = T.buildQoderPayload(baseArgs);
  ok('business.model_key = 上游 key', body.business.model_key === 'kmodel_latest');
  ok('business.version 与 Cosy-Version 同源（1.0.0）', body.business.version === '1.0.0');
  ok('business 保留旧字段（id/name/begin_at/product/type/stage）',
    ['id', 'name', 'begin_at', 'product', 'type', 'stage'].every((k) => k in body.business));
  ok('business.name 截断到 30 字', body.business.name === 'hi');
  ok('parameters.reasoning_effort 落位', body.parameters.reasoning_effort === 'medium');
  ok('model_config.key 与 business.model_key 一致',
    body.model_config.key === 'qmodel_38max' && body.business.model_key === 'kmodel_latest');
  const noEffortBody = T.buildQoderPayload({ ...baseArgs, parameters: { max_tokens: 32768 } });
  ok('没选档位就不带 reasoning_effort', !('reasoning_effort' in noEffortBody.parameters));

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})();
