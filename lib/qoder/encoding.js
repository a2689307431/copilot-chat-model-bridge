/**
 * Qoder 请求体编码（WAF 绕过）。
 *
 * ⚠️ 快照说明 —— 移植自 `decolua/9router` @ e6214d7 `open-sse/shared/qoder/encoding.js`
 * （MIT），其自述来自 qoder2api `QoderEncoding.java` / CLIProxyAPIPlus。
 *
 * 算法：
 *   1. 标准 base64 编码明文字节
 *   2. 分成三等份，按 [尾][中][首] 重排
 *   3. 逐字符按自定义字母表映射（`=` → `$`）
 *
 * 编码后的 body 必须以 `&Encode=1` 拼到 URL 上，服务端才会反向解码。
 * 目的是避免阿里云 WAF 对明文 body 做模式匹配。
 */

const QODER_STD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const QODER_CUSTOM_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!';

// 标准字母表 → 自定义字母表
const S2C = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) {
    table[QODER_STD_ALPHABET.charCodeAt(i)] = QODER_CUSTOM_ALPHABET.charCodeAt(i);
  }
  table['='.charCodeAt(0)] = '$'.charCodeAt(0);
  return table;
})();

// 自定义字母表 → 标准字母表（解码用）
const C2S = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) {
    table[QODER_CUSTOM_ALPHABET.charCodeAt(i)] = QODER_STD_ALPHABET.charCodeAt(i);
  }
  table['$'.charCodeAt(0)] = '='.charCodeAt(0);
  return table;
})();

function toBuffer(plaintext) {
  if (Buffer.isBuffer(plaintext)) return plaintext;
  if (typeof plaintext === 'string') return Buffer.from(plaintext, 'utf8');
  return Buffer.from(plaintext);
}

/**
 * 用 Qoder 的编码方案编码。
 * @param {Buffer|Uint8Array|string} plaintext
 * @returns {string} 编码后的字符串（ASCII）
 */
export function qoderEncodeBody(plaintext) {
  const std = toBuffer(plaintext).toString('base64');
  const n = std.length;
  const a = Math.floor(n / 3);
  const rearranged = std.slice(n - a) + std.slice(a, n - a) + std.slice(0, a);

  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const c = rearranged.charCodeAt(i);
    out[i] = c < 128 && S2C[c] >= 0 ? S2C[c] : c;
  }
  return out.toString('latin1');
}

/**
 * 解码（`qoderEncodeBody` 的逆运算）—— 本地测试与排查用。
 * @param {string} encoded
 * @returns {Buffer} 原始明文字节
 */
export function qoderDecodeBody(encoded) {
  const s = String(encoded);
  const n = s.length;
  const mapped = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    mapped[i] = c < 128 && C2S[c] >= 0 ? C2S[c] : c;
  }
  const rearranged = mapped.toString('latin1');
  // 编码是 [尾][中][首] = std[n-a..] + std[a..n-a] + std[0..a]，这里按原顺序拼回去
  const a = Math.floor(n / 3);
  const head = rearranged.slice(n - a);        // std[0..a)
  const middle = rearranged.slice(a, n - a);   // std[a..n-a)
  const tail = rearranged.slice(0, a);         // std[n-a..n)
  return Buffer.from(head + middle + tail, 'base64');
}
