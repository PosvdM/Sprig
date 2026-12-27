import { decodeBase64Bytes, encodeBase64Bytes } from '../base64'

export const SECRETS_DOCUMENT_VERSION = 1
export const PBKDF2_ITERATIONS = 600_000
export const MIN_PBKDF2_ITERATIONS = 100_000
export const MAX_PBKDF2_ITERATIONS = 2_000_000
export const SALT_BYTES = 16
export const IV_BYTES = 12
const GCM_TAG_BYTES = 16

export interface SecretEntry {
  providerId: string
  origin: string
  apiKey: string
  updated: number
}

export interface SecretsPayload {
  version: 1
  entries: SecretEntry[]
}

export interface EncryptedSecretsEnvelope {
  version: 1
  kdf: {
    name: 'PBKDF2'
    hash: 'SHA-256'
    iterations: number
    salt: string
  }
  cipher: {
    name: 'AES-GCM'
    iv: string
  }
  ciphertext: string
}

export class WrongPassphraseError extends Error {
  constructor() {
    super('同步口令错误，无法解密远端 API Key 文件')
    this.name = 'WrongPassphraseError'
  }
}

export class SecretsFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SecretsFormatError'
  }
}

function getCrypto(): Crypto {
  if (!globalThis.crypto || !globalThis.crypto.subtle || !globalThis.crypto.getRandomValues) {
    throw new Error('当前运行环境缺少 Web Crypto API，无法执行加密同步')
  }
  return globalThis.crypto
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

function buildAad(iterations: number, saltB64: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferView(
    new TextEncoder().encode(`sprig-secrets-v${SECRETS_DOCUMENT_VERSION}:${iterations}:${saltB64}`),
  )
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage,
): Promise<CryptoKey> {
  const cryptoApi = getCrypto()
  const keyMaterial = await cryptoApi.subtle.importKey(
    'raw',
    toArrayBufferView(new TextEncoder().encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  )

  return cryptoApi.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    {
      name: 'AES-GCM',
      length: 256,
    },
    false,
    [usage],
  )
}

export function randomSaltBase64(length = SALT_BYTES): string {
  const bytes = new Uint8Array(length)
  getCrypto().getRandomValues(bytes)
  return encodeBase64Bytes(bytes)
}

export async function computeSecretDigest(
  saltB64: string,
  providerId: string,
  origin: string,
  apiKey: string,
): Promise<string> {
  const input = toArrayBufferView(
    new TextEncoder().encode(`${saltB64}\0${providerId}\0${origin}\0${apiKey}`),
  )
  const digest = await getCrypto().subtle.digest('SHA-256', input)
  return encodeBase64Bytes(new Uint8Array(digest))
}

export async function encryptSecretsPayload(
  payload: SecretsPayload,
  passphrase: string,
): Promise<EncryptedSecretsEnvelope> {
  const cryptoApi = getCrypto()
  const salt = new Uint8Array(SALT_BYTES)
  const iv = new Uint8Array(IV_BYTES)
  cryptoApi.getRandomValues(salt)
  cryptoApi.getRandomValues(iv)

  const saltB64 = encodeBase64Bytes(salt)
  const ivB64 = encodeBase64Bytes(iv)
  const aesKey = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, 'encrypt')
  const plaintext = toArrayBufferView(new TextEncoder().encode(JSON.stringify(payload)))

  const cipherBuffer = await cryptoApi.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: buildAad(PBKDF2_ITERATIONS, saltB64),
      tagLength: GCM_TAG_BYTES * 8,
    },
    aesKey,
    plaintext,
  )

  return {
    version: SECRETS_DOCUMENT_VERSION,
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: PBKDF2_ITERATIONS,
      salt: saltB64,
    },
    cipher: {
      name: 'AES-GCM',
      iv: ivB64,
    },
    ciphertext: encodeBase64Bytes(new Uint8Array(cipherBuffer)),
  }
}

/**
 * 条目的 origin 必须是规范的 HTTP(S) origin。这里不套用白名单：白名单外的条目原样保留在密文中，
 * 同步时只和地址通过白名单的服务商匹配，因此不会导入，也不会因为白名单收紧而把整个文件当作损坏。
 */
function isCanonicalOrigin(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  return parsed.origin === raw
}

function validateSecretEntry(raw: unknown): SecretEntry | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.providerId !== 'string' ||
    raw.providerId.length === 0 ||
    typeof raw.origin !== 'string' ||
    typeof raw.apiKey !== 'string' ||
    raw.apiKey.length === 0 ||
    typeof raw.updated !== 'number' ||
    !Number.isFinite(raw.updated) ||
    raw.updated < 0
  ) {
    return null
  }
  if (!isCanonicalOrigin(raw.origin)) {
    return null
  }
  return {
    providerId: raw.providerId,
    origin: raw.origin,
    apiKey: raw.apiKey,
    updated: raw.updated,
  }
}

function parseEnvelope(rawText: string): {
  iterations: number
  saltB64: string
  salt: Uint8Array<ArrayBuffer>
  iv: Uint8Array<ArrayBuffer>
  ciphertext: Uint8Array<ArrayBuffer>
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new SecretsFormatError('远端密钥文件不是有效的 JSON')
  }
  if (!isPlainRecord(parsed)) {
    throw new SecretsFormatError('远端密钥文件根节点必须是对象')
  }
  if (parsed.version !== SECRETS_DOCUMENT_VERSION) {
    throw new SecretsFormatError(
      `远端密钥文件版本不受支持（期望 version=${SECRETS_DOCUMENT_VERSION}）`,
    )
  }
  if (!isPlainRecord(parsed.kdf) || !isPlainRecord(parsed.cipher)) {
    throw new SecretsFormatError('远端密钥文件缺少加密参数')
  }
  if (parsed.kdf.name !== 'PBKDF2' || parsed.kdf.hash !== 'SHA-256') {
    throw new SecretsFormatError('远端密钥文件使用了不支持的 KDF 算法')
  }
  const iterations = parsed.kdf.iterations
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new SecretsFormatError('远端密钥文件 PBKDF2 迭代次数超出安全范围')
  }
  if (parsed.cipher.name !== 'AES-GCM') {
    throw new SecretsFormatError('远端密钥文件使用了不支持的加密算法')
  }
  if (
    typeof parsed.kdf.salt !== 'string' ||
    typeof parsed.cipher.iv !== 'string' ||
    typeof parsed.ciphertext !== 'string'
  ) {
    throw new SecretsFormatError('远端密钥文件缺少密文、盐值或 IV')
  }

  let salt: Uint8Array
  let iv: Uint8Array
  let ciphertext: Uint8Array
  try {
    salt = decodeBase64Bytes(parsed.kdf.salt)
    iv = decodeBase64Bytes(parsed.cipher.iv)
    ciphertext = decodeBase64Bytes(parsed.ciphertext)
  } catch {
    throw new SecretsFormatError('远端密钥文件 Base64 编码无效')
  }

  if (salt.byteLength < SALT_BYTES || salt.byteLength > 64) {
    throw new SecretsFormatError('远端密钥文件盐值长度无效')
  }
  if (iv.byteLength !== IV_BYTES) {
    throw new SecretsFormatError('远端密钥文件 IV 长度无效')
  }
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new SecretsFormatError('远端密钥文件密文长度无效')
  }

  return {
    iterations,
    saltB64: parsed.kdf.salt,
    salt: toArrayBufferView(salt),
    iv: toArrayBufferView(iv),
    ciphertext: toArrayBufferView(ciphertext),
  }
}

export async function decryptSecretsEnvelope(
  rawText: string,
  passphrase: string,
): Promise<SecretsPayload> {
  const envelope = parseEnvelope(rawText)
  const cryptoApi = getCrypto()
  const aesKey = await deriveAesKey(passphrase, envelope.salt, envelope.iterations, 'decrypt')

  let plainBuffer: ArrayBuffer
  try {
    plainBuffer = await cryptoApi.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: envelope.iv,
        additionalData: buildAad(envelope.iterations, envelope.saltB64),
        tagLength: GCM_TAG_BYTES * 8,
      },
      aesKey,
      envelope.ciphertext,
    )
  } catch {
    throw new WrongPassphraseError()
  }

  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(plainBuffer))
  } catch {
    throw new SecretsFormatError('解密后的密钥内容不是有效的 JSON')
  }

  if (!isPlainRecord(payload) || payload.version !== SECRETS_DOCUMENT_VERSION) {
    throw new SecretsFormatError('解密后的密钥结构版本无效')
  }
  if (!Array.isArray(payload.entries)) {
    throw new SecretsFormatError('解密后的密钥列表格式无效')
  }

  const entries: SecretEntry[] = []
  for (let i = 0; i < payload.entries.length; i++) {
    const valid = validateSecretEntry(payload.entries[i])
    if (!valid) {
      throw new SecretsFormatError(`解密后的密钥条目 [${i}] 结构无效`)
    }
    entries.push(valid)
  }

  return {
    version: SECRETS_DOCUMENT_VERSION,
    entries,
  }
}
