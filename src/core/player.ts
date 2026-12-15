import { Notice } from 'obsidian';
import { t } from '../i18n';
import type { ResolvedVoice } from './accounts';
import type { Synthesizer } from './synth-service';
import {
  bindMediaSession,
  clearMediaSession,
  updateMediaState,
  updatePositionState,
} from './mediasession';
import type { ReadingUnit } from './sentences';
import {
  bridgeControl,
  bridgePlay,
  bridgeState,
  type AndroidBridgePlayRequest,
  type AndroidBridgeState,
  type AndroidBridgeControlAction,
} from './providers/android-tts';
import type { TtsAccountConfig } from './providers/types';

export interface PlayerState {
  playing: boolean;
  paused: boolean;
  loading: boolean;
  currentIdx: number;
  total: number;
}

/** 回主页时记住的播放位置：按句子身份记录，笔记编辑后仍能定位到同一句。 */
export interface ResumePoint {
  id: string;
  occurrence: number;
}

export interface PlayerDeps {
  synth: Synthesizer;
  getVoice(): ResolvedVoice;
  getRate(): number;
  getSkipBackSeconds(): number;
  getNotePath(): string | null;
  getNoteTitle(): string;
  /** 记住的位置发生变化时通知宿主持久化。 */
  onResumePointsChange?(): void;
  /** 已配置的 Android 朗读桥账号（用于把 MiMo 等在线朗读交给原生前台服务）。 */
  getBridgeAccount?(): TtsAccountConfig | null;
  /** 移动端是否整篇预缓冲（false = 按需，只预取后 4 句）。 */
  getCloudPreload?(): boolean;
  /** 写入插件诊断日志（不包含 API Key 等敏感值）。 */
  logDiagnostic?(message: string): void;
}

/** 播放时向后预取的句数：屏幕熄灭后仍能连续播完已备好的音频。 */
const PREFETCH_AHEAD = 4;
const MSE_MIME = 'audio/mpeg';

interface MseSegment {
  idx: number;
  start: number;
  end: number;
}

/**
 * 回退 N 秒的落点计算（纯函数，便于单测）。
 * 当前句剩余不足时按已播句的历史时长逐句回溯；遇到未知时长的句子则从该句开头重播。
 */
export function computeSeekBack(
  currentIdx: number,
  currentSec: number,
  backSec: number,
  durationOf: (idx: number) => number | undefined,
): { idx: number; offsetSec: number } {
  if (currentIdx < 0) return { idx: 0, offsetSec: 0 };
  if (currentSec >= backSec) return { idx: currentIdx, offsetSec: currentSec - backSec };
  let remaining = backSec - currentSec;
  for (let i = currentIdx - 1; i >= 0; i--) {
    const d = durationOf(i);
    if (d === undefined) return { idx: i, offsetSec: 0 };
    if (remaining > d) {
      remaining -= d;
      continue;
    }
    return { idx: i, offsetSec: d - remaining };
  }
  return { idx: 0, offsetSec: 0 };
}

/** 播放状态机：句级连读、预取、回退；gen 计数器作废过期的异步结果。整篇预生成由队列模块负责。 */
export class Player {
  private units: ReadingUnit[] = [];
  private idIndex = new Map<string, number>();
  private audio: HTMLAudioElement | null = null;
  private gen = 0;
  private curIdx = -1;
  private playingFlag = false;
  private pausedFlag = false;
  private loadingFlag = false;
  private urlCache = new Map<string, string>();
  /** 已播句的历史时长（秒），seekBack 跨句回溯用 */
  private durations = new Map<number, number>();
  private pendingSeek: number | null = null;
  private noteTitle = '';
  private notePath: string | null = null;
  /** 各笔记的暂停位置：回主页停止后，再按播放可从原句继续。 */
  private resumePoints = new Map<string, ResumePoint>();
  /** 已合成好、等待播放的句子音频（按当前 units 下标）。 */
  private preparedUrls = new Map<number, string>();
  /** 正在预取的句子；避免同一句重复请求。 */
  private prefetchTasks = new Map<number, Promise<string>>();
  /** units / 停止操作会让预取结果失效。 */
  private prefetchVersion = 0;
  /** 移动端连续播放：所有句子追加进一个 MediaSource，避免句间依赖 JS 重新起播。 */
  private continuous = false;
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private mediaSourceUrl: string | null = null;
  private mseSegments: MseSegment[] = [];
  private mseDuration = 0;
  /** Android 朗读桥会话：原生 App 负责发声，插件只下发句子并轮询进度。 */
  private bridgeActive = false;
  private bridgeAccount: TtsAccountConfig | null = null;
  private bridgeTimer: number | null = null;
  private bridgePollBusy = false;
  private bridgeIdlePolls = 0;
  private bridgeErrors = 0;
  private bridgeLastError = '';
  private bridgeLastLoggedSignature = '';

  private stateListeners = new Set<(s: PlayerState) => void>();
  private currentListeners = new Set<(unit: ReadingUnit | null) => void>();

  constructor(private deps: PlayerDeps) {
    bindMediaSession({
      play: () => this.play(),
      pause: () => this.pause(),
      stop: () => this.stop(),
      prev: () => this.prev(),
      next: () => this.next(),
      seekBack: () => this.seekBack(),
    });
  }

  private log(message: string): void {
    this.deps.logDiagnostic?.(message);
  }

  /** 多订阅者：面板、正文高亮器各自订阅，互不覆盖。 */
  onState(cb: (s: PlayerState) => void): () => void {
    this.stateListeners.add(cb);
    cb(this.getState());
    return () => this.stateListeners.delete(cb);
  }

  onCurrent(cb: (unit: ReadingUnit | null) => void): () => void {
    this.currentListeners.add(cb);
    return () => this.currentListeners.delete(cb);
  }

  /** 切换/刷新笔记：重建句子集；播放中先停止（续播由调用方按当前句 id 处理）。 */
  setNote(units: ReadingUnit[], opts: { title: string; path: string | null }): void {
    const pathChanged = this.notePath !== opts.path;
    if (this.playingFlag) this.stop();
    else {
      this.resetContinuous();
      if (this.bridgeActive) this.clearBridgeSession(true);
    }
    this.units = units;
    this.idIndex = new Map(units.map((u, k) => [u.id, k]));
    this.noteTitle = opts.title;
    this.notePath = opts.path;
    if (pathChanged) this.curIdx = -1;
    this.durations.clear();
    this.pendingSeek = null;
    this.invalidatePrepared();
    this.emit();
  }

  getUnits(): ReadingUnit[] {
    return this.units;
  }

  currentUnit(): ReadingUnit | null {
    return this.curIdx >= 0 ? (this.units[this.curIdx] ?? null) : null;
  }

  getState(): PlayerState {
    return {
      playing: this.playingFlag,
      paused: this.pausedFlag,
      loading: this.loadingFlag,
      currentIdx: this.curIdx,
      total: this.units.length,
    };
  }

  isPlaying(): boolean {
    return this.playingFlag && !this.pausedFlag;
  }

  /** 通知外部状态刷新（如点读模式开关变化后面板重绘）。 */
  notifyExternal(): void {
    this.emit();
  }

  /** 点击朗读：按 (id, occurrence) 精确定位重复句中的某一个；缺 occurrence 时取第一个。 */
  playFromId(id: string, occurrence = 0): void {
    let i = this.units.findIndex((u) => u.id === id && u.occurrence === occurrence);
    if (i === -1) i = this.idIndex.get(id) ?? -1;
    if (i === -1) {
      new Notice(t('player.sentence-changed'));
      return;
    }
    void this.playIndex(i, ++this.gen);
  }

  playFromIndex(i: number): void {
    if (i < 0 || i >= this.units.length) return;
    void this.playIndex(i, ++this.gen);
  }

  play(): void {
    if (this.units.length === 0) {
      new Notice(t('player.no-content'));
      return;
    }
    if (this.pausedFlag) {
      if (this.bridgeActive) {
        this.pausedFlag = false;
        this.emit();
        void this.controlBridge('resume');
        return;
      }
      if (this.audio) {
        void this.audio.play().catch(() => {});
        this.pausedFlag = false;
        this.emit();
        return;
      }
    }
    // 从「回主页」记住的位置继续；找不到（笔记改过）就从第一句开始
    let startIdx = Math.max(0, this.curIdx);
    if (this.curIdx < 0) {
      const saved = this.resumePoints.get(this.notePath ?? '');
      if (saved) {
        const idx = this.units.findIndex(
          (u) => u.id === saved.id && u.occurrence === saved.occurrence,
        );
        if (idx >= 0) startIdx = idx;
      }
    }
    void this.playIndex(startIdx, ++this.gen);
  }

  /** 回主页/打开文件抽屉时调用：停止声音，但记住当前句，下次播放接着读。 */
  async suspend(): Promise<void> {
    // 朗读桥在原生端跑，进度可能领先于上次轮询；暂停前先同步一次
    if (this.bridgeActive) await this.refreshBridgePosition();
    this.log(
      `suspend continuous=${this.continuous} bridge=${this.bridgeActive} idx=${this.curIdx} state=${JSON.stringify(this.getState())}`,
    );
    if (this.continuous) this.syncContinuousPosition();
    const unit = this.currentUnit();
    const path = this.notePath;
    if (unit && path) {
      this.resumePoints.set(path, { id: unit.id, occurrence: unit.occurrence });
      this.deps.onResumePointsChange?.();
    }
    this.stopInternal(false);
  }

  getResumePoints(): Record<string, ResumePoint> {
    return Object.fromEntries(Array.from(this.resumePoints, ([k, v]) => [k, { ...v }]));
  }

  setResumePoints(points: Record<string, ResumePoint> | null | undefined): void {
    this.resumePoints.clear();
    if (!points) return;
    for (const [path, point] of Object.entries(points)) {
      if (typeof point?.id === 'string' && Number.isFinite(point.occurrence)) {
        this.resumePoints.set(path, { id: point.id, occurrence: point.occurrence });
      }
    }
  }

  pause(): void {
    if (this.bridgeActive) {
      if (this.playingFlag && !this.pausedFlag) {
        this.pausedFlag = true;
        this.emit();
        void this.controlBridge('pause');
      }
      return;
    }
    if (this.audio && !this.audio.paused) {
      this.audio.pause();
      this.pausedFlag = true;
      this.emit();
    } else if (this.playingFlag && this.deps.getVoice().provider.capabilities.direct) {
      this.deps.getVoice().provider.cancelDirect?.();
      this.pausedFlag = true;
      this.emit();
    }
  }

  stop(): void {
    this.stopInternal(true);
  }

  private stopInternal(clearResumePoint: boolean): void {
    this.gen++;
    if (this.bridgeActive) this.clearBridgeSession(true);
    const { provider } = this.deps.getVoice();
    provider.cancelDirect?.();
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute('src');
    }
    this.resetContinuous();
    this.playingFlag = false;
    this.pausedFlag = false;
    this.loadingFlag = false;
    this.curIdx = -1;
    this.invalidatePrepared();
    if (clearResumePoint) {
      const path = this.notePath ?? '';
      if (path && this.resumePoints.delete(path)) this.deps.onResumePointsChange?.();
    }
    this.fireCurrent(null);
    clearMediaSession();
    this.emit();
  }

  next(): void {
    if (this.bridgeActive) {
      void this.controlBridge('next');
      return;
    }
    if (this.curIdx < this.units.length - 1) this.playFromIndex(this.curIdx + 1);
  }

  prev(): void {
    if (this.bridgeActive) {
      void this.controlBridge('prev');
      return;
    }
    if (this.curIdx > 0) this.playFromIndex(this.curIdx - 1);
  }

  /** 回退 N 秒：当前句内 seek；不足则按历史时长跨句回溯。 */
  seekBack(): void {
    if (this.curIdx < 0) return;
    if (this.bridgeActive) {
      // 原生 TTS 不暴露句内时间；回退按上一句近似
      this.prev();
      return;
    }
    const back = this.deps.getSkipBackSeconds();
    if (this.continuous) {
      const a = this.audio;
      const seg = this.segmentForCurrent();
      if (!a || !seg) return;
      const target = computeSeekBack(this.curIdx, a.currentTime - seg.start, back, (i) =>
        this.durations.get(i),
      );
      const targetSeg = this.mseSegments.find((s) => s.idx === target.idx);
      if (targetSeg) {
        const dur = targetSeg.end - targetSeg.start;
        a.currentTime = targetSeg.start + Math.min(target.offsetSec, Math.max(dur - 0.05, 0));
        this.syncContinuousPosition();
      } else {
        this.pendingSeek = target.offsetSec;
        this.playFromIndex(target.idx);
      }
      return;
    }
    const target = computeSeekBack(this.curIdx, this.audio?.currentTime ?? 0, back, (i) =>
      this.durations.get(i),
    );
    if (this.deps.getVoice().provider.capabilities.direct) {
      // Web Speech 无法句内 seek：跳到计算出的句子从头播放
      this.playFromIndex(target.idx);
      return;
    }
    if (target.idx === this.curIdx && this.audio) {
      this.audio.currentTime = target.offsetSec;
      return;
    }
    this.pendingSeek = target.offsetSec;
    this.playFromIndex(target.idx);
  }

  /** 快进 N 秒：当前句内 seek；越界则跳到下一句开头（近似）。 */
  seekForward(): void {
    if (this.curIdx < 0) return;
    if (this.bridgeActive) {
      this.next();
      return;
    }
    if (this.deps.getVoice().provider.capabilities.direct) {
      this.next();
      return;
    }
    if (this.continuous) {
      const a = this.audio;
      const seg = this.segmentForCurrent();
      if (!a || !seg) return;
      const fwd = this.deps.getSkipBackSeconds();
      const dur = seg.end - seg.start;
      const pos = a.currentTime - seg.start;
      if (pos + fwd >= dur - 0.05) {
        this.next();
        return;
      }
      a.currentTime += fwd;
      return;
    }
    const a = this.audio;
    if (!a) return;
    const fwd = this.deps.getSkipBackSeconds();
    if (isFinite(a.duration) && a.currentTime + fwd >= a.duration - 0.05) {
      this.next();
      return;
    }
    a.currentTime = Math.min(a.currentTime + fwd, Math.max((a.duration || 0) - 0.05, 0));
  }

  /** 当前句内播放位置（面板进度条轮询用）；非音频引擎或未播放时为 null。 */
  getPosition(): { positionSec: number; durationSec: number } | null {
    const a = this.audio;
    if (this.bridgeActive) return null;
    if (!a || this.deps.getVoice().provider.capabilities.direct) return null;
    if (this.continuous) {
      const seg = this.segmentForCurrent();
      if (!seg) return null;
      const dur = seg.end - seg.start;
      return {
        positionSec: Math.min(Math.max(a.currentTime - seg.start, 0), dur),
        durationSec: dur,
      };
    }
    if (!isFinite(a.duration) || a.duration <= 0) return null;
    return { positionSec: a.currentTime, durationSec: a.duration };
  }

  /** 句内 seek（面板进度条拖动）。 */
  seekTo(sec: number): void {
    if (this.bridgeActive) return;
    const a = this.audio;
    if (!a) return;
    if (this.continuous) {
      const seg = this.segmentForCurrent();
      if (!seg) return;
      const dur = seg.end - seg.start;
      a.currentTime = seg.start + Math.min(Math.max(sec, 0), Math.max(dur - 0.05, 0));
      return;
    }
    if (!isFinite(a.duration)) return;
    a.currentTime = Math.min(Math.max(sec, 0), a.duration - 0.05);
  }

  setRate(r: number): void {
    if (this.bridgeActive) {
      // 朗读桥的语速在 /play 里生效：用新语速从当前句重新下发
      if (this.curIdx >= 0) this.playFromIndex(this.curIdx);
      return;
    }
    if (this.audio) this.audio.playbackRate = r;
  }

  /** 释放资源（插件卸载）。 */
  dispose(): void {
    this.stop();
    for (const url of this.urlCache.values()) URL.revokeObjectURL(url);
    this.urlCache.clear();
  }

  private emit(): void {
    const s = this.getState();
    for (const cb of this.stateListeners) cb(s);
  }

  private fireCurrent(unit: ReadingUnit | null): void {
    for (const cb of this.currentListeners) cb(unit);
  }

  private ensureAudio(): HTMLAudioElement {
    if (!this.audio) {
      this.audio = new Audio();
      this.audio.preload = 'auto';
      this.audio.setAttribute('playsinline', '');
      this.audio.addEventListener('ended', () => {
        if (this.continuous) {
          this.stop();
        } else if (this.curIdx >= 0 && this.curIdx < this.units.length - 1) {
          void this.playIndex(this.curIdx + 1, this.gen);
        } else {
          this.stop();
        }
      });
      this.audio.addEventListener('loadedmetadata', () => {
        const a = this.audio;
        if (!a) return;
        if (this.continuous) return;
        if (this.curIdx >= 0 && isFinite(a.duration)) {
          this.durations.set(this.curIdx, a.duration);
        }
        if (this.pendingSeek !== null && isFinite(a.duration)) {
          a.currentTime = Math.min(this.pendingSeek, Math.max(a.duration - 0.05, 0));
          this.pendingSeek = null;
        }
        updatePositionState(a.duration, a.currentTime, a.playbackRate);
      });
      this.audio.addEventListener('timeupdate', () => {
        const a = this.audio;
        if (!a) return;
        if (this.continuous) {
          this.syncContinuousPosition();
          return;
        }
        updatePositionState(a.duration, a.currentTime, a.playbackRate);
      });
      this.audio.addEventListener('waiting', () => {
        if (!this.continuous || !this.playingFlag || this.pausedFlag) return;
        this.log(
          `audio waiting idx=${this.curIdx} segments=${this.mseSegments.length}/${this.units.length} time=${this.audio?.currentTime.toFixed(1) ?? ''}`,
        );
        this.loadingFlag = true;
        this.emit();
      });
      this.audio.addEventListener('playing', () => {
        if (!this.continuous || !this.loadingFlag) return;
        this.loadingFlag = false;
        this.emit();
      });
    }
    return this.audio;
  }

  private canUseContinuous(): boolean {
    if (typeof document === 'undefined' || typeof MediaSource === 'undefined') return false;
    return document.body.classList.contains('is-mobile') && MediaSource.isTypeSupported(MSE_MIME);
  }

  private canUseBridgeCloud(): boolean {
    return typeof document !== 'undefined' && document.body.classList.contains('is-mobile');
  }

  /** 释放当前连续音频流（保留已预取的句子 URL）。 */
  private resetContinuous(): void {
    this.continuous = false;
    this.mediaSource = null;
    this.sourceBuffer = null;
    if (this.mediaSourceUrl) {
      URL.revokeObjectURL(this.mediaSourceUrl);
      this.mediaSourceUrl = null;
    }
    this.mseSegments = [];
    this.mseDuration = 0;
  }

  private segmentForCurrent(): MseSegment | null {
    return this.mseSegments.find((s) => s.idx === this.curIdx) ?? null;
  }

  /** 根据连续音频的当前时间定位句子并同步高亮/UI。 */
  private syncContinuousPosition(): void {
    const a = this.audio;
    if (!a || !this.continuous) return;
    let seg: MseSegment | null = null;
    for (let i = this.mseSegments.length - 1; i >= 0; i--) {
      if (a.currentTime >= this.mseSegments[i].start) {
        seg = this.mseSegments[i];
        break;
      }
    }
    if (!seg) seg = this.mseSegments[0] ?? null;
    if (!seg) return;
    if (seg.idx !== this.curIdx) {
      this.curIdx = seg.idx;
      const u = this.units[seg.idx] ?? null;
      if (u) {
        this.fireCurrent(u);
        updateMediaState({
          playing: true,
          title: this.noteTitle || this.deps.getNoteTitle(),
          sentence: u.text,
        });
        this.emit();
      }
    }
    const dur = seg.end - seg.start;
    updatePositionState(dur, Math.min(Math.max(a.currentTime - seg.start, 0), dur), a.playbackRate);
  }

  /** 取一句音频的 objectURL：内存 → 共享合成服务（缓存查询 + 合成落缓存，in-flight 去重）。 */
  private async getUrl(text: string): Promise<string> {
    const { provider, account } = this.deps.getVoice();
    if (!provider.capabilities.cacheable || !account) {
      throw new Error('当前引擎不支持音频缓存');
    }
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.deps.synth.synthesize({
          account,
          voice: account.voice,
          text,
          notePath: this.deps.getNotePath(),
          timeoutMs: 30000,
        });
        const hit = this.urlCache.get(r.key);
        if (hit) return hit;
        const url = URL.createObjectURL(r.blob);
        this.urlCache.set(r.key, url);
        return url;
      } catch (e) {
        lastError = e;
        const msg = e instanceof Error ? e.message : String(e);
        this.log(`synth attempt failed attempt=${attempt + 1} textLen=${text.length}: ${msg}`);
        if (attempt === 0) await new Promise((resolve) => window.setTimeout(resolve, 800));
      }
    }
    this.log(`synth failed after retries textLen=${text.length}`);
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** 句子集/播放状态变化后，之前预取的音频下标已失效。 */
  private invalidatePrepared(): void {
    this.prefetchVersion++;
    this.preparedUrls.clear();
    this.prefetchTasks.clear();
  }

  private clearResumePoint(): void {
    const path = this.notePath ?? '';
    if (path && this.resumePoints.delete(path)) this.deps.onResumePointsChange?.();
  }

  /** 预取某一句并缓存 objectURL；同一句只请求一次。 */
  private prefetchUrl(i: number): Promise<string> {
    const ready = this.preparedUrls.get(i);
    if (ready) return Promise.resolve(ready);
    const running = this.prefetchTasks.get(i);
    if (running) return running;
    const unit = this.units[i];
    if (!unit) return Promise.reject(new Error('missing unit'));
    const version = this.prefetchVersion;
    const task = this.getUrl(unit.text)
      .then((url) => {
        if (version === this.prefetchVersion) this.preparedUrls.set(i, url);
        return url;
      })
      .finally(() => {
        if (this.prefetchTasks.get(i) === task) this.prefetchTasks.delete(i);
      });
    this.prefetchTasks.set(i, task);
    return task;
  }

  /** 向后预取若干句：锁屏/息屏后，句间切换不再等待网络合成。 */
  private prefetchAhead(from: number): void {
    for (let k = 1; k <= PREFETCH_AHEAD; k++) {
      const idx = from + k;
      if (idx >= this.units.length) break;
      void this.prefetchUrl(idx).catch(() => {});
    }
  }

  /** 读取单个 MP3 Blob 的时长，用于建立连续音频的时间轴。 */
  private measureBlobDuration(blob: Blob): Promise<number> {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio();
      let timer: number | null = null;
      let done = false;
      const cleanup = (): void => {
        if (timer !== null) window.clearTimeout(timer);
        a.removeAttribute('src');
        URL.revokeObjectURL(url);
      };
      const finish = (duration?: number, error?: Error): void => {
        if (done) return;
        done = true;
        cleanup();
        if (error) reject(error);
        else resolve(duration ?? 0);
      };
      timer = window.setTimeout(() => finish(undefined, new Error('读取音频时长超时')), 8000);
      a.addEventListener(
        'loadedmetadata',
        () => {
          const d = a.duration;
          if (Number.isFinite(d) && d > 0) finish(d);
          else finish(undefined, new Error('无法读取音频时长'));
        },
        { once: true },
      );
      a.addEventListener('error', () => finish(undefined, new Error('无法解析音频')), {
        once: true,
      });
      a.src = url;
    });
  }

  /** 向当前 MediaSource 追加一段 MP3（等待 updateend 保证顺序）。 */
  private async appendMseBlob(blob: Blob, myGen: number): Promise<void> {
    const sb = this.sourceBuffer;
    const ms = this.mediaSource;
    if (!sb || !ms || ms.readyState !== 'open') throw new Error('音频流不可用');
    const buf = await blob.arrayBuffer();
    if (myGen !== this.gen || !this.continuous) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        sb.removeEventListener('updateend', onUpdate);
        sb.removeEventListener('error', onError);
      };
      const onUpdate = (): void => {
        cleanup();
        resolve();
      };
      const onError = (): void => {
        cleanup();
        reject(new Error('音频追加失败'));
      };
      sb.addEventListener('updateend', onUpdate);
      sb.addEventListener('error', onError);
      try {
        sb.appendBuffer(buf);
      } catch (e) {
        cleanup();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** 把当前句之后的句子按顺序追加进同一个连续音频流。 */
  private async appendContinuousRest(startIdx: number, myGen: number): Promise<void> {
    let idx = startIdx;
    while (idx < this.units.length) {
      if (myGen !== this.gen || !this.continuous) return;
      try {
        this.prefetchAhead(idx);
        let url = this.preparedUrls.get(idx);
        if (!url) url = await this.prefetchUrl(idx);
        if (myGen !== this.gen || !this.continuous) return;
        const blob = await (await fetch(url)).blob();
        if (myGen !== this.gen || !this.continuous) return;
        let duration = this.durations.get(idx);
        if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
          duration = await this.measureBlobDuration(blob);
        }
        if (myGen !== this.gen || !this.continuous) return;
        await this.appendMseBlob(blob, myGen);
        if (myGen !== this.gen || !this.continuous) return;
        const start = this.mseDuration;
        this.mseSegments.push({ idx, start, end: start + duration });
        this.mseDuration = start + duration;
        this.durations.set(idx, duration);
        idx++;
      } catch (e) {
        if (myGen !== this.gen || !this.continuous) return;
        const msg = e instanceof Error ? e.message : String(e);
        console.error('[voice-aloud] continuous append failed:', e);
        this.log(
          `mse append failed idx=${idx} segments=${this.mseSegments.length}/${this.units.length}: ${msg}`,
        );
        new Notice(`${t('player.tts-failed')}：${msg.slice(0, 160)}`);
        this.stop();
        return;
      }
    }
    if (myGen !== this.gen || !this.continuous) return;
    const ms = this.mediaSource;
    if (ms && ms.readyState === 'open') {
      try {
        ms.endOfStream();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 移动端使用连续音频流：把所有后续句子作为同一段 MediaSource 媒体播放。
   * 任何一个句子播完都不会让 HTMLAudio 进入 ended；锁屏后即使 JS 被挂起，
   * 已追加的音频也能继续播放，不再依赖下一句的 ended 回调。
   */
  private async tryStartContinuous(i: number, myGen: number, rate: number): Promise<boolean> {
    if (!this.canUseContinuous()) return false;
    // 默认按需：本句合成完就播，只预取后 4 句。整篇预缓冲是可选的锁屏优化，
    // 否则一首长笔记会在开始前把后面所有句子都请求/计费一次。
    if (!(this.deps.getCloudPreload?.() ?? false)) return false;
    let url = this.preparedUrls.get(i);
    if (!url) url = await this.prefetchUrl(i);
    if (myGen !== this.gen) return true;
    const blob = await (await fetch(url)).blob();
    if (myGen !== this.gen) return true;
    if (blob.type.split(';')[0].trim() !== MSE_MIME) return false;
    let duration: number;
    try {
      duration = await this.measureBlobDuration(blob);
    } catch {
      return false;
    }
    if (myGen !== this.gen) return true;
    if (duration <= 0 || !Number.isFinite(duration)) return false;

    this.resetContinuous();
    const mediaSource = new MediaSource();
    const mediaSourceUrl = URL.createObjectURL(mediaSource);
    const audio = this.ensureAudio();
    this.continuous = true;
    this.mediaSource = mediaSource;
    this.mediaSourceUrl = mediaSourceUrl;
    audio.pause();
    audio.src = mediaSourceUrl;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('音频流打开超时')), 5000);
        mediaSource.addEventListener(
          'sourceopen',
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        mediaSource.addEventListener(
          'error',
          () => {
            window.clearTimeout(timer);
            reject(new Error('音频流打开失败'));
          },
          { once: true },
        );
      });
    } catch {
      if (myGen === this.gen) {
        this.resetContinuous();
        audio.removeAttribute('src');
      }
      return false;
    }
    if (myGen !== this.gen) return true;
    try {
      this.sourceBuffer = mediaSource.addSourceBuffer(MSE_MIME);
    } catch {
      this.resetContinuous();
      audio.removeAttribute('src');
      return false;
    }
    await this.appendMseBlob(blob, myGen);
    if (myGen !== this.gen) return true;
    this.mseSegments.push({ idx: i, start: 0, end: duration });
    this.mseDuration = duration;
    this.durations.set(i, duration);
    // 锁屏后 Android WebView 可能挂起 JS，届时无法再合成/追加后续句子。
    // 因此移动端先把整段剩余音频全部追加进同一个 MediaSource，再开始播放；
    // 这样屏幕熄灭后音频管线不依赖 JS 也能一直读到结尾。
    if (this.units.length - i > 8) {
      this.log(`mse prebuffer start idx=${i} remaining=${this.units.length - i}`);
      new Notice(t('player.preparing', { total: this.units.length - i }));
    }
    this.prefetchAhead(i);
    await this.appendContinuousRest(i + 1, myGen);
    if (myGen !== this.gen) return true;
    if (!this.continuous) return true;
    this.log(
      `mse prebuffer complete idx=${i} segments=${this.mseSegments.length}/${this.units.length} duration=${this.mseDuration.toFixed(1)}s`,
    );
    this.loadingFlag = false;
    this.emit();

    if (this.pendingSeek !== null) {
      const offset = Math.min(Math.max(this.pendingSeek, 0), Math.max(duration - 0.05, 0));
      if (offset > 0) audio.currentTime = offset;
      this.pendingSeek = null;
    }
    audio.playbackRate = rate;
    void audio.play().catch((e) => {
      console.warn('[voice-aloud] audio.play failed:', e);
      this.log(`audio.play failed idx=${i}: ${String(e)}`);
      if (myGen === this.gen && document.visibilityState === 'visible') {
        new Notice(`${t('player.play-failed')}：${String(e).slice(0, 120)}`);
      }
    });
    return true;
  }

  /** 结束一次朗读桥播放并清理轮询。sendStop=true 时顺带通知原生端停止。 */
  private clearBridgeSession(sendStop: boolean): void {
    if (this.bridgeTimer !== null) {
      window.clearInterval(this.bridgeTimer);
      this.bridgeTimer = null;
    }
    const account = this.bridgeAccount;
    const wasActive = this.bridgeActive;
    this.bridgeActive = false;
    this.bridgeAccount = null;
    this.bridgeIdlePolls = 0;
    this.bridgeErrors = 0;
    this.bridgeLastError = '';
    this.bridgeLastLoggedSignature = '';
    this.bridgePollBusy = false;
    if (wasActive) this.log(`bridge session cleared stop=${sendStop}`);
    if (sendStop && wasActive && account) {
      void bridgeControl(account, 'stop').catch((e) => {
        console.warn('[voice-aloud] bridge stop failed:', e);
      });
    }
  }

  private async controlBridge(action: AndroidBridgeControlAction): Promise<void> {
    const account = this.bridgeAccount;
    if (!this.bridgeActive || !account) return;
    try {
      await bridgeControl(account, action);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn('[voice-aloud] bridge control failed:', e);
      this.log(`bridge control failed action=${action}: ${msg}`);
      if (this.bridgeActive) new Notice(t('account.bridge-unavailable'));
    }
  }

  /** 朗读桥 POST /play：把整篇句子交给原生前台服务，由它自己排队读系统 TTS。 */
  /** 把一份朗读任务交给朗读桥原生前台服务；失败时可选择回退到 WebView 引擎。 */
  private async startBridgePlayback(
    i: number,
    myGen: number,
    rate: number,
    voiceAccount: TtsAccountConfig,
    bridgeAuth: TtsAccountConfig,
    mode: 'system' | 'mimo',
    fallbackOnFailure: boolean,
  ): Promise<boolean> {
    try {
      const request: AndroidBridgePlayRequest = {
        mode,
        title: this.noteTitle || this.deps.getNoteTitle(),
        sentences: this.units.map((u) => u.text),
        start: i,
        rate,
        chapterSound: false,
      };
      if (mode === 'mimo') {
        request.mimo = {
          host: voiceAccount.baseUrl || 'api.xiaomimimo.com',
          key: voiceAccount.apiKey ?? '',
          model: voiceAccount.model || 'mimo-v2.5-tts',
          voice: voiceAccount.voice || 'mimo_default',
          style: voiceAccount.extra?.['style'] ?? '',
        };
      }
      this.log(
        `bridge play request mode=${mode} start=${i} total=${this.units.length} rate=${rate} bridge=${bridgeAuth.id} voiceAccount=${voiceAccount.id}${request.mimo ? ` mimoHost=${request.mimo.host} mimoModel=${request.mimo.model} mimoVoice=${request.mimo.voice} keyLen=${request.mimo.key.length}` : ''}`,
      );
      await bridgePlay(bridgeAuth, request);
      if (myGen !== this.gen) {
        void bridgeControl(bridgeAuth, 'stop').catch(() => {});
        return true;
      }
      this.bridgeActive = true;
      this.bridgeAccount = bridgeAuth;
      this.bridgeIdlePolls = 0;
      this.bridgeErrors = 0;
      this.bridgeLastError = '';
      this.bridgeLastLoggedSignature = '';
      this.bridgePollBusy = false;
      this.loadingFlag = false;
      this.emit();
      this.log(`bridge play started mode=${mode} account=${bridgeAuth.id}`);
      if (this.bridgeTimer !== null) window.clearInterval(this.bridgeTimer);
      this.bridgeTimer = window.setInterval(() => {
        void this.pollBridge(myGen);
      }, 500);
      return true;
    } catch (e) {
      if (myGen !== this.gen) return true;
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[voice-aloud] bridge play failed:', e);
      this.log(`bridge play failed mode=${mode}: ${msg}`);
      if (fallbackOnFailure) {
        void bridgeControl(bridgeAuth, 'stop').catch(() => {});
        this.log('bridge unavailable, falling back to WebView engine');
        return false;
      }
      new Notice(`${t('account.bridge-unavailable')}：${msg.slice(0, 140)}`);
      this.stop();
      return true;
    }
  }

  private applyBridgeState(state: AndroidBridgeState, myGen: number): void {
    if (myGen !== this.gen || !this.bridgeActive) return;
    this.bridgeErrors = 0;
    const signature = `${state.playing ? 1 : 0}/${state.paused ? 1 : 0}/${state.index}/${state.total}/${state.done ? 1 : 0}/${state.engine ?? ''}/${state.fallback ? 1 : 0}/${state.error ?? ''}`;
    if (signature !== this.bridgeLastLoggedSignature) {
      this.bridgeLastLoggedSignature = signature;
      this.log(
        `bridge state playing=${state.playing} paused=${state.paused} index=${state.index}/${state.total} done=${state.done} engine=${state.engine ?? ''} fallback=${state.fallback ? 1 : 0}${state.error ? ` error=${state.error}` : ''}`,
      );
    }
    if (state.error && state.error !== this.bridgeLastError) {
      this.bridgeLastError = state.error;
      new Notice(`${t('account.bridge-error')}：${state.error}`);
    } else if (!state.error) {
      this.bridgeLastError = '';
    }
    if (state.done) {
      this.finishBridgeFromNative(myGen);
      return;
    }
    if (!state.playing && !state.paused) {
      // /play 先返回、原生主线程随后才真正开始；连续两次空闲才认为外部停止了
      this.bridgeIdlePolls++;
      if (this.bridgeIdlePolls >= 2) this.finishBridgeFromNative(myGen);
      return;
    }
    this.bridgeIdlePolls = 0;
    let changed = false;
    if (state.paused !== this.pausedFlag) {
      this.pausedFlag = state.paused;
      changed = true;
    }
    if (
      Number.isInteger(state.index) &&
      state.index >= 0 &&
      state.index < this.units.length &&
      state.index !== this.curIdx
    ) {
      this.curIdx = state.index;
      this.fireCurrent(this.units[state.index] ?? null);
      changed = true;
    }
    if (changed) this.emit();
  }

  /** 原生端读完/外部停止后，只清理插件侧状态，不再发 /control。 */
  private finishBridgeFromNative(myGen: number): void {
    if (myGen !== this.gen || !this.bridgeActive) return;
    this.log('bridge finished on native side');
    this.clearBridgeSession(false);
    this.stopInternal(true);
  }

  private async pollBridge(myGen: number): Promise<void> {
    if (myGen !== this.gen || !this.bridgeActive || this.bridgePollBusy) return;
    const account = this.bridgeAccount;
    if (!account) return;
    this.bridgePollBusy = true;
    try {
      const state = await bridgeState(account);
      if (myGen !== this.gen || !this.bridgeActive) return;
      this.applyBridgeState(state, myGen);
    } catch (e) {
      if (myGen !== this.gen || !this.bridgeActive) return;
      this.bridgeErrors++;
      const msg = e instanceof Error ? e.message : String(e);
      console.warn('[voice-aloud] bridge poll failed:', e);
      this.log(`bridge poll failed count=${this.bridgeErrors}: ${msg}`);
      if (this.bridgeErrors >= 3) {
        this.clearBridgeTimer();
        new Notice(`${t('account.bridge-unavailable')}：${msg.slice(0, 140)}`);
        this.log('bridge poll failed 3 times; stopping session');
        this.clearBridgeSession(false);
        this.stopInternal(true);
      }
    } finally {
      this.bridgePollBusy = false;
    }
  }

  private clearBridgeTimer(): void {
    if (this.bridgeTimer !== null) {
      window.clearInterval(this.bridgeTimer);
      this.bridgeTimer = null;
    }
  }

  /** 回主页停止前，先向朗读桥取一次最新进度，避免息屏期间轮询落后。 */
  private async refreshBridgePosition(): Promise<void> {
    if (!this.bridgeActive || !this.bridgeAccount) return;
    const myGen = this.gen;
    try {
      const state = await bridgeState(this.bridgeAccount);
      if (myGen !== this.gen) return;
      this.applyBridgeState(state, myGen);
    } catch {
      /* 桥暂时不可达：沿用上次轮询的位置 */
    }
  }

  private async playIndex(i: number, myGen: number): Promise<void> {
    if (myGen !== this.gen) return;
    const u = this.units[i];
    if (!u) return;
    // 一旦真正开始播放，之前记住的「回主页暂停位置」就作废（后续按新位置记录）
    this.clearResumePoint();
    // 立即停掉上一段声音：点击换句时旧音频马上静音，不等新句合成完毕
    this.deps.getVoice().provider.cancelDirect?.();
    if (this.audio && !this.audio.paused) this.audio.pause();
    if (this.bridgeActive) this.clearBridgeSession(true);
    this.resetContinuous();
    this.curIdx = i;
    this.playingFlag = true;
    this.pausedFlag = false;
    this.loadingFlag = true;
    this.fireCurrent(u);
    this.emit();

    const { provider, account } = this.deps.getVoice();
    const rate = this.deps.getRate();
    this.log(
      `playIndex i=${i} provider=${provider.id} bridge=${provider.androidBridge ? 1 : 0} account=${account?.id ?? 'system'} total=${this.units.length} rate=${rate} mobile=${document.body.classList.contains('is-mobile') ? 1 : 0}`,
    );
    if (provider.androidBridge) {
      if (!account) {
        new Notice(t('account.bridge-unavailable'));
        this.stop();
        return;
      }
      void this.startBridgePlayback(i, myGen, rate, account, account, 'system', false);
      return;
    }
    // 安卓在线朗读：如果配置了朗读桥，交给原生前台服务合成/播放 MiMo MP3。
    // 这样锁屏后不依赖 WebView 的 JS/网络，也不会出现 MediaSource 缓冲耗尽。
    if (provider.id === 'mimo' && account && this.canUseBridgeCloud()) {
      const bridgeAccount = this.deps.getBridgeAccount?.() ?? null;
      if (bridgeAccount) {
        const handled = await this.startBridgePlayback(
          i,
          myGen,
          rate,
          account,
          bridgeAccount,
          'mimo',
          true,
        );
        if (myGen !== this.gen) return;
        if (handled) return;
      }
    }
    updateMediaState({
      playing: true,
      title: this.noteTitle || this.deps.getNoteTitle(),
      sentence: u.text,
    });

    if (provider.capabilities.direct) {
      this.loadingFlag = false;
      this.emit();
      const startedAt = Date.now();
      provider.speakDirect?.(
        u.text,
        { rate, language: account?.language ?? 'Chinese' },
        () => {
          // 墙钟近似时长，供 seekBack 跨句回溯
          this.durations.set(i, (Date.now() - startedAt) / 1000);
          if (myGen === this.gen && i < this.units.length - 1) void this.playIndex(i + 1, myGen);
          else this.stop();
        },
        (e) => {
          if (myGen !== this.gen) return;
          new Notice(`${t('player.speak-failed')}：${e}`);
          this.stop();
        },
      );
      return;
    }

    try {
      // 先申请当前句。尝试连续流（仅整篇预缓冲模式会真正进入）内部才会预取后续句；
      // 按需模式则在当前句开始播放之后，只预取后面的 4 句。

      if (await this.tryStartContinuous(i, myGen, rate)) {
        if (myGen !== this.gen) return;
        return;
      }
      const prepared = this.preparedUrls.get(i);
      const url = prepared ?? (await this.prefetchUrl(i));
      if (myGen !== this.gen) return;
      const audio = this.ensureAudio();
      audio.src = url;
      audio.playbackRate = rate;
      this.loadingFlag = false;
      this.emit();
      void audio.play().catch((e) => {
        console.warn('[voice-aloud] audio.play failed:', e);
        this.log(`audio.play failed (per-sentence) idx=${i}: ${String(e)}`);
        if (myGen === this.gen && document.visibilityState === 'visible') {
          new Notice(`${t('player.play-failed')}：${String(e).slice(0, 120)}`);
        }
      });
      updateMediaState({
        playing: true,
        title: this.noteTitle || this.deps.getNoteTitle(),
        sentence: u.text,
      });
      // 下一句若已在内存里，ended 回调会直接切过去；这里继续补满预取窗口
      this.prefetchAhead(i);
    } catch (e) {
      if (myGen !== this.gen) return;
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[voice-aloud] synthesize/play failed:', e);
      new Notice(`${t('player.tts-failed')}：${msg.slice(0, 160)}`);
      this.stop();
    }
  }
}
