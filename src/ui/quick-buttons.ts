import { setIcon } from 'obsidian';
import type { Player, PlayerState } from '../core/player';
import { t } from '../i18n';

/** 快捷按钮只负责点击转发与状态展示，播放/点读逻辑留在 main.ts。 */
export interface QuickButtonHost {
  isPointReadActive(): boolean;
  togglePlay(): void;
  togglePointRead(): void;
}

interface IconButton {
  btn: HTMLButtonElement;
  icon: HTMLElement;
}

/**
 * 「播放/暂停」与「点读模式」两个图标按钮。
 * 容器由调用方决定：桌面端放进状态栏（status-bar-item），移动端放进右下角悬浮条
 * （移动端没有状态栏，`.is-mobile .status-bar` 是隐藏的）。
 */
export class QuickButtons {
  private playBtn: HTMLButtonElement;
  private playIcon: HTMLElement;
  private pointBtn: HTMLButtonElement;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private el: HTMLElement,
    private player: Player,
    private host: QuickButtonHost,
  ) {
    this.el.addClass('va-quick-bar');
    const play = this.iconButton('play', t('status-actions.play'), () => this.host.togglePlay());
    this.playBtn = play.btn;
    this.playIcon = play.icon;
    const point = this.iconButton('mouse-pointer-click', t('status-actions.point-read'), () =>
      this.host.togglePointRead(),
    );
    this.pointBtn = point.btn;

    this.unsubscribe = this.player.onState((state) => this.sync(state));
    this.sync();
  }

  /** 按播放状态与点读开关刷新两个按钮。 */
  sync(state: PlayerState = this.player.getState()): void {
    const started = state.currentIdx >= 0;
    const playing = started && state.playing && !state.paused;
    const loading = started && state.loading;

    const icon = loading ? 'loader-circle' : playing ? 'pause' : 'play';
    if (this.playIcon.dataset.icon !== icon) {
      this.playIcon.dataset.icon = icon;
      setIcon(this.playIcon, icon);
    }
    const label = loading
      ? t('status-actions.synthesizing')
      : playing
        ? t('status-actions.pause')
        : started
          ? t('status-actions.resume')
          : t('status-actions.play');
    this.playBtn.setAttribute('aria-label', label);
    this.playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
    this.playBtn.toggleClass('is-loading', loading);
    this.playBtn.toggleClass('is-active', playing);

    const pointOn = this.host.isPointReadActive();
    this.pointBtn.setAttribute(
      'aria-label',
      pointOn ? t('status-actions.point-read-on') : t('status-actions.point-read'),
    );
    this.pointBtn.setAttribute('aria-pressed', pointOn ? 'true' : 'false');
    this.pointBtn.toggleClass('is-active', pointOn);
  }

  /** 设置里关掉开关时只隐藏，不销毁，打开即可恢复。 */
  setVisible(visible: boolean): void {
    this.el.toggleClass('is-hidden', !visible);
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.el.remove();
  }

  private iconButton(icon: string, label: string, onClick: () => void): IconButton {
    const btn = this.el.createEl('button', {
      cls: 'va-sb-btn',
      attr: { type: 'button', 'aria-label': label },
    });
    const iconEl = btn.createSpan('va-sb-icon');
    setIcon(iconEl, icon);
    iconEl.dataset.icon = icon;
    btn.addEventListener('click', onClick);
    return { btn, icon: iconEl };
  }
}
