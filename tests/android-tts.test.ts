import { describe, expect, it } from 'vitest';
import {
  androidTtsProvider,
  bridgeAccountUrl,
  bridgeControl,
  bridgeDebugLog,
  bridgePlay,
  bridgeState,
} from '../src/core/providers/android-tts';
import type { HttpFn, TtsAccountConfig } from '../src/core/providers/types';

const account = (patch: Partial<TtsAccountConfig> = {}): TtsAccountConfig => ({
  id: 'bridge',
  name: '朗读桥',
  providerId: 'android-tts',
  baseUrl: 'http://127.0.0.1:8790/',
  apiKey: 'token-123',
  voice: '',
  language: 'Chinese',
  ...patch,
});

describe('Android 朗读桥客户端', () => {
  it('默认地址去尾斜杠，并支持只写 host', () => {
    expect(bridgeAccountUrl(account())).toBe('http://127.0.0.1:8790');
    expect(bridgeAccountUrl(account({ baseUrl: '192.168.1.2:8790' }))).toBe(
      'http://192.168.1.2:8790',
    );
  });

  it('/play 发送 system 模式、配对令牌和整篇句子', async () => {
    const seen: Array<{
      url: string;
      method: string;
      headers?: Record<string, string>;
      body?: string;
    }> = [];
    const http: HttpFn = async (req) => {
      seen.push(req);
      return { status: 200, json: { ok: true, total: 2 } };
    };
    await bridgePlay(
      account(),
      {
        mode: 'system',
        title: '测试笔记',
        sentences: ['第一句', '第二句'],
        start: 1,
        rate: 1.25,
        chapterSound: false,
      },
      http,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://127.0.0.1:8790/play');
    expect(seen[0].method).toBe('POST');
    expect(seen[0].headers?.['Authorization']).toBe('Bearer token-123');
    expect(seen[0].headers?.['Content-Type']).toBe('application/json');
    expect(JSON.parse(seen[0].body ?? '{}')).toMatchObject({
      mode: 'system',
      start: 1,
      rate: 1.25,
      chapterSound: false,
    });
  });

  it('mimo 模式把 MiMo 凭据和朗读桥凭据分开传递', async () => {
    let body: Record<string, unknown> = {};
    const http: HttpFn = async (req) => {
      body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      return { status: 200, json: { ok: true, total: 1 } };
    };
    await bridgePlay(
      account(),
      {
        mode: 'mimo',
        title: '在线测试',
        sentences: ['第一句'],
        start: 0,
        rate: 1,
        chapterSound: false,
        mimo: {
          host: 'api.xiaomimimo.com',
          key: 'mimo-key',
          model: 'mimo-v2.5-tts',
          voice: 'mimo_default',
          style: '',
        },
      },
      http,
    );
    expect(body.mode).toBe('mimo');
    expect(body.mimo).toMatchObject({
      host: 'api.xiaomimimo.com',
      key: 'mimo-key',
      model: 'mimo-v2.5-tts',
      voice: 'mimo_default',
    });
  });

  it('/state 解析进度，/control 转发动作', async () => {
    const seen: string[] = [];
    const http: HttpFn = async (req) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.url.endsWith('/state')) {
        return {
          status: 200,
          json: { ok: true, playing: true, paused: false, index: 3, total: 9, done: false },
        };
      }
      return { status: 200, json: { ok: true } };
    };
    const state = await bridgeState(account(), http);
    expect(state.index).toBe(3);
    await bridgeControl(account(), 'next', http);
    expect(seen).toEqual(['GET http://127.0.0.1:8790/state', 'POST http://127.0.0.1:8790/control']);
  });

  it('/debug 读取原生诊断日志并丢弃坏行', async () => {
    const http: HttpFn = async (req) => {
      expect(req.url).toBe('http://127.0.0.1:8790/debug');
      return {
        status: 200,
        json: {
          seq: 2,
          lines: [
            { seq: 1, t: 1000, msg: 'synth ok idx=0' },
            { seq: 2, t: 2000, msg: 'media start idx=0' },
            { seq: 'bad', t: 3000, msg: 'ignored' },
          ],
        },
      };
    };
    const lines = await bridgeDebugLog(account(), http);
    expect(lines).toHaveLength(2);
    expect(lines[1].msg).toBe('media start idx=0');
  });

  it('令牌错误时抛出 HTTP 401，健康检查返回失败', async () => {
    const http: HttpFn = async () => ({ status: 401, text: '{"error":"unauthorized"}' });
    await expect(bridgeState(account({ apiKey: 'bad' }), http)).rejects.toThrow('HTTP 401');
    const health = await androidTtsProvider.checkHealth?.(account({ apiKey: 'bad' }), http);
    expect(health?.ok).toBe(false);
  });
});
