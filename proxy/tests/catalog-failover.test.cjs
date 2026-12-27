#!/usr/bin/env node
/**
 * 模型目录 / 可用性探测的「账号换号」回归测试。
 *
 * 背景（2026-12-28 实测）：
 *   cn 的「当前账号」是桌面端写入的只读凭据，失效后对目录请求返回 401。
 *   早先 refreshModelIds() 只拿 getCred(region) 一个凭据，没有换号兜底 →
 *   整个区域的目录请求被打死 → 退回内置快照（17 个模型、无上下文、无简介）。
 *   用户看到的是「所有 cn 模型只剩 128000/32000 默认值，简介全没了」。
 *   聊天本身有账号池兜底，所以表现成「能聊天，但模型列表全残」。
 *
 * 这里把 candidateCreds / refreshModelIds / verifyModels 从代理源码里抠出来，
 * 用假的账号、假的 upstream 跑真实逻辑，守住「当前账号 401 → 换下一个账号」。
 *
 *   node proxy/tests/catalog-failover.test.cjs
 */

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const ROOT = path.join(__dirname, '..', '..');
const proxySrc = fs.readFileSync(path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs'), 'utf8');

function extractAsyncFn(src, name) {
  const marker = `async function ${name}(`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name} 未闭合（起点 ${start}）`);
}

const fnCode = [
  extractAsyncFn(proxySrc, 'candidateCreds'),
  extractAsyncFn(proxySrc, 'refreshModelIds'),
  extractAsyncFn(proxySrc, 'verifyModels'),
].join('\n\n');

/** 搭一个最小沙箱：账号、凭据、冷却、upstream 全部可控。 */
function makeEnv({ accounts, creds, fetchModels, probeChat }) {
  const cooled = new Set();
  const logs = [];
  const env = {
    logs,
    cooled,
    modelState: { cn: { catalog: null, ids: null, promotions: [], verified: null } },
    fake: {},
  };
  const params = [
    'log', 'modelState', 'listAccounts', 'pickCurrentAccount', 'credForAccount', 'getCred',
    'isCoolingDown', 'markCooldown', 'isCredentialRejected', 'whyFetchFailed',
    'upstream', 'catalogView', 'creditMultiplierLabel', 'MEDIA_TAGS', 'parsePromotions',
    'isPromotionActive', 'chatBaseOf', 'catalogHeaders', 'MODELS_CATALOG_PATH', 'selectCliModels',
    'fetch', 'AbortSignal', 'prepareChatBody', 'fetchChatRaw', 'verifiedIds',
  ];
  const args = [
    (...a) => logs.push(a.map(String).join(' ')),
    env.modelState,
    async () => accounts,
    async (_region, list) => list[0] || null,   // 「当前账号」= 第一项（失效的那个）
    async (id) => creds[id] || null,
    async () => creds.__single || null,          // 无账号列表时的单凭据回退
    (_region, id) => cooled.has(id),
    (_region, id) => { cooled.add(id); return true; },
    (e) => Number(e?.status) === 401 || Number(e?.status) === 403,
    (e) => String(e?.message || e),
    { fetchModels, probeChat },
    (m) => ({ isMedia: false, mult: 0.5 }),
    (v) => `×${v}`,
    ['image', 'video'],
    (x) => (Array.isArray(x) ? x : []),
    () => true,
    () => 'https://www.codebuddy.cn',
    () => ({}),
    '/v2/enterprises/personal/models',
    (models) => models,
    // 自己的目录请求（兜底路径）：一律 401，模拟失效账号被边缘网关拒绝
    async () => ({ ok: false, status: 401, json: async () => ({}) }),
    AbortSignal,
    (x) => x,
    async () => ({ ok: false, status: 401 }),
    null,
  ];
  const code = fnCode +
    '\nreturn { candidateCreds, refreshModelIds, verifyModels };';
  // eslint-disable-next-line no-new-func
  const fn = new Function(...params, code);
  Object.assign(env.fake, fn(...args));
  return env;
}

const TWO_ACCOUNTS = [
  { id: 'dead-account', accountName: '旧账号', source: 'desktop' },
  { id: 'good-account', accountName: '好账号', source: 'dsh' },
];
const TWO_CREDS = {
  'dead-account': { accessToken: 'token-dead' },
  'good-account': { accessToken: 'token-good' },
};
const GOOD_MODEL = {
  id: 'deepseek-v4.1-flash',
  contextWindow: { defaultLength: 1000000, supportedLengths: [1000000] },
  descriptionZh: '官方简介',
};

function goodFetchModels(cred) {
  if (cred.accessToken === 'token-dead') {
    const e = new Error('workbuddy upstream gateway auth rejection (http 401)');
    e.status = 401;
    throw e;
  }
  return { models: [GOOD_MODEL] };
}
function goodProbeChat(cred) {
  if (cred.accessToken === 'token-dead') return { ok: false, status: 401, body: 'unauthorized' };
  return { ok: true, status: 200, response: { body: { cancel: async () => {} } } };
}

(async () => {
  console.log('=== 当前账号 401 → 目录请求必须换下一个账号 ===');
  {
    const env = makeEnv({
      accounts: TWO_ACCOUNTS,
      creds: TWO_CREDS,
      fetchModels: goodFetchModels,
      probeChat: goodProbeChat,
    });
    const okCatalog = await env.fake.refreshModelIds('cn');
    ok('目录刷新成功（不是退回快照）', okCatalog === true);
    ok('目录已写入 modelState', env.modelState.cn.ids?.has('deepseek-v4.1-flash') === true);
    ok('失效账号被记冷却（session_dead 档）', env.cooled.has('dead-account'),
      [...env.cooled].join(','));
    ok('日志里写明目录来自好账号',
      env.logs.some((l) => l.includes('目录来源：账号「好账号」')),
      env.logs.filter((l) => l.includes('目录')).join(' | '));
    ok('日志里写明换了号',
      env.logs.some((l) => l.includes('凭据被拒') && l.includes('换下一个账号')));

    // 冷却之后候选顺序里失效账号应排到最后（下次不用再白挨一次 401）
    const cands = await env.fake.candidateCreds('cn');
    ok('候选顺序：冷却的排最后',
      cands[0]?.id === 'good-account' && cands[1]?.id === 'dead-account',
      cands.map((c) => c.id).join(' → '));

    console.log('\n=== verifyModels：失效账号 401 不能把模型判成不可用 ===');
    await env.fake.verifyModels('cn');
    ok('模型仍被探测为可用', env.modelState.cn.verified?.has('deepseek-v4.1-flash') === true);
    ok('好模型没进 bad', !env.logs.some((l) => l.includes('不可用：deepseek')), '');
  }

  console.log('\n=== 全部账号 401 → 返回 false（走内置快照，不抛异常）===');
  {
    const env = makeEnv({
      accounts: TWO_ACCOUNTS,
      creds: TWO_CREDS,
      fetchModels: () => { const e = new Error('http 401'); e.status = 401; throw e; },
      probeChat: () => ({ ok: false, status: 401 }),
    });
    const r = await env.fake.refreshModelIds('cn');
    ok('返回 false', r === false);
    ok('catalog 保持为空（外层会走内置快照）', env.modelState.cn.catalog === null);
    ok('两个账号都被记冷却', env.cooled.has('dead-account') && env.cooled.has('good-account'));
    ok('日志有「退回内置快照」', env.logs.some((l) => l.includes('退回内置快照')));
  }

  console.log('\n=== 单凭据兜底（listAccounts 为空）仍然可用 ===');
  {
    const env = makeEnv({
      accounts: [],
      creds: { __single: { accessToken: 'token-single' } },
      fetchModels: () => ({ models: [GOOD_MODEL] }),
      probeChat: () => ({ ok: true, status: 200, response: { body: { cancel: async () => {} } } }),
    });
    const r = await env.fake.refreshModelIds('cn');
    ok('单凭据也能拉到目录', r === true && env.modelState.cn.ids?.has('deepseek-v4.1-flash') === true);
  }

  console.log('\n=== 静态检查：目录/探测不能再只走 getCred 单凭据 ===');
  {
    // 去掉注释再检查（注释里会提到 getCred 这个历史写法）
    const stripComments = (s) => s
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const refreshSrc = stripComments(extractAsyncFn(proxySrc, 'refreshModelIds'));
    const verifySrc = stripComments(extractAsyncFn(proxySrc, 'verifyModels'));
    ok('refreshModelIds 用 candidateCreds', /candidateCreds\(/.test(refreshSrc));
    ok('refreshModelIds 内不再直接调用 getCred(', !/getCred\(/.test(refreshSrc),
      '单凭据会重现「一个坏账号打瘫整区目录」');
    ok('verifyModels 用 candidateCreds', /candidateCreds\(/.test(verifySrc));
    ok('verifyModels 内不再直接调用 getCred(', !/getCred\(/.test(verifySrc));
    const candSrc = extractAsyncFn(proxySrc, 'candidateCreds');
    ok('candidateCreds 取全部账号凭据', /credForAccount\(/.test(candSrc) && /listAccounts\(/.test(candSrc));
    ok('candidateCreds 处理冷却排序', /isCoolingDown\(/.test(candSrc));
  }

  console.log('\n=== 兜底快照也要带上下文/输出（不能全变默认 128000/32000）===');
  {
    const a = proxySrc.indexOf('兜底单模型必须按区域给');
    const b = proxySrc.indexOf('// ── HTTP 服务', a);
    const fallbackSrc = a > 0 && b > a ? proxySrc.slice(a, b) : '';
    ok('找到 modelList 兜底段', fallbackSrc.length > 0);
    ok('兜底段用 catalogView 读快照条目', /catalogView\(snap\)/.test(fallbackSrc));
    ok('兜底段带出 context_length', /context_length:\s*v\.ctx/.test(fallbackSrc));
    ok('兜底段带出 max_output_tokens', /max_output_tokens:\s*v\.maxOutput/.test(fallbackSrc));
    ok('兜底段普通模型有显示名（不留 undefined）', /name:\s*snapName \|\| id/.test(fallbackSrc));
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
