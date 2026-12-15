import { describe, expect, it } from 'vitest';
import {
  buildTencentTtsHeaders,
  chunkTencentText,
  primaryLanguage,
  sanitizeTencentText,
  tencentTtsProvider,
} from '../src/core/providers/tencent';
import { TENCENT_VOICE_LABELS, TENCENT_VOICES } from '../src/core/providers/tencent-voices';
import type { HttpFn, HttpResponse, TtsAccountConfig } from '../src/core/providers/types';

function account(): TtsAccountConfig {
  return {
    id: 'acct-tc',
    name: '腾讯云测试',
    providerId: 'tencent-tts',
    voice: '101001',
    language: 'Chinese',
    region: 'ap-guangzhou',
    secretId: 'AKIDtestSecretIdExample',
    apiKey: 'testSecretKeyExample',
  };
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function audioResponse(bytes: Uint8Array): HttpResponse {
  return { status: 200, json: { Response: { Audio: base64(bytes) } } };
}

describe('腾讯云 TC3-HMAC-SHA256 签名', () => {
  it('与固定测试向量一致', async () => {
    const headers = await buildTencentTtsHeaders({
      secretId: 'AKIDtestSecretIdExample',
      secretKey: 'testSecretKeyExample',
      payload: '{"Text":"你好","VoiceType":101001}',
      timestamp: 1797330000,
      region: 'ap-guangzhou',
    });
    expect(headers['Authorization']).toBe(
      'TC3-HMAC-SHA256 Credential=AKIDtestSecretIdExample/2026-12-15/tts/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=d63c6f233e97c04b86af63ee1165a3235e99feb265cec823389c4c63b495e21f',
    );
    expect(headers['X-TC-Timestamp']).toBe('1797330000');
    expect(headers['X-TC-Action']).toBe('TextToVoice');
    expect(headers['X-TC-Version']).toBe('2019-08-23');
    expect(headers['X-TC-Region']).toBe('ap-guangzhou');
    expect(headers['Content-Type']).toBe('application/json; charset=utf-8');
  });

  it('缺少密钥时不发请求', async () => {
    await expect(
      buildTencentTtsHeaders({ secretId: '', secretKey: '', payload: '{}' }),
    ).rejects.toThrow('SecretId');
  });
});

describe('tencentTtsProvider', () => {
  it('音色表包含基础/精品音色入口，且精品音色排在最前', async () => {
    const ids = await tencentTtsProvider.listVoices(account());
    expect(ids).toHaveLength(61);
    expect(ids).toContain('101001');
    expect(TENCENT_VOICES.slice(0, 14).every((v) => v.type === '精品音色')).toBe(true);
    expect(TENCENT_VOICE_LABELS['101001']).toContain('智瑜');
  });

  it('合成请求字段和 TC3 头正确', async () => {
    const seen: { req?: Parameters<HttpFn>[0] } = {};
    const http: HttpFn = async (req) => {
      seen.req = req;
      return audioResponse(new Uint8Array([1, 2, 3, 4]));
    };
    const res = await tencentTtsProvider.synthesize(
      account(),
      { text: '你好，世界。', voice: '101001', language: 'Chinese' },
      http,
    );
    expect(res.mime).toBe('audio/mpeg');
    expect(new Uint8Array(res.data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    const req = seen.req;
    expect(req).toBeDefined();
    if (!req) throw new Error('no request captured');
    expect(req.url).toBe('https://tts.tencentcloudapi.com/');
    expect(req.method).toBe('POST');
    expect(req.headers?.['X-TC-Action']).toBe('TextToVoice');
    expect(req.headers?.['Authorization']).toContain(
      'TC3-HMAC-SHA256 Credential=AKIDtestSecretIdExample/',
    );
    const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      Text: '你好，世界。',
      VoiceType: 101001,
      PrimaryLanguage: 1,
      Codec: 'mp3',
      SampleRate: 16000,
      EnableSubtitle: false,
    });
    expect(typeof body.SessionId).toBe('string');
  });

  it('超长句子分块合成并去掉后续 ID3 头', async () => {
    const bodies: string[] = [];
    const tag = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
    let n = 0;
    const http: HttpFn = async (req) => {
      bodies.push(req.body ?? '');
      n++;
      return audioResponse(new Uint8Array([...tag, n]));
    };
    const text = '这是用于测试分块合成的句子，'.repeat(14) + '结束。';
    const res = await tencentTtsProvider.synthesize(
      account(),
      { text, voice: '101001', language: 'Chinese' },
      http,
    );
    expect(bodies.length).toBeGreaterThan(1);
    const texts = bodies.map((b) => (JSON.parse(b) as { Text: string }).Text);
    expect(texts.join('')).toBe(text);
    expect(texts.every((t) => [...t].length <= 120)).toBe(true);
    expect(new Uint8Array(res.data)).toEqual(new Uint8Array([1, 2]));
  });

  it('sanitize 去除 emoji / 零宽 / Markdown 残留，纯符号句子用静音', async () => {
    expect(sanitizeTencentText(' 你好🙂 **加粗** #标题\n\u200b—— ')).toBe('你好 加粗 标题 ——');
    expect(sanitizeTencentText('😀——…')).toBe('——…');

    let called = 0;
    const http: HttpFn = async () => {
      called++;
      return audioResponse(new Uint8Array([1]));
    };
    const res = await tencentTtsProvider.synthesize(
      account(),
      { text: '😀——…', voice: '101001', language: 'Chinese' },
      http,
    );
    expect(called).toBe(0);
    expect(res.mime).toBe('audio/mpeg');
    expect(new Uint8Array(res.data).length).toBeGreaterThan(100);
  });

  it('InvalidText 时去掉标点重试，而不是让整篇失败', async () => {
    const texts: string[] = [];
    let calls = 0;
    const http: HttpFn = async (req) => {
      calls++;
      const body = JSON.parse(req.body ?? '{}') as { Text: string };
      texts.push(body.Text);
      if (calls === 1) {
        return {
          status: 200,
          json: {
            Response: {
              Error: {
                Code: 'InvalidParameter.InvalidText',
                Message: "Please check your text, which hasn't valid words or has invalid words.",
              },
            },
          },
        };
      }
      return audioResponse(new Uint8Array([7]));
    };
    const res = await tencentTtsProvider.synthesize(
      account(),
      { text: 'Hello, world! **bold**', voice: '101001', language: 'Chinese' },
      http,
    );
    expect(texts).toEqual(['Hello, world! bold', 'Hello world bold']);
    expect(new Uint8Array(res.data)).toEqual(new Uint8Array([7]));
  });

  it('HTTP 200 中的 Response.Error 会抛出可读错误', async () => {
    const http: HttpFn = async () => ({
      status: 200,
      json: { Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: '签名错误' } } },
    });
    await expect(
      tencentTtsProvider.synthesize(
        account(),
        { text: '你好', voice: '101001', language: 'Chinese' },
        http,
      ),
    ).rejects.toThrow('AuthFailure.SignatureFailure');
  });

  it('chunkTencentText 不会丢失文本', () => {
    const text = '第一句。第二句！第三句？';
    expect(chunkTencentText(text, 5).join('')).toBe(text);
    expect(primaryLanguage('Chinese', 'hello')).toBe(1);
    expect(primaryLanguage('English', 'hello')).toBe(2);
    expect(primaryLanguage('Auto', 'hello')).toBe(2);
  });
});
