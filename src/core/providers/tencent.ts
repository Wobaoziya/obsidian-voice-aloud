import { randomId, sha256Hex } from '../../util/hash';
import { obsidianHttp } from './http';
import { base64ToBytes, bytesToArrayBuffer } from './mimo-audio';
import { TENCENT_DEFAULT_VOICE, TENCENT_VOICE_LABELS, TENCENT_VOICES } from './tencent-voices';
import type {
  HealthResult,
  HttpFn,
  SynthesizeInput,
  SynthesizeResult,
  TtsAccountConfig,
  TtsProvider,
} from './types';

export const TENCENT_TTS_HOST = 'tts.tencentcloudapi.com';
const TENCENT_TTS_SERVICE = 'tts';
const TENCENT_TTS_VERSION = '2019-08-23';
const TENCENT_TTS_ACTION = 'TextToVoice';
// Tencent's server requires this exact spelling (with the space) in both the
// request and the canonical headers used for signing.
const TENCENT_CONTENT_TYPE = 'application/json; charset=utf-8';
const TENCENT_MAX_CHARS = 120;

interface TencentResponseBody {
  Response?: {
    Audio?: string;
    Error?: { Code?: string; Message?: string };
    RequestId?: string;
    SessionId?: string;
  };
}

export interface TencentSignInput {
  secretId: string;
  secretKey: string;
  payload: string;
  timestamp?: number;
  host?: string;
  action?: string;
  version?: string;
  region?: string;
}

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const rawKey = new Uint8Array(key).buffer;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
}

/** TC3-HMAC-SHA256 headers for the Tencent Cloud TTS v3 API. */
export async function buildTencentTtsHeaders(
  input: TencentSignInput,
): Promise<Record<string, string>> {
  const secretId = input.secretId.trim();
  const secretKey = input.secretKey.trim();
  if (!secretId || !secretKey) throw new Error('请填写腾讯云 SecretId 和 SecretKey');
  const host = input.host ?? TENCENT_TTS_HOST;
  const action = input.action ?? TENCENT_TTS_ACTION;
  const version = input.version ?? TENCENT_TTS_VERSION;
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = `${date}/${TENCENT_TTS_SERVICE}/tc3_request`;
  const signedHeaders = 'content-type;host;x-tc-action';

  const canonicalHeaders =
    `content-type:${TENCENT_CONTENT_TYPE}\n` +
    `host:${host}\n` +
    `x-tc-action:${action.toLowerCase()}\n`;
  const hashedPayload = await sha256Hex(input.payload);
  const canonicalRequest =
    'POST\n' + '/\n' + '\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + hashedPayload;
  const hashedCanonical = await sha256Hex(canonicalRequest);
  const stringToSign = 'TC3-HMAC-SHA256\n' + `${timestamp}\n` + `${scope}\n` + hashedCanonical;

  const secretDate = await hmacSha256(encoder.encode('TC3' + secretKey), date);
  const secretService = await hmacSha256(secretDate, TENCENT_TTS_SERVICE);
  const secretSigning = await hmacSha256(secretService, 'tc3_request');
  const signature = toHex(await hmacSha256(secretSigning, stringToSign));

  const headers: Record<string, string> = {
    Authorization:
      `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'Content-Type': TENCENT_CONTENT_TYPE,
    'X-TC-Action': action,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': version,
  };
  if (input.region && input.region.trim()) headers['X-TC-Region'] = input.region.trim();
  return headers;
}

/** PrimaryLanguage: 1=中文, 2=英文. */
export function primaryLanguage(language: string, text: string): number {
  if (language === 'English') return 2;
  if (language === 'Auto' || !language) {
    return /[\u3400-\u9fff]/.test(text) ? 1 : 2;
  }
  return 1;
}

/** Split at punctuation/spaces while keeping each Text request under the API limit. */
export function chunkTencentText(text: string, maxChars = TENCENT_MAX_CHARS): string[] {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return chars.length ? [text] : [];
  const out: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(chars.length, start + maxChars);
    if (end < chars.length) {
      for (let i = end; i > start + Math.floor(maxChars / 3); i--) {
        if (/[。！？；，、：,.!?;:\s\n]/.test(chars[i - 1])) {
          end = i;
          break;
        }
      }
    }
    const part = chars.slice(start, end).join('');
    if (part.trim()) out.push(part);
    start = end;
  }
  return out;
}

function stripId3Prefix(data: Uint8Array): Uint8Array {
  if (data.length < 10 || data[0] !== 0x49 || data[1] !== 0x44 || data[2] !== 0x33) return data;
  const size =
    ((data[6] & 0x7f) << 21) |
    ((data[7] & 0x7f) << 14) |
    ((data[8] & 0x7f) << 7) |
    (data[9] & 0x7f);
  const end = 10 + size;
  return end > 0 && end <= data.length ? data.slice(end) : data;
}

function tencentError(json: unknown): { code: string; message: string } | null {
  if (!json || typeof json !== 'object') return null;
  const err = (json as TencentResponseBody).Response?.Error;
  if (!err) return null;
  const code = err.Code?.trim() || 'Error';
  const message = err.Message?.trim() || '未知错误';
  return { code, message };
}

async function synthesizeChunk(
  account: TtsAccountConfig,
  text: string,
  language: string,
  sessionId: string,
  http: HttpFn,
): Promise<Uint8Array> {
  const secretId = account.secretId?.trim() ?? '';
  const secretKey = account.apiKey?.trim() ?? '';
  if (!secretId || !secretKey) throw new Error('请填写腾讯云 SecretId 和 SecretKey');
  const voiceType = Number(account.voice);
  if (!Number.isInteger(voiceType) || voiceType <= 0) {
    throw new Error(`腾讯云 VoiceType 无效：${account.voice}`);
  }
  const payload = JSON.stringify({
    Text: text,
    SessionId: sessionId,
    VoiceType: voiceType,
    PrimaryLanguage: primaryLanguage(language, text),
    Codec: 'mp3',
    SampleRate: 16000,
    EnableSubtitle: false,
  });
  const headers = await buildTencentTtsHeaders({
    secretId,
    secretKey,
    payload,
    region: account.region,
  });
  const res = await http({
    url: `https://${TENCENT_TTS_HOST}/`,
    method: 'POST',
    headers,
    body: payload,
  });
  const err = tencentError(res.json);
  if (err) throw new Error(`腾讯云 TTS ${err.code}：${err.message}`);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`腾讯云 TTS HTTP ${res.status}`);
  }
  const audio = (res.json as TencentResponseBody | undefined)?.Response?.Audio;
  if (!audio) throw new Error('腾讯云 TTS 没有返回音频');
  return base64ToBytes(audio);
}

async function synthesizeTencent(
  account: TtsAccountConfig,
  input: SynthesizeInput,
  http: HttpFn,
): Promise<Uint8Array> {
  const chunks = chunkTencentText(input.text);
  if (!chunks.length) return new Uint8Array();
  const all: Uint8Array[] = [];
  const baseSession = randomId('va');
  for (let i = 0; i < chunks.length; i++) {
    const bytes = await synthesizeChunk(
      account,
      chunks[i],
      input.language,
      `${baseSession}-${i}`,
      http,
    );
    all.push(stripId3Prefix(bytes));
  }
  const total = all.reduce((n, b) => n + b.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of all) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

export const tencentTtsProvider: TtsProvider = {
  id: 'tencent-tts',
  name: '腾讯云 TTS（基础/精品）',
  cacheRevision: 'tc3-v1',
  voiceLabels: TENCENT_VOICE_LABELS,
  capabilities: { cacheable: true, pregeneratable: true, voiceList: true, direct: false },
  defaults: () => ({
    voice: TENCENT_DEFAULT_VOICE,
    language: 'Chinese',
    region: 'ap-guangzhou',
  }),
  async listVoices() {
    return TENCENT_VOICES.map((v) => v.id);
  },
  async checkHealth(account, http = obsidianHttp): Promise<HealthResult> {
    if (!account.secretId || !account.apiKey) {
      return { ok: false, message: 'missing SecretId or SecretKey' };
    }
    try {
      await synthesizeTencent(
        account,
        { text: '你好', voice: account.voice, language: account.language },
        http,
      );
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
  async synthesize(account, input, http = obsidianHttp): Promise<SynthesizeResult> {
    const bytes = await synthesizeTencent(account, input, http);
    return { data: bytesToArrayBuffer(bytes), mime: 'audio/mpeg' };
  },
};
