import { requestUrl } from 'obsidian';
import type { HealthResult, HttpFn, TtsAccountConfig, TtsProvider } from './types';

export const ANDROID_BRIDGE_PROVIDER_ID = 'android-tts';
export const ANDROID_BRIDGE_DEFAULT_URL = 'http://127.0.0.1:8790';

/** 朗读桥的播放状态（只声明插件用到的字段）。 */
export interface AndroidBridgeState {
  ok?: boolean;
  playing: boolean;
  paused: boolean;
  index: number;
  total: number;
  done: boolean;
  error?: string;
  engine?: string;
  fallback?: boolean;
}

export interface AndroidBridgePlayRequest {
  mode: 'system' | 'mimo';
  title: string;
  sentences: string[];
  start: number;
  rate: number;
  chapterSound: false;
  /** mode=mimo 时的原生合成参数；key 只经本机回环传给朗读桥。 */
  mimo?: {
    host: string;
    key: string;
    model: string;
    voice: string;
    style: string;
  };
}

export type AndroidBridgeControlAction = 'pause' | 'resume' | 'stop' | 'next' | 'prev';

export interface AndroidBridgeLogLine {
  seq: number;
  t: number;
  msg: string;
}

export function bridgeAccountUrl(account: TtsAccountConfig): string {
  const raw = (account.baseUrl || ANDROID_BRIDGE_DEFAULT_URL).trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
}

async function bridgeRequest(
  account: TtsAccountConfig,
  http: HttpFn,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<unknown> {
  const token = (account.apiKey ?? '').trim();
  const r = await http({
    url: `${bridgeAccountUrl(account)}${path}`,
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = r.text ?? '';
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`朗读桥 HTTP ${r.status}${text ? `：${text.slice(0, 160)}` : ''}`);
  }
  try {
    return r.json ?? (text ? JSON.parse(text) : {});
  } catch {
    throw new Error('朗读桥返回了无法解析的数据');
  }
}

/** Obsidian 桌面/移动端通用的原生 HTTP（requestUrl 绕过 CORS）。 */
const defaultHttp: HttpFn = async (req) => {
  const r = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false,
  });
  return { status: r.status, json: r.json, text: r.text };
};

export async function bridgeState(
  account: TtsAccountConfig,
  http: HttpFn = defaultHttp,
): Promise<AndroidBridgeState> {
  return (await bridgeRequest(account, http, '/state', 'GET')) as AndroidBridgeState;
}

export async function bridgePlay(
  account: TtsAccountConfig,
  req: AndroidBridgePlayRequest,
  http: HttpFn = defaultHttp,
): Promise<void> {
  await bridgeRequest(account, http, '/play', 'POST', req);
}

export async function bridgeControl(
  account: TtsAccountConfig,
  action: AndroidBridgeControlAction,
  http: HttpFn = defaultHttp,
): Promise<void> {
  await bridgeRequest(account, http, '/control', 'POST', { action });
}

export async function bridgeDebugLog(
  account: TtsAccountConfig,
  http: HttpFn = defaultHttp,
): Promise<AndroidBridgeLogLine[]> {
  const r = (await bridgeRequest(account, http, '/debug', 'GET')) as {
    lines?: AndroidBridgeLogLine[];
  };
  if (!Array.isArray(r?.lines)) return [];
  return r.lines.filter(
    (line) =>
      line && Number.isFinite(line.seq) && Number.isFinite(line.t) && typeof line.msg === 'string',
  );
}

export async function bridgeHealth(
  account: TtsAccountConfig,
  http: HttpFn = defaultHttp,
): Promise<HealthResult> {
  try {
    const state = await bridgeState(account, http);
    if (!state.ok) return { ok: false, message: '朗读桥未返回正常状态' };
    return {
      ok: true,
      message: state.playing
        ? `已连接；当前在播放第 ${state.index + 1} 句`
        : '已连接；Android 系统语音可用',
    };
  } catch (e) {
    return {
      ok: false,
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Android 系统 TTS（朗读桥）。真正的 android.speech.tts.TextToSpeech 在
 * 外部的「朗读桥」App 内运行；社区插件只能通过回环 HTTP 与它通信。
 */
export const androidTtsProvider: TtsProvider = {
  id: ANDROID_BRIDGE_PROVIDER_ID,
  name: 'Android 系统 TTS（朗读桥）',
  androidBridge: true,
  capabilities: { cacheable: false, pregeneratable: false, voiceList: false, direct: true },
  defaults: () => ({ baseUrl: ANDROID_BRIDGE_DEFAULT_URL, language: 'Chinese' }),
  async listVoices() {
    return [];
  },
  async checkHealth(account, http = defaultHttp) {
    return bridgeHealth(account, http);
  },
  async synthesize() {
    throw new Error('Android 朗读桥由原生系统 TTS 直接播放，不返回音频数据');
  },
};
