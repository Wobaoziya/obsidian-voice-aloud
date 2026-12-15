import { MarkdownView, Notice, Plugin, TFile, TFolder, WorkspaceLeaf, debounce } from 'obsidian';
import { DEFAULT_SETTINGS, resolveActive, type VoiceAloudSettings } from './core/accounts';
import {
  NoteHighlighter,
  effectiveText,
  neighborTexts,
  registerAnnotationPostProcessor,
  wrapAllReadingViews,
} from './core/annotation';
import { IndexedDbAudioStorage } from './core/cache/indexeddb';
import { PointReadMode } from './core/point-read';
import { PregenQueue, type QueuePersistData } from './core/pregen-queue';
import { Player, type ResumePoint } from './core/player';
import { getProvider } from './core/providers/registry';
import { bridgeDebugLog } from './core/providers/android-tts';
import {
  AZURE_VOICE_CATALOG_FILE,
  displayLabel,
  parseVoiceCatalog,
  type VoiceOption,
} from './core/voice-catalog';
import { SynthService } from './core/synth-service';
import { buildUnits, locateUnit, neighborUnitTexts, UnitIndex } from './core/sentences';
import { randomId } from './util/hash';
import { t } from './i18n';
import { PlayerPanelView, VIEW_TYPE_VOICE_ALOUD, type PlayerPanelHost } from './ui/player-view';
import { PregenQueueView, VIEW_TYPE_VOICE_ALOUD_QUEUE } from './ui/queue-view';
import { QuickButtons } from './ui/quick-buttons';
import { VoiceAloudSettingTab } from './ui/settings-tab';

/** data.json 顶层形态：设置字段 + 队列持久化（pregenQueue）+ 播放进度（resumePoints）。 */
type PersistedData = VoiceAloudSettings & {
  pregenQueue?: QueuePersistData;
  resumePoints?: Record<string, ResumePoint>;
};

export default class VoiceAloudPlugin extends Plugin {
  override settings: VoiceAloudSettings = DEFAULT_SETTINGS;
  storage = new IndexedDbAudioStorage();
  synth = new SynthService(this.storage);
  player!: Player;
  queue!: PregenQueue;
  pointRead!: PointReadMode;
  highlighter = new NoteHighlighter();
  private unitIndex: UnitIndex | null = null;
  /** 用户编辑的音色清单（插件目录 azure-voices.json）；null = 没配置，回退内置逻辑。 */
  private voiceCatalog: VoiceOption[] | null = null;
  /** 用户点击朗读的那一处 span（单元匹配时直接用它做高亮，避免上下文反推失准） */
  private clickedHighlight: { unitIndex: number; el: HTMLElement } | null = null;
  private activeFile: TFile | null = null;
  /** 播放器当前句子集对应的笔记：activeFile 先变、句子集后到，两者要分开记。 */
  private unitsFile: TFile | null = null;
  /** reloadActive 序号：快速切笔记时丢弃过期的异步结果，避免旧句子集覆盖新笔记。 */
  private reloadSeq = 0;
  private panelHost!: PlayerPanelHost;
  private statusButtons!: QuickButtons;
  /** 移动端没有状态栏：同一组按钮另放一份到右下角悬浮条（桌面端由 CSS 隐藏）。 */
  private mobileBarEl: HTMLElement | null = null;
  private mobileButtons!: QuickButtons;
  private queueWasRunning = false;
  private wasPlaybackActive = false;
  /** 移动端文件抽屉状态：只在「关闭 → 打开」时触发停止。 */
  private mobileHomeOpen = false;
  private persistQueueDebounced = debounce(
    () => void this.saveData(this.buildPersistedData()),
    800,
    true,
  );
  private persistResumeDebounced = debounce(
    () => void this.saveData(this.buildPersistedData()),
    400,
    true,
  );
  private readonly diagnosticPath = 'VoiceAloud-diagnostics.md';
  private diagnosticLines: string[] = [];
  private bridgeDiagnosticsSeen = new Set<number>();
  private diagnosticFlushTimer: number | null = null;
  private diagnosticWriting = false;
  private diagnosticPending = false;

  override async onload(): Promise<void> {
    const raw = (await this.loadData()) as PersistedData | null;
    const { pregenQueue: queueData, resumePoints, ...settingsRaw } = raw ?? {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, settingsRaw);
    await this.loadPreviousDiagnostics();
    this.logDiagnostic(
      'plugin',
      `onload version=${this.manifest.version} mobile=${document.body.classList.contains('is-mobile')}`,
    );
    await this.loadVoiceCatalog();

    this.player = new Player({
      synth: this.synth,
      getVoice: () => resolveActive(this.settings),
      getRate: () => this.settings.rate,
      getSkipBackSeconds: () => this.settings.skipBackSeconds,
      getNotePath: () => this.activeFile?.path ?? null,
      getNoteTitle: () => this.activeFile?.basename ?? '',
      onResumePointsChange: () => this.persistResumeDebounced(),
      getBridgeAccount: () =>
        this.settings.accounts.find((a) => getProvider(a.providerId)?.androidBridge) ?? null,
      getCloudPreload: () => this.settings.preloadCloudOnMobile === true,
      logDiagnostic: (message) => this.logDiagnostic('player', message),
    });
    this.player.setResumePoints(resumePoints);

    this.queue = new PregenQueue({
      storage: this.storage,
      synth: this.synth,
      getAccount: (id) => this.settings.accounts.find((a) => a.id === id),
      canPregenerate: (account) =>
        getProvider(account.providerId)?.capabilities.pregeneratable === true,
      readNote: async (path) => {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (!(f instanceof TFile)) return null;
        try {
          return await this.app.vault.cachedRead(f);
        } catch {
          return null;
        }
      },
      isReadCodeActive: () => this.settings.readCodeBlocks,
      isReadTablesActive: () => this.settings.readTables,
      getConcurrencySettings: () => ({
        localTtsTotal: this.settings.localTtsTotalConcurrency,
        playbackBehavior: this.settings.playbackQueueBehavior,
      }),
      isPlaybackActive: () => this.player.isPlaying(),
      notify: (message) => {
        if (this.settings.queueNotify) new Notice(message);
      },
      persist: () => this.persistQueueDebounced(),
      newId: () => randomId('task'),
    });
    this.queueWasRunning = this.queue.restore(queueData);

    this.panelHost = {
      settings: this.settings,
      isPointReadActive: () => this.pointRead.active,
      togglePointRead: () => this.togglePointRead(),
      isFollowReadActive: () => this.settings.followRead,
      toggleFollowRead: async () => {
        this.settings.followRead = !this.settings.followRead;
        await this.saveSettings();
        new Notice(
          this.settings.followRead ? t('player.follow-read-on') : t('player.follow-read-off'),
        );
        // 命令路径也刷新面板按钮状态
        this.player.notifyExternal();
      },
      isReadCodeActive: () => this.settings.readCodeBlocks,
      toggleReadCode: async () => {
        this.settings.readCodeBlocks = !this.settings.readCodeBlocks;
        await this.saveSettings();
        new Notice(
          this.settings.readCodeBlocks ? t('player.read-code-on') : t('player.read-code-off'),
        );
        this.player.notifyExternal();
        // 句子集随开关变化：重新解析 + 重渲染标注（播放中按当前句续播）
        await this.reloadActive(this.activeFile);
      },
      isReadTablesActive: () => this.settings.readTables,
      toggleReadTables: async () => {
        this.settings.readTables = !this.settings.readTables;
        await this.saveSettings();
        new Notice(
          this.settings.readTables ? t('player.read-tables-on') : t('player.read-tables-off'),
        );
        this.player.notifyExternal();
        await this.reloadActive(this.activeFile);
      },
      accountOptions: () => [
        { id: '', label: t('player.system-voice') },
        ...this.settings.accounts.map((a) => ({
          id: a.id,
          label: a.name || a.id,
        })),
      ],
      currentAccountId: () => this.settings.activeAccountId,
      setCurrentAccount: async (id) => {
        this.settings.activeAccountId = id;
        await this.saveSettings();
        this.player.notifyExternal();
      },
      currentVoice: () => resolveActive(this.settings).account?.voice ?? '',
      setCurrentVoice: async (voice) => {
        const id = this.settings.activeAccountId;
        if (id && voice) {
          this.settings.voiceByAccount[id] = voice;
          await this.saveSettings();
          this.player.notifyExternal();
        }
      },
      voicesForCurrentAccount: async () => {
        const { provider, account } = resolveActive(this.settings);
        if (!account) return [];
        // Azure：音色只从 azure-voices.json 读取（用户自己挑、自己命名）
        if (account.providerId === 'azure-tts' && this.voiceCatalog) {
          return this.voiceCatalog.map((v): VoiceOption => ({ id: v.id, label: v.label }));
        }
        try {
          // 其他供应商（或清单文件缺失）：供应商自带显示名优先，否则按 ID 格式化（带 `语言~` 前缀）
          const ids = await provider.listVoices(account);
          return ids.map((id): VoiceOption => ({
            id,
            label: provider.voiceLabels?.[id] ?? displayLabel(id),
          }));
        } catch {
          return [];
        }
      },
      noteCacheInfo: async () => {
        const path = this.activeFile?.path;
        if (!path) return [];
        return this.storage.listByNotePath(path);
      },
      clearNoteCache: async (owner) => {
        const path = this.activeFile?.path;
        if (!path) return 0;
        // 传 owner = 只清该账号·音色的缓存；不传 = 清该笔记全部
        return this.storage.removeNote(path, owner);
      },
      saveSettings: () => this.saveSettings(),
      enqueueCurrentNote: () => this.enqueueActiveNote(),
      openQueueView: () => void this.activateQueueView(),
      notePregenProgress: () => {
        const file = this.activeFile;
        const { account } = resolveActive(this.settings);
        if (!file || !account) return null;
        // 与 enqueue 的任务身份对齐：笔记 + 账号 + 当前面板音色
        const task = this.queue
          .snapshot()
          .tasks.find(
            (task) =>
              task.notePath === file.path &&
              task.accountId === account.id &&
              task.voice === account.voice,
          );
        if (!task || (task.status !== 'waiting' && task.status !== 'running')) return null;
        return { status: task.status, done: task.done, total: task.total };
      },
    };

    // 播放/暂停 + 点读模式：桌面端放状态栏；移动端状态栏是隐藏的，另放一份到右下角悬浮条
    const quickHost = {
      isPointReadActive: () => this.pointRead?.active ?? false,
      togglePlay: () => void this.togglePlayFromStatusBar(),
      togglePointRead: () => void this.togglePointRead(),
    };
    this.statusButtons = new QuickButtons(this.addStatusBarItem(), this.player, quickHost);
    this.mobileBarEl = document.body.createDiv('va-mobile-bar');
    this.mobileButtons = new QuickButtons(this.mobileBarEl, this.player, quickHost);
    this.setQuickButtonsVisible(this.settings.quickActions);
    this.watchMobileChrome();
    this.registerDomEvent(document, 'visibilitychange', () => {
      this.logDiagnostic('lifecycle', `visibility=${document.visibilityState}`);
    });
    this.registerDomEvent(window, 'pagehide', () => {
      this.logDiagnostic('lifecycle', 'pagehide');
    });

    this.pointRead = new PointReadMode(this, {
      onChange: (active) => {
        new Notice(active ? t('player.point-read-on') : t('player.point-read-off'));
        this.refreshPlayerViews();
        // 状态栏/悬浮条的点读按钮要同步高亮与文案（自动退出时也走这里）
        this.syncQuickButtons();
      },
    });

    this.registerView(
      VIEW_TYPE_VOICE_ALOUD,
      (leaf: WorkspaceLeaf) => new PlayerPanelView(leaf, this.player, this.panelHost),
    );
    this.registerView(VIEW_TYPE_VOICE_ALOUD_QUEUE, (leaf: WorkspaceLeaf) => {
      return new PregenQueueView(leaf, this.queue, {
        openNote: (path) => {
          const f = this.app.vault.getAbstractFileByPath(path);
          if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
        },
        confirm: (message) => window.confirm(message),
      });
    });

    this.addRibbonIcon('headphones', 'Voice Aloud', () => void this.activateView());

    this.addCommand({
      id: 'open-panel',
      name: t('command.open-panel'),
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: 'open-queue',
      name: t('command.open-queue'),
      callback: () => void this.activateQueueView(),
    });
    this.addCommand({
      id: 'enqueue-current',
      name: t('command.enqueue-current'),
      callback: () => void this.enqueueActiveNote(),
    });
    this.addCommand({
      id: 'toggle-play',
      name: t('command.toggle-play'),
      callback: () => {
        if (this.player.isPlaying()) this.player.pause();
        else {
          void this.activateView();
          this.player.play();
        }
      },
    });
    this.addCommand({ id: 'stop', name: t('command.stop'), callback: () => this.player.stop() });
    this.addCommand({ id: 'next', name: t('command.next'), callback: () => this.player.next() });
    this.addCommand({ id: 'prev', name: t('command.prev'), callback: () => this.player.prev() });
    this.addCommand({
      id: 'reload-voice-catalog',
      name: t('command.reload-voice-catalog'),
      callback: async () => {
        await this.loadVoiceCatalog();
        // 清单变化只影响下拉选项与显示名：必须走 refreshPlayerViews（内部 view.refresh() →
        // renderOptions()）。notifyExternal 只重绘播放状态，已打开面板会继续显示旧选项。
        this.refreshPlayerViews();
        new Notice(t('catalog.reloaded', { n: this.voiceCatalog?.length ?? 0 }));
      },
    });
    this.addCommand({
      id: 'seek-back',
      name: t('command.seek-back', { n: this.settings.skipBackSeconds }),
      callback: () => this.player.seekBack(),
    });
    this.addCommand({
      id: 'seek-forward',
      name: t('command.seek-forward', { n: this.settings.skipBackSeconds }),
      callback: () => this.player.seekForward(),
    });
    this.addCommand({
      id: 'point-read',
      name: t('command.point-read'),
      callback: () => void this.togglePointRead(),
    });
    this.addCommand({
      id: 'export-diagnostics',
      name: t('command.export-diagnostics'),
      callback: () => void this.exportDiagnostics(),
    });
    this.addCommand({
      id: 'follow-read',
      name: t('command.follow-read'),
      callback: () => void this.panelHost.toggleFollowRead(),
    });
    this.addCommand({
      id: 'read-code',
      name: t('command.read-code'),
      callback: () => void this.panelHost.toggleReadCode(),
    });
    this.addCommand({
      id: 'read-tables',
      name: t('command.read-tables'),
      callback: () => void this.panelHost.toggleReadTables(),
    });

    this.addSettingTab(new VoiceAloudSettingTab(this.app, this));

    // 正文（阅读视图）句子标注 + 播放高亮（跟读模式开启时随读滚动）
    registerAnnotationPostProcessor(
      this,
      () => this.unitIndex,
      () => this.settings.readCodeBlocks,
      () => this.settings.readTables,
    );
    this.player.onCurrent(() => this.highlightCurrent());
    // 播放启停 → 通知队列（'pause' 行为下恢复派发；'yield' 下无影响）
    this.player.onState(() => {
      const active = this.player.isPlaying();
      if (active !== this.wasPlaybackActive) {
        this.wasPlaybackActive = active;
        this.queue.notifyPlaybackChanged();
      }
    });

    // 文件/文件夹右键 → 加入预生成队列
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFile && file.extension === 'md') {
          menu.addItem((item) =>
            item
              .setTitle(t('queue.file-menu'))
              .setIcon('audio-waveform')
              .onClick(() => void this.enqueueFiles([file])),
          );
        } else if (file instanceof TFolder) {
          menu.addItem((item) =>
            item
              .setTitle(t('queue.folder-menu'))
              .setIcon('audio-waveform')
              .onClick(() => {
                const prefix = file.path === '/' ? '' : `${file.path}/`;
                void this.enqueueFiles(
                  this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(prefix)),
                );
              }),
          );
        }
      }),
    );

    // 点读模式下的点击朗读（事件委托；样式由 body.va-point-read 控制）
    // 重复文本按「上下文 + 文档序」定位：用前后内容块文本在单元序列中匹配，
    // 点第 10 行的「朗读」就朗读第 10 行那句（不依赖所有 span 都在 DOM 里）
    this.registerDomEvent(document, 'click', (ev: MouseEvent) => {
      if (!this.pointRead.active) return;
      const target = ev.target as HTMLElement | null;
      const span = target?.closest?.('.va-sent') as HTMLElement | null;
      if (span && span.dataset.va) {
        const units = this.player.getUnits();
        const scope = span.closest('.markdown-preview-view') ?? document;
        const same = Array.from(scope.querySelectorAll(`.va-sent[data-va="${span.dataset.va}"]`));
        const occ = same.indexOf(span);
        // hint：occurrence 在同 id 单元中推出的下标（供平局时就近取舍）
        let hint = -1;
        let seen = -1;
        for (let k = 0; k < units.length; k++) {
          if (units[k].id === span.dataset.va) {
            seen++;
            if (seen === occ) {
              hint = k;
              break;
            }
          }
        }
        const nt = neighborTexts(span);
        // 阅读代码关闭时行内代码（注音）不朗读，需从 span 文本里剔除后再做上下文匹配；
        // 开启时注音属于朗读内容，必须保留——否则会匹配到同名但无注音的其它单元（如详细释义）。
        // 用 effectiveText 递归剔除：注音常嵌在 strong/em 里，只过滤直接子节点会多出文本。
        const spanText = effectiveText(span, !this.settings.readCodeBlocks);
        const idx = locateUnit(
          units,
          {
            text: spanText,
            prevBlocks: nt.prevBlocks,
            nextBlocks: nt.nextBlocks,
          },
          hint,
        );
        if (idx >= 0) {
          // 记住被点击的 span：首次高亮直接用它（嵌套列表等结构里上下文反推可能失准）
          this.clickedHighlight = { unitIndex: idx, el: span };
          this.player.playFromIndex(idx);
        } else {
          this.clickedHighlight = null;
          this.player.playFromId(span.dataset.va, occ >= 0 ? occ : 0);
        }
      }
    });

    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        void this.reloadActive(file);
        this.refreshMobileBarVisibility();
      }),
    );
    // 布局变化（切视图/切阅读模式/开新窗格）后补包装 + 点读模式退出检测
    const wrapDebounced = debounce(() => this.wrapPreviewSentences(), 600, true);
    this.registerEvent(
      this.app.workspace.on('layout-change', () => {
        this.pointRead.handleContextChange();
        wrapDebounced();
      }),
    );
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        this.pointRead.handleContextChange();
        wrapDebounced();
        this.refreshMobileBarVisibility();
      }),
    );
    const reloadChanged = debounce(
      (file: TFile) => {
        if (file === this.activeFile) void this.reloadActive(file);
      },
      800,
      true,
    );
    this.registerEvent(this.app.metadataCache.on('changed', reloadChanged));

    // 笔记改名/删除 → 维护音频缓存与队列任务的归属
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile && file.extension === 'md') {
          void this.storage.renameNote(oldPath, file.path);
          this.queue.renameNote(oldPath, file.path, file.basename);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          void this.storage.removeNote(file.path);
          this.queue.removeNote(file.path);
        }
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      void this.reloadActive(this.app.workspace.getActiveFile());
      this.syncQuickButtons();
      this.refreshMobileBarVisibility();
      this.watchMobileHome();
      if (this.queueWasRunning && this.settings.autoResumeQueue) this.queue.start();
    });
  }

  async togglePointRead(): Promise<void> {
    await this.pointRead.toggle();
  }

  /** 设置里的状态栏开关：显示/隐藏播放与点读快捷按钮（状态栏与移动端悬浮条一起管）。 */
  refreshStatusActions(): void {
    this.setQuickButtonsVisible(this.settings.quickActions);
  }

  private setQuickButtonsVisible(visible: boolean): void {
    this.statusButtons?.setVisible(visible);
    this.refreshMobileBarVisibility();
  }

  /** 移动端悬浮条只停在笔记页：空标签页、设置/面板等视图上不悬浮。 */
  private refreshMobileBarVisibility(): void {
    if (!this.mobileButtons) return;
    const onNote = !!this.app.workspace.getActiveViewOfType(MarkdownView);
    this.mobileButtons.setVisible(this.settings.quickActions && onNote);
    this.updateMobileBarOffset();
  }

  /**
   * 移动端底部导航栏会随滚动弹出，编辑时还有底部工具栏：它们出现时把悬浮条整体抬高到上方，
   * 而不是隐藏（导航栏常显时也能继续用）。
   */
  private updateMobileBarOffset(): void {
    if (!this.mobileBarEl) return;
    let lift = 0;
    if (document.body.classList.contains('is-mobile')) {
      const nav = document.querySelector<HTMLElement>('.mobile-navbar');
      if (nav && !document.body.classList.contains('is-hidden-nav')) {
        const style = getComputedStyle(nav);
        if (style.display !== 'none') {
          const margin = parseFloat(style.marginBottom) || 0;
          lift = Math.max(lift, nav.offsetHeight + margin + 10);
        }
      }
      const toolbar = document.querySelector<HTMLElement>('.mobile-toolbar');
      if (toolbar) {
        const style = getComputedStyle(toolbar);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          lift = Math.max(lift, toolbar.offsetHeight + 10);
        }
      }
    }
    this.mobileBarEl.style.setProperty('--va-mobile-lift', `${Math.max(0, Math.round(lift))}px`);
  }

  /** 盯住移动端底部栏的显隐：body 类变化立即响应，滚动手势兜底，低频轮询防止动画结束后不恢复。 */
  private watchMobileChrome(): void {
    if (!document.body.classList.contains('is-mobile')) return;
    const update = (): void => this.refreshMobileBarVisibility();
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    this.register(() => observer.disconnect());
    this.registerDomEvent(document, 'scroll', update, { capture: true, passive: true });
    this.registerDomEvent(window, 'resize', update);
    this.registerInterval(window.setInterval(update, 600));
  }

  /** 移动端手机：左侧文件抽屉打开即「回到主页」。 */
  private isMobileHomeOpen(): boolean {
    if (!document.body.classList.contains('is-phone')) return false;
    return this.app.workspace.containerEl?.hasClass('is-left-sidedock-open') ?? false;
  }

  /** 监听文件抽屉开合：打开时停止播放并记住当前句（不监听 visibility，熄屏要继续播）。 */
  private watchMobileHome(): void {
    this.mobileHomeOpen = this.isMobileHomeOpen();
    const sync = (): void => {
      const open = this.isMobileHomeOpen();
      if (open === this.mobileHomeOpen) return;
      this.mobileHomeOpen = open;
      if (open && this.player.getState().currentIdx >= 0) {
        void this.player.suspend();
      }
      this.logDiagnostic('lifecycle', open ? 'mobile home opened' : 'mobile home closed');
    };
    const observer = new MutationObserver(sync);
    const container = this.app.workspace.containerEl;
    if (container) {
      observer.observe(container, { attributes: true, attributeFilter: ['class'] });
    }
    const bodyObserver = new MutationObserver(sync);
    bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    this.register(() => observer.disconnect());
    this.register(() => bodyObserver.disconnect());
    this.registerEvent(this.app.workspace.on('active-leaf-change', sync));
  }

  /** 状态栏与移动端悬浮条共用一份状态，任何一处变化都要一起刷新。 */
  private syncQuickButtons(): void {
    this.statusButtons?.sync();
    this.mobileButtons?.sync();
  }

  /** 状态栏「播放/暂停」：作用于当前活动笔记，必要时先加载它的句子集。 */
  private async togglePlayFromStatusBar(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      new Notice(t('player.no-content'));
      return;
    }
    if (this.unitsFile !== file) await this.reloadActive(file);
    if (this.player.isPlaying()) this.player.pause();
    else this.player.play();
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_VOICE_ALOUD)[0] || null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (leaf) await leaf.setViewState({ type: VIEW_TYPE_VOICE_ALOUD, active: true });
    }
    if (leaf) await workspace.revealLeaf(leaf);
  }

  async activateQueueView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null =
      workspace.getLeavesOfType(VIEW_TYPE_VOICE_ALOUD_QUEUE)[0] || null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (leaf) await leaf.setViewState({ type: VIEW_TYPE_VOICE_ALOUD_QUEUE, active: true });
    }
    if (leaf) await workspace.revealLeaf(leaf);
  }

  /** 把当前笔记加入预生成队列（面板按钮 / 命令）。 */
  async enqueueActiveNote(): Promise<void> {
    const file = this.activeFile;
    if (!file || file.extension !== 'md') {
      new Notice(t('queue.no-note'));
      return;
    }
    await this.enqueueFiles([file]);
  }

  /** 批量入队：身份 = 笔记 + 当前账号 + 当前面板音色（入队时快照）。 */
  async enqueueFiles(files: TFile[]): Promise<void> {
    const { provider, account } = resolveActive(this.settings);
    if (!account) {
      new Notice(t('queue.no-account'));
      return;
    }
    if (!provider.capabilities.pregeneratable) {
      new Notice(t('queue.not-pregeneratable'));
      return;
    }
    if (!files.length) {
      new Notice(t('queue.no-note'));
      return;
    }
    let added = 0;
    let dup = 0;
    for (const f of files) {
      const r = this.queue.enqueue(
        { path: f.path, title: f.basename },
        account.id,
        account.voice,
        account.name || account.id,
      );
      if (r === 'added') added++;
      else dup++;
    }
    if (added === 1 && dup === 0) {
      new Notice(t('queue.enqueued', { note: files[0].basename }));
    } else if (added === 0) {
      new Notice(t('queue.enqueue-duplicate', { note: files[0].basename }));
    } else {
      new Notice(t('queue.enqueue-batch', { n: added, skipped: dup }));
    }
  }

  onAccountsChanged(): void {
    this.queue.onAccountsChanged();
  }

  refreshPlayerViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_VOICE_ALOUD)) {
      const v = leaf.view;
      if (v instanceof PlayerPanelView) {
        v.setNoteTitle(this.activeFile?.basename ?? t('player.display-name'));
        v.refresh();
      }
    }
  }

  private async reloadActive(file: TFile | null): Promise<void> {
    // 切笔记时事件与「悬浮按钮点击」可能各触发一次 reload：序号大的胜出，
    // 过期的异步结果直接丢弃（否则旧笔记的句子集会覆盖新笔记，甚至打断刚开始的播放）
    const seq = ++this.reloadSeq;
    this.activeFile = file;
    let md: string | null = null;
    if (file && file.extension === 'md') {
      try {
        md = await this.app.vault.cachedRead(file);
      } catch {
        md = null;
      }
    }
    // 播放中刷新：按当前句 (id, occurrence) 在新句子集中续播（句子未变则无缝继续）
    const cur = this.player.getState().playing ? this.player.currentUnit() : null;
    const resumeId = cur?.id ?? null;
    const resumeOcc = cur?.occurrence ?? 0;
    const units =
      md !== null
        ? await buildUnits(md, {
            code: this.settings.readCodeBlocks,
            tables: this.settings.readTables,
          })
        : [];
    if (seq !== this.reloadSeq) return; // 更新的 reload 已接管
    this.unitIndex = new UnitIndex(units);
    this.unitsFile = file;
    // 句子集换了（换笔记 / 开关代码或表格）：点击处记录的单元下标已失效，清掉
    this.clickedHighlight = null;
    this.player.setNote(units, { title: file?.basename ?? '', path: file?.path ?? null });
    if (resumeId) {
      const idx = units.findIndex((u) => u.id === resumeId && u.occurrence === resumeOcc);
      if (idx >= 0) this.player.playFromIndex(idx);
    }
    this.refreshPlayerViews();
    // 句子索引就绪后重渲染阅读视图：否则首次渲染发生在索引加载前，正文不会被标注
    this.rerenderPreviews();
    // 渲染完成后主动包装句子（不依赖后处理器语义，结果可验证）
    window.setTimeout(() => this.wrapPreviewSentences(), 300);
  }

  wrapPreviewSentences(): void {
    const n = wrapAllReadingViews(
      () => this.unitIndex,
      () => this.settings.readCodeBlocks,
      () => this.settings.readTables,
    );
    if (n > 0) console.log(`[voice-aloud] 已包装 ${n} 个段落`);
    // 若当前正在播放，补一次当前句高亮（必须走统一入口，带上上下文与点击处，
    // 否则这里会按 occurrence 兜底、把高亮打到靠前的那一处）
    if (this.player.currentUnit()) this.highlightCurrent();
  }

  /** 高亮当前播放句的统一入口：上下文 + 点击处。 */
  private highlightCurrent(): void {
    const unit = this.player.currentUnit();
    if (!unit) {
      this.highlighter.setActive(null);
      return;
    }
    const units = this.player.getUnits();
    const i = units.indexOf(unit);
    const ctx = i >= 0 ? neighborUnitTexts(units, i) : undefined;
    const clicked = this.clickedHighlight;
    const explicit = clicked && clicked.unitIndex === i ? clicked.el : null;
    if (clicked && clicked.unitIndex !== i) this.clickedHighlight = null;
    this.highlighter.setActive(unit.id, this.settings.followRead, unit.occurrence, ctx, explicit);
  }

  /** 实机诊断：用当前账号合成一句，返回完整错误信息（含堆栈）。 */
  async debugSynthesize(text: string): Promise<unknown> {
    const { provider, account } = resolveActive(this.settings);
    if (!account) return { ok: false, message: '当前为系统语音（无账号）' };
    const startedAt = Date.now();
    try {
      const r = await provider.synthesize(account, {
        text,
        voice: account.voice,
        language: account.language,
      });
      return { ok: true, bytes: r.data.byteLength, mime: r.mime, ms: Date.now() - startedAt };
    } catch (e) {
      return {
        ok: false,
        name: e instanceof Error ? e.name : typeof e,
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack?.slice(0, 800) : undefined,
        ms: Date.now() - startedAt,
      };
    }
  }

  rerenderPreviews(): void {
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const v = leaf.view as { previewMode?: { rerender?: (b: boolean) => void } };
        if (v && v.previewMode && typeof v.previewMode.rerender === 'function') {
          v.previewMode.rerender(true);
        }
      });
    } catch (e) {
      console.warn('[voice-aloud] rerender previews failed', e);
    }
  }

  /** 读取上次的诊断日志（保留最近若干行），方便重现后导出。 */
  private async loadPreviousDiagnostics(): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(this.diagnosticPath))) return;
      const text = await adapter.read(this.diagnosticPath);
      const m = text.match(/```text\r?\n([\s\S]*?)\r?\n```/);
      if (!m) return;
      this.diagnosticLines = m[1].split(/\r?\n/).filter(Boolean).slice(-1500);
    } catch (e) {
      console.warn('[voice-aloud] load diagnostics failed:', e);
    }
  }

  /** 写一行诊断日志（异步落盘，带数量上限；不记录 API Key/正文）。 */
  private logDiagnostic(scope: string, message: string): void {
    const line = `${new Date().toISOString()} [${scope}] ${message}`;
    this.diagnosticLines.push(line);
    if (this.diagnosticLines.length > 1500) {
      this.diagnosticLines.splice(0, this.diagnosticLines.length - 1500);
    }
    console.log('[voice-aloud]', line);
    this.scheduleDiagnosticFlush();
  }

  private scheduleDiagnosticFlush(): void {
    if (this.diagnosticFlushTimer !== null) return;
    this.diagnosticFlushTimer = window.setTimeout(() => {
      this.diagnosticFlushTimer = null;
      void this.flushDiagnosticLog();
    }, 1200);
  }

  private buildDiagnosticText(): string {
    return [
      '# Voice Aloud 诊断日志',
      '',
      `- 版本: ${this.manifest.version}`,
      `- 生成时间: ${new Date().toISOString()}`,
      `- 平台: ${document.body.classList.contains('is-mobile') ? 'mobile' : 'desktop'}`,
      '',
      '```text',
      this.diagnosticLines.join('\n'),
      '```',
      '',
    ].join('\n');
  }

  private async flushDiagnosticLog(): Promise<void> {
    if (this.diagnosticWriting) {
      this.diagnosticPending = true;
      return;
    }
    this.diagnosticWriting = true;
    try {
      await this.app.vault.adapter.write(this.diagnosticPath, this.buildDiagnosticText());
    } catch (e) {
      console.error('[voice-aloud] write diagnostics failed:', e);
    } finally {
      this.diagnosticWriting = false;
      if (this.diagnosticPending) {
        this.diagnosticPending = false;
        this.scheduleDiagnosticFlush();
      }
    }
  }

  /** 读取朗读桥最近的原生日志并合并到诊断日志。 */
  private async collectBridgeDiagnostics(): Promise<void> {
    const account = this.settings.accounts.find(
      (a) => getProvider(a.providerId)?.androidBridge === true,
    );
    if (!account) {
      this.logDiagnostic('bridge-log', 'no bridge account configured');
      return;
    }
    try {
      const lines = await bridgeDebugLog(account);
      let added = 0;
      for (const line of lines) {
        if (this.bridgeDiagnosticsSeen.has(line.seq)) continue;
        this.bridgeDiagnosticsSeen.add(line.seq);
        this.logDiagnostic('bridge', `${new Date(line.t).toISOString()} ${line.msg}`);
        added++;
      }
      this.logDiagnostic('bridge-log', `collected ${added}/${lines.length} native lines`);
    } catch (e) {
      this.logDiagnostic(
        'bridge-log',
        `fetch failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private async exportDiagnostics(): Promise<void> {
    this.logDiagnostic('plugin', 'export diagnostics requested');
    await this.collectBridgeDiagnostics();
    if (this.diagnosticFlushTimer !== null) {
      window.clearTimeout(this.diagnosticFlushTimer);
      this.diagnosticFlushTimer = null;
    }
    await this.flushDiagnosticLog();
    const text = this.buildDiagnosticText();
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    new Notice(
      copied
        ? t('diagnostics.exported-copied', { path: this.diagnosticPath })
        : t('diagnostics.exported', { path: this.diagnosticPath }),
    );
  }

  private buildPersistedData(): PersistedData {
    return {
      ...this.settings,
      pregenQueue: this.queue.persistData(),
      resumePoints: this.player.getResumePoints(),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.buildPersistedData());
  }

  /**
   * 读取插件目录下的 azure-voices.json（用户可编辑的音色清单）。
   * 文件不存在或格式无法识别 → 置空，播放面板回退到「按语言组过滤全部音色」。
   */
  private async loadVoiceCatalog(): Promise<void> {
    this.voiceCatalog = null;
    const dir = this.manifest.dir;
    if (!dir) return;
    const path = `${dir}/${AZURE_VOICE_CATALOG_FILE}`;
    const adapter = this.app.vault.adapter;
    try {
      if (!(await adapter.exists(path))) return;
      this.voiceCatalog = parseVoiceCatalog(JSON.parse(await adapter.read(path)));
    } catch (e) {
      console.warn('[voice-aloud] 音色清单读取失败：', e);
      new Notice(t('catalog.load-failed'));
    }
  }

  override onunload(): void {
    this.logDiagnostic('plugin', 'onunload');
    if (this.diagnosticFlushTimer !== null) {
      window.clearTimeout(this.diagnosticFlushTimer);
      this.diagnosticFlushTimer = null;
    }
    void this.flushDiagnosticLog();
    this.statusButtons?.dispose();
    this.mobileButtons?.dispose();
    this.mobileBarEl?.remove();
    this.queue.dispose();
    this.persistQueueDebounced.cancel();
    this.persistResumeDebounced.cancel();
    void this.saveData(this.buildPersistedData());
    this.player.dispose();
    this.pointRead.exit();
    this.storage.close();
    // 卸载时移除面板叶子：否则插件重载后残留旧视图实例（闭包指向旧 settings），
    // 面板上的账号/音色切换会写进旧对象、播放器读不到
    this.app.workspace.getLeavesOfType(VIEW_TYPE_VOICE_ALOUD).forEach((l) => l.detach());
    this.app.workspace.getLeavesOfType(VIEW_TYPE_VOICE_ALOUD_QUEUE).forEach((l) => l.detach());
  }
}
