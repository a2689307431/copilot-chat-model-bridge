/**
 * Qoder 账号存储（vault）。
 *
 * 位置：`<WB_VAULT_DIR>/qoder/accounts.json`（与 WorkBuddy 的 vault 并列，互不干扰）。
 * 没设 WB_VAULT_DIR（手动启动代理）时退到 `~/.workbuddy-qoder/`。
 *
 * 为什么自己存而不是复用 WorkBuddy 的 Store：两者凭据格式/刷新逻辑完全不同
 * （Qoder 是 device token `dt-` + `drt-` / PAT `pt-` → `jt-`），共享只会互相踩。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const VAULT_ROOT = process.env.WB_VAULT_DIR || '';
export const QODER_DIR = VAULT_ROOT
  ? path.join(VAULT_ROOT, 'qoder')
  : path.join(os.homedir(), '.workbuddy-qoder');

const ACCOUNTS_FILE = path.join(QODER_DIR, 'accounts.json');
const ACTIVE_FILE = path.join(QODER_DIR, '.active.json');

let cache = null; // { accounts: [...], activeId: string|null }

function ensureDir() {
  try { fs.mkdirSync(QODER_DIR, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(raw);
    return j ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  ensureDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function state() {
  if (cache) return cache;
  const accountsRaw = readJson(ACCOUNTS_FILE, []);
  const accounts = Array.isArray(accountsRaw) ? accountsRaw.filter((a) => a && typeof a === 'object') : [];
  let activeId = null;
  try {
    const j = readJson(ACTIVE_FILE, null);
    if (j && typeof j.id === 'string' && j.id) activeId = j.id;
  } catch { /* ignore */ }
  cache = { accounts, activeId };
  return cache;
}

function flush() {
  const st = state();
  writeJsonAtomic(ACCOUNTS_FILE, st.accounts);
  if (st.activeId) writeJsonAtomic(ACTIVE_FILE, { id: st.activeId });
  else {
    try { fs.unlinkSync(ACTIVE_FILE); } catch { /* 不存在 */ }
  }
}

/** 所有账号（副本）。 */
export function listAccounts() {
  return state().accounts.map((a) => ({ ...a }));
}

export function getAccount(id) {
  if (!id) return null;
  const hit = state().accounts.find((a) => a.id === id);
  return hit ? { ...hit } : null;
}

/** 新增或按 id 更新一个账号。返回更新后的记录。 */
export function upsertAccount(acc) {
  if (!acc || !acc.id) throw new Error('qoder account needs id');
  const st = state();
  const now = Date.now();
  const idx = st.accounts.findIndex((a) => a.id === acc.id);
  const merged = {
    ...(idx >= 0 ? st.accounts[idx] : { createdAt: now }),
    ...acc,
    updatedAt: now,
  };
  if (idx >= 0) st.accounts[idx] = merged;
  else st.accounts.push(merged);
  if (!st.activeId) st.activeId = merged.id;
  flush();
  return { ...merged };
}

export function removeAccount(id) {
  const st = state();
  const before = st.accounts.length;
  st.accounts = st.accounts.filter((a) => a.id !== id);
  if (st.activeId === id) {
    st.activeId = st.accounts[0]?.id ?? null;
  }
  flush();
  return before !== st.accounts.length;
}

export function getActiveId() {
  const st = state();
  if (st.activeId && st.accounts.some((a) => a.id === st.activeId)) return st.activeId;
  return st.accounts[0]?.id ?? null;
}

export function setActiveId(id) {
  const st = state();
  if (!st.accounts.some((a) => a.id === id)) return false;
  st.activeId = id;
  flush();
  return true;
}

/** 当前账号（未显式选过就是第一个）。 */
export function getActiveAccount() {
  const id = getActiveId();
  return id ? getAccount(id) : null;
}

/** 测试/重载用：清掉内存缓存。 */
export function resetCache() {
  cache = null;
}
