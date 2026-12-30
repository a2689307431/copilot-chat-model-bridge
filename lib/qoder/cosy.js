/**
 * Qoder COSY (hybrid RSA+AES+MD5) signing.
 *
 * ⚠️ 快照说明 —— 移植自 `decolua/9router` @ e6214d7
 * `open-sse/shared/qoder/cosy.js`（MIT），其自述 ported from
 * CLIProxyAPIPlus `internal/auth/qoder/cosy.go`。
 * 与上游的**唯一差异**：去掉了 `uuid` 依赖，改用 Node 内置的
 * `crypto.randomUUID()`（本项目零第三方依赖）。
 *
 * 每个签名请求携带：
 *   - 用户信息的 AES-128-CBC 密文，AES key 用 RSA 包裹
 *   - 对 `payload || cosyKey || timestamp || body || sigPath` 的 MD5 签名
 *   - body 的 MD5 + 长度（服务端校验完整性）
 *   - 17 个 Cosy-* / X-* 指纹头（machine id、IDE 版本、organization id 等）
 *
 * header key 的大小写和 qodercli 一致：`Cosy-Machineid`，不是 `Cosy-MachineID`。
 */

import crypto from 'node:crypto';

import {
  QODER_CLIENT_TYPE,
  QODER_DATA_POLICY,
  QODER_IDE_VERSION,
  QODER_LOGIN_VERSION,
  QODER_MACHINE_OS,
  QODER_MACHINE_TYPE,
  QODER_RSA_PUBLIC_KEY,
} from './constants.js';

function uuidv4() {
  return crypto.randomUUID();
}

// AES-128 需要 16 字节 key。跟 qodercli/Veria 一致：取一个新鲜 UUID 字符串的前
// 16 个字符（含连字符）。每次请求换新 key，所以虽然 IV 复用 key 字节，每次 IV 仍不同。
function generateAesKey() {
  return uuidv4().slice(0, 16);
}

function pkcs7Pad(data, blockSize) {
  const padding = blockSize - (data.length % blockSize);
  const padded = Buffer.alloc(data.length + padding, padding);
  data.copy(padded, 0);
  return padded;
}

function aesEncryptCbcBase64(plaintext, keyStr) {
  const keyBytes = Buffer.from(keyStr, 'utf8');
  if (keyBytes.length !== 16) {
    throw new Error(`aes key must be 16 bytes, got ${keyBytes.length}`);
  }
  const iv = keyBytes.subarray(0, 16);
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBytes, iv);
  cipher.setAutoPadding(false);
  const padded = pkcs7Pad(Buffer.from(plaintext, 'utf8'), 16);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return encrypted.toString('base64');
}

function rsaEncryptBase64(data) {
  const encrypted = crypto.publicEncrypt(
    { key: QODER_RSA_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(data, 'utf8'),
  );
  return encrypted.toString('base64');
}

function encryptUserInfo(userInfo) {
  const aesKey = generateAesKey();
  const plaintext = JSON.stringify(userInfo);
  const infoB64 = aesEncryptCbcBase64(plaintext, aesKey);
  const cosyKeyB64 = rsaEncryptBase64(aesKey);
  return { cosyKey: cosyKeyB64, info: infoB64 };
}

function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex');
}

function toBodyBuffer(body) {
  return Buffer.isBuffer(body)
    ? body
    : typeof body === 'string'
      ? Buffer.from(body, 'latin1')
      : Buffer.from(body || []);
}

/**
 * Compute the COSY authorization signature for a request.
 * sig = md5(`${payloadB64}\n${cosyKey}\n${timestamp}\n${body}\n${sigPath}`)
 */
export function computeCosySignature({ payloadB64, cosyKey, timestamp, body, sigPath }) {
  const bodyBuf = toBodyBuffer(body);
  const sigInput = `${payloadB64}\n${cosyKey}\n${timestamp}\n${bodyBuf.toString('latin1')}\n${sigPath}`;
  return md5Hex(Buffer.from(sigInput, 'latin1'));
}

/** Strip the leading "/algo" prefix from the request path (qodercli convention). */
function computeSigPath(requestUrl) {
  let pathname;
  try {
    pathname = new URL(requestUrl).pathname || '';
  } catch {
    return '';
  }
  if (pathname.startsWith('/algo')) return pathname.slice('/algo'.length);
  return pathname;
}

/** 生成一个新 machine UUID（每个账号持久化，同一个账号每次请求都用同一个）。 */
export function generateMachineId() {
  return uuidv4();
}

/**
 * 从 Qoder userId 派生确定性 machine id（PAT 连接没有持久化 machineId 时用）。
 * 同一账号每次生成同一个值，避免每次都像新设备一样重新排队。
 */
export function deriveMachineId(seed) {
  if (!seed) return generateMachineId();
  const h = crypto.createHash('sha256').update(`qoder-machine\0${seed}`).digest('hex');
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    `5${h.slice(13, 16)}`,
    `a${h.slice(17, 20)}`,
    h.slice(20, 32),
  ].join('-');
}

/**
 * 构造一次 Qoder 请求的完整 Cosy-* 头。
 *
 * @param {Buffer|Uint8Array|string} body 将**原样**发送的字节（GET 传 '' 或空 Buffer）
 * @param {string} requestUrl 完整 URL（用于 sigPath）
 * @param {{userId:string, authToken:string, name?:string, email?:string, machineId?:string}} creds
 */
export function buildCosyHeaders(body, requestUrl, creds) {
  if (!creds?.userId) throw new Error('cosy: user id is empty');
  if (!creds?.authToken) throw new Error('cosy: auth token is empty');

  const bodyBuf = toBodyBuffer(body);

  const { cosyKey, info } = encryptUserInfo({
    uid: creds.userId,
    security_oauth_token: creds.authToken,
    name: creds.name || '',
    aid: '',
    email: creds.email || '',
  });

  const timestamp = String(Math.floor(Date.now() / 1000));
  const requestId = uuidv4();

  const payloadJson = JSON.stringify({
    version: 'v1',
    requestId,
    info,
    cosyVersion: QODER_IDE_VERSION,
    ideVersion: '',
  });
  const payloadB64 = Buffer.from(payloadJson, 'utf8').toString('base64');

  const sigPath = computeSigPath(requestUrl);
  const sig = computeCosySignature({
    payloadB64,
    cosyKey,
    timestamp,
    body: bodyBuf,
    sigPath,
  });

  const machineId = creds.machineId || generateMachineId();
  const bodyHash = md5Hex(bodyBuf);
  const bodyLength = String(bodyBuf.length);

  return {
    Authorization: `Bearer COSY.${payloadB64}.${sig}`,
    'Cosy-Key': cosyKey,
    'Cosy-User': creds.userId,
    'Cosy-Date': timestamp,
    'Cosy-Version': QODER_IDE_VERSION,
    'Cosy-Machineid': machineId,
    'Cosy-Machinetoken': machineId,
    'Cosy-Machinetype': QODER_MACHINE_TYPE,
    'Cosy-Machineos': QODER_MACHINE_OS,
    'Cosy-Clienttype': QODER_CLIENT_TYPE,
    'Cosy-Clientip': '127.0.0.1',
    'Cosy-Bodyhash': bodyHash,
    'Cosy-Bodylength': bodyLength,
    'Cosy-Sigpath': sigPath,
    'Cosy-Data-Policy': QODER_DATA_POLICY,
    'Cosy-Organization-Id': '',
    'Cosy-Organization-Tags': '',
    'Login-Version': QODER_LOGIN_VERSION,
    'X-Request-Id': uuidv4(),
  };
}
