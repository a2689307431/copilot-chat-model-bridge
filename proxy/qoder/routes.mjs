/**
 * Qoder 的 HTTP 路由（挂在主代理的 `/qoder/*` 前缀下）。
 *
 * 端点一览：
 *   GET  /qoder/status                      账号概览
 *   POST /qoder/accounts/device/start       { region } → 浏览器授权 URL + nonce
 *   GET  /qoder/accounts/device/poll?nonce= 轮询授权结果
 *   POST /qoder/accounts/pat                { token, region } 导入 PAT
 *   POST /qoder/accounts/select             { id } 切换当前账号
 *   POST /qoder/accounts/remove             { id } 删除账号
 *   GET  /qoder/v1/models                   模型列表（OpenAI 形状 + 扩展字段）
 *   POST /qoder/v1/chat/completions         OpenAI 兼容（流式）
 *   GET  /qoder/credits?id=                 额度
 *   GET  /qoder/checkin/status              每账号签到状态（活动平台）
 *   POST /qoder/checkin                     签到（领取官方活动平台的 Credits）
 *
 * ⚠️ 所有 `/qoder/*` 都走主代理的鉴权（WB_PROXY_TOKEN）——见 workbuddy-proxy.mjs。
 */

import {
  fetchCatalog,
  fetchQoderCampaigns,
  fetchQuota,
  importPat,
  normRegion,
  pollDeviceFlow,
  qoderCheckin,
  sendChat,
  startDeviceFlow,
} from './api.mjs';
import {
  getAccount,
  getActiveAccount,
  getActiveId,
  listAccounts,
  removeAccount,
  setActiveId,
  upsertAccount,
} from './store.mjs';
import { localStreakDays, recordCheckinDay } from '../checkin-days.mjs';

function sendJson(res, code, obj, extraHeaders = null) {
  const body = JSON.stringify(obj);
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function publicAccount(a) {
  return {
    id: a.id,
    name: a.name,
    email: a.email || '',
    region: normRegion(a.region),
    authType: a.authType || 'oauth',
    isActive: a.id === getActiveId(),
    expiresAt: a.expiresAt || 0,
  };
}

function activeOrFirst() {
  return getActiveAccount() || null;
}

/** 候选账号顺序：优先指定 id（或当前账号），然后其它。 */
function candidateAccounts(preferredId) {
  const all = listAccounts();
  if (!all.length) return [];
  const activeId = preferredId || getActiveId();
  const head = all.find((a) => a.id === activeId);
  return head ? [head, ...all.filter((a) => a.id !== head.id)] : all;
}

/** 模型目录按分组账号严格读取，避免把别的账号目录贴到当前组名下。 */
function modelCatalogCandidates(preferredId, accounts = listAccounts()) {
  const id = String(preferredId || '').trim();
  if (!id) return candidateAccounts();
  const account = accounts.find((a) => a.id === id);
  return account ? [account] : [];
}

function refreshPersist(next) {
  try { upsertAccount(next); } catch { /* 落盘失败不影响本轮请求 */ }
}

// ── 模型清单的对外形状 ──────────────────────────────────────────────────
function modelToApi(m) {
  const th = m.thinking || {};
  return {
    id: m.id,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: 'qoder',
    name: m.name || m.id,
    context_length: m.contextLength || 0,
    max_output_tokens: m.maxOutputTokens || 0,
    supports_images: m.isVL === true,
    supports_reasoning: m.isReasoning === true,
    description: m.description || '',
    // ── 扩展字段（扩展 / 面板用；OpenAI 客户端会忽略）───────────────────
    price_factor: typeof m.priceFactor === 'number' && Number.isFinite(m.priceFactor) ? m.priceFactor : null,
    is_free: m.isFree === true,
    is_default: m.isDefault === true,
    is_new: m.isNew === true,
    // 思考档位（thinking_config）：上游只认这几个，其它档位会被静默改回默认档
    has_thinking_config: th.hasConfig === true,
    can_disable_thinking: th.canDisable === true,
    reasoning_effort_supported: Array.isArray(th.efforts) ? th.efforts : [],
    reasoning_effort_default: th.defaultEffort || '',
    // 上下文档位（context_config）：默认直接用最大档（见 api.mjs sendChat）
    context_tiers: Array.isArray(m.tiers)
      ? m.tiers.map((t) => ({ name: t.name, tokens: t.tokenCount, default: t.isDefault === true }))
      : [],
    promotion: m.promotion || null,
    ...(m.fromStatic ? { from_static: true } : {}),
  };
}

let lastCatalogError = '';

async function buildModelList(preferredId) {
  const accts = modelCatalogCandidates(preferredId);
  if (!accts.length) {
    return { data: [], error: preferredId ? 'account-not-found' : 'no-account' };
  }
  let lastErr = null;
  for (const acct of accts) {
    try {
      const cat = await fetchCatalog(acct, { onRefresh: refreshPersist });
      lastCatalogError = '';
      return { data: (cat.models || []).map(modelToApi), accountId: acct.id };
    } catch (e) {
      lastErr = e;
    }
  }
  lastCatalogError = String(lastErr?.message || lastErr || '');
  return { data: [], error: lastCatalogError };
}

// ── SSE：Qoder 的 `{statusCodeValue, body}` 信封 → 普通 OpenAI SSE ────────

function normalizeInnerChunk(inner) {
  if (!inner || typeof inner !== 'object') return inner;
  const out = { ...inner };
  if (Array.isArray(out.choices) && out.choices.length) {
    out.choices = out.choices.map((ch) => {
      if (!ch || typeof ch !== 'object') return ch;
      if (!ch.finish_reason && ch.delta && ch.delta.finish_reason) {
        return { ...ch, finish_reason: ch.delta.finish_reason };
      }
      return ch;
    });
  }
  return out;
}

/** 首帧探测：如果第一帧就是错误，返回它可以回 HTTP 错误码；否则把已读数据交回。 */
async function peekFirstFrame(upstreamRes, decoder) {
  const reader = upstreamRes.body.getReader();
  let consumed = '';
  let upstreamDone = false;
  for (;;) {
    const nl = consumed.indexOf('\n');
    if (nl === -1 && !upstreamDone) {
      const { done, value } = await reader.read();
      upstreamDone = done;
      consumed += done ? decoder.decode() : decoder.decode(value, { stream: true });
      continue;
    }
    const line = consumed.slice(0, nl === -1 ? consumed.length : nl).replace(/\r$/, '').trim();
    if (!line.startsWith('data:')) {
      if (nl === -1) return { bad: false, reader, consumed, upstreamDone };
      consumed = consumed.slice(nl + 1);
      continue;
    }
    const data = line.slice(5).trimStart();
    if (data === '[DONE]') return { bad: false, reader, consumed, upstreamDone };
    let env;
    try { env = JSON.parse(data); } catch { return { bad: false, reader, consumed, upstreamDone }; }
    const statusVal = Number(env?.statusCodeValue);
    if (!Number.isNaN(statusVal) && env.statusCodeValue != null && statusVal !== 200) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return {
        bad: true,
        status: statusVal,
        message: typeof env.body === 'string' ? env.body : JSON.stringify(env.body ?? ''),
      };
    }
    return { bad: false, reader, consumed, upstreamDone };
  }
}

// ── 路由入口 ────────────────────────────────────────────────────────────

export async function handleQoderRoute(req, res, u) {
  const p = u.pathname;
  const method = req.method;

  // GET /qoder/status
  if (p === '/qoder/status' && method === 'GET') {
    const accounts = listAccounts().map(publicAccount);
    return sendJson(res, 200, {
      ok: true,
      accounts,
      activeId: getActiveId(),
      lastCatalogError,
    });
  }

  // POST /qoder/accounts/device/start
  if (p === '/qoder/accounts/device/start' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const r = startDeviceFlow(body.region);
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // GET /qoder/accounts/device/poll?nonce=...
  if (p === '/qoder/accounts/device/poll' && method === 'GET') {
    try {
      const nonce = u.searchParams.get('nonce') || '';
      const r = await pollDeviceFlow(nonce, { upsertAccount, setActiveId });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 500, { ok: false, status: 'error', error: String(e?.message || e) });
    }
  }

  // POST /qoder/accounts/pat  { token, region }
  if (p === '/qoder/accounts/pat' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const acc = await importPat(body.token, body.region);
      const saved = upsertAccount(acc);
      setActiveId(saved.id);
      return sendJson(res, 200, { ok: true, account: publicAccount(saved) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
  }

  // POST /qoder/accounts/select  { id }
  if (p === '/qoder/accounts/select' && method === 'POST') {
    const body = await readJsonBody(req);
    const ok = setActiveId(String(body.id || ''));
    return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: 'account not found' });
  }

  // POST /qoder/accounts/remove  { id }
  if (p === '/qoder/accounts/remove' && method === 'POST') {
    const body = await readJsonBody(req);
    const removed = removeAccount(String(body.id || ''));
    return sendJson(res, 200, { ok: true, removed });
  }

  // GET /qoder/v1/models（?id=<accountId> 可指定账号，供按账号分组的组调用）
  if ((p === '/qoder/v1/models' || p === '/qoder/models') && method === 'GET') {
    const id = (u.searchParams.get('id') || '').trim();
    const r = await buildModelList(id || undefined);
    return sendJson(res, 200, { object: 'list', data: r.data, ...(r.error ? { error: r.error } : {}) });
  }

  // GET /qoder/credits?id=...
  if (p === '/qoder/credits' && method === 'GET') {
    const id = (u.searchParams.get('id') || '').trim();
    const acct = id ? getAccount(id) : activeOrFirst();
    if (!acct) return sendJson(res, 404, { ok: false, error: '没有 Qoder 账号' });
    try {
      const q = await fetchQuota(acct, { onRefresh: refreshPersist });
      return sendJson(res, 200, { ok: true, accountId: acct.id, accountName: acct.name, ...q });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: String(e?.message || e) });
    }
  }

  // GET /qoder/checkin/status → 每账号签到状态（活动平台）。
  // 形状对齐 WorkBuddy /checkin/status 的 accounts 数组（id/name/region/checkedIn/...）
  if (p === '/qoder/checkin/status' && method === 'GET') {
    const accounts = [];
    for (const a of listAccounts()) {
      try {
        const st = await fetchQoderCampaigns(a, { onRefresh: refreshPersist });
        if (st.checkedIn === true) recordCheckinDay(a.id);
        accounts.push({
          id: a.id,
          name: a.name,
          region: normRegion(a.region),
          ok: true,
          checkedIn: st.checkedIn === true,
          claimable: st.claimable === true,
          campaigns: Array.isArray(st.campaigns) ? st.campaigns.length : 0,
          localStreakDays: localStreakDays(a.id),
        });
      } catch (e) {
        accounts.push({
          id: a.id, name: a.name, region: normRegion(a.region),
          ok: false, error: String(e?.message || e),
        });
      }
    }
    return sendJson(res, 200, { ok: true, accounts });
  }

  // POST /qoder/checkin  { ids?: string[] } → 逐账号 { result, credit, message }
  if (p === '/qoder/checkin' && method === 'POST') {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body.ids) && body.ids.length ? body.ids.map(String) : null;
    const targets = listAccounts().filter((a) => !ids || ids.includes(a.id));
    if (!targets.length) return sendJson(res, 404, { ok: false, error: '没有 Qoder 账号' });
    const results = [];
    for (const a of targets) {
      try {
        const r = await qoderCheckin(a, { onRefresh: refreshPersist });
        if (r.result === 'CLAIMED' || r.result === 'ALREADY') recordCheckinDay(a.id);
        results.push({
          id: a.id, name: a.name, region: normRegion(a.region),
          ...r, localStreakDays: localStreakDays(a.id),
        });
      } catch (e) {
        results.push({
          id: a.id, name: a.name, region: normRegion(a.region),
          result: 'FAILED', credit: 0, message: String(e?.message || e),
        });
      }
    }
    return sendJson(res, 200, { ok: true, at: new Date().toISOString(), results });
  }

  // POST /qoder/v1/chat/completions
  if (p === '/qoder/v1/chat/completions' && method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON body' } }); }

    const preferredId = typeof body.__account_id === 'string' ? body.__account_id.trim() : '';
    if (preferredId && !listAccounts().some((a) => a.id === preferredId)) {
      return sendJson(res, 404, {
        error: { message: '指定的 Qoder 账号已不存在，请重新生成模型分组或选择其它账号' },
      });
    }
    const candidates = candidateAccounts(preferredId || undefined);
    if (!candidates.length) {
      return sendJson(res, 401, { error: { message: '还没有 Qoder 账号，请先登录（命令面板 → Qoder: 登录）' } });
    }

    let lastErr = null;
    for (const acct of candidates) {
      try {
        const { res: up } = await sendChat(acct, {
          model: body.model,
          messages: body.messages || [],
          tools: body.tools || null,
          max_tokens: body.max_tokens,
          // 思考档位（多种客户端写法都接）：reasoning_effort / reasoning.effort / thinking.effort
          reasoning_effort: body.reasoning_effort
            ?? body.reasoning?.effort
            ?? body.thinking?.effort
            ?? body.thinking?.level,
          onRefresh: refreshPersist,
        });

        if (!up.ok) {
          const text = await up.text().catch(() => '');
          lastErr = { status: up.status, message: text.slice(0, 400) };
          if (up.status === 401 || up.status === 403) continue; // 换下一个账号
          return sendJson(res, up.status || 502, { error: { message: text.slice(0, 400) || `HTTP ${up.status}` } });
        }
        if (!up.body) {
          return sendJson(res, 502, { error: { message: 'Qoder 返回了空响应' } });
        }

        const decoder = new TextDecoder();
        const peek = await peekFirstFrame(up, decoder);
        if (peek.bad) {
          lastErr = { status: peek.status, message: peek.message };
          continue; // 换下一个账号试
        }

        // 进入流式
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'access-control-allow-origin': '*',
          'x-qoder-account-id': encodeURIComponent(acct.id),
          'x-qoder-account-name': encodeURIComponent(acct.name || acct.id),
        });

        // 用同一个 decoder 继续读后续字节（不要把已解码字符串再编回字节，
        // 否则跨 chunk 的多字节字符可能丢）。
        await pumpReplay(peek, decoder, res);
        return;
      } catch (e) {
        lastErr = { status: e?.status || 502, message: String(e?.message || e) };
        if (e?.status === 401) continue;
        break;
      }
    }

    return sendJson(res, lastErr?.status || 502, {
      error: { message: lastErr?.message || 'Qoder 请求失败' },
    });
  }

  return sendJson(res, 404, { error: { message: `unknown qoder route: ${method} ${p}` } });
}

/** 把「已读首帧 + 剩余流」解信封写出去（复用 peek 留下的同一 decoder / reader）。 */
async function pumpReplay(peek, decoder, res) {
  let buf = peek.consumed || '';
  let done = false;

  const writeInner = (innerStr) => {
    if (done) return;
    if (innerStr === '[DONE]') {
      res.write('data: [DONE]\n\n');
      done = true;
      return;
    }
    let obj = null;
    try { obj = JSON.parse(innerStr); } catch { /* ignore */ }
    if (obj && typeof obj === 'object') {
      res.write(`data: ${JSON.stringify(normalizeInnerChunk(obj))}\n\n`);
    } else {
      res.write(`data: ${innerStr}\n\n`);
    }
  };

  const handleLine = (line) => {
    if (done) return;
    const t = line.replace(/\r$/, '').trim();
    if (!t || !t.startsWith('data:')) return;
    const data = t.slice(5).trimStart();
    if (!data) return;
    if (data === '[DONE]') { writeInner('[DONE]'); return; }
    let env; try { env = JSON.parse(data); } catch { return; }
    if (!env || typeof env !== 'object') return;
    const statusVal = Number(env.statusCodeValue);
    if (!Number.isNaN(statusVal) && env.statusCodeValue != null && statusVal !== 200) {
      const msg = typeof env.body === 'string' ? env.body : JSON.stringify(env.body ?? '');
      res.write(`data: ${JSON.stringify({ error: { message: msg || `upstream status ${statusVal}`, code: statusVal } })}\n\n`);
      res.write('data: [DONE]\n\n');
      done = true;
      return;
    }
    const body = env.body;
    if (typeof body === 'string') writeInner(body);
    else if (body != null) writeInner(JSON.stringify(body));
  };

  const drain = () => {
    let idx;
    while (!done && (idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      handleLine(line);
    }
  };

  try {
    drain();
    if (!done && !peek.upstreamDone) {
      const reader = peek.reader;
      for (;;) {
        const { done: rdone, value } = await reader.read();
        if (rdone) break;
        buf += decoder.decode(value, { stream: true });
        drain();
        if (done) break;
      }
      buf += decoder.decode();
    }
    if (!done && buf.trim()) handleLine(buf);
  } catch (e) {
    if (!done) {
      res.write(`data: ${JSON.stringify({ error: { message: String(e?.message || e) } })}\n\n`);
    }
  }
  if (!done) res.write('data: [DONE]\n\n');
  try { res.end(); } catch { /* ignore */ }
}

/** 测试用导出（不参与线上路径）。 */
export const __test__ = {
  normalizeInnerChunk,
  peekFirstFrame,
  pumpReplay,
  modelCatalogCandidates,
};
