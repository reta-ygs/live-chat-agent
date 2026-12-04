import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { MeetingAdapter, MeetingJoinOptions } from './types.js';

const CHROME_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

export class GoogleMeetAdapter implements MeetingAdapter {
  readonly kind = 'google-meet' as const;

  private xvfbProc: ChildProcess | null = null;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  async join(options: MeetingJoinOptions): Promise<void> {
    const display = ':99';
    await this.startXvfb(display);

    const launchEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...options.audioEnv,
      DISPLAY: display,
    };

    this.browser = await chromium.launch({
      headless: false,
      env: launchEnv,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1280,720',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
      ],
      ignoreDefaultArgs: ['--mute-audio'],
    });

    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 720 },
      userAgent: CHROME_USER_AGENT,
      locale: 'ja-JP',
      permissions: ['microphone', 'camera'],
    });

    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    this.page = await this.context.newPage();

    console.log(`[GoogleMeet] Navigating to ${options.url}`);
    await this.page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await this.page.waitForTimeout(3_000);

    let joined = false;
    for (let step = 0; step < 6; step++) {
      // Dismiss optional pre-join dialogs (e.g. camera unavailable, cookie consent, "Got it")
      await this.tryClickButton(this.page, [
        'Continue without camera',
        'カメラなしで続行',
        'Got it',
        'OK',
        'Dismiss',
        '閉じる',
      ]);

      await this.tryFillGuestName(this.page, options.botName);
      await this.tryDisableCamera(this.page);

      if (
        await this.tryClickButton(this.page, [
          'Ask to join',
          'Join now',
          '参加をリクエスト',
          '今すぐ参加',
        ])
      ) {
        console.log('[GoogleMeet] Clicked join/ask-to-join button');
        joined = true;
        break;
      }

      await this.page.waitForTimeout(1_500);
    }

    if (!joined) {
      console.warn(
        '[GoogleMeet] Join button was not found automatically; check /api/session/screenshot',
      );
    }
  }

  private async startXvfb(display: string): Promise<void> {
    this.xvfbProc = spawn(
      'Xvfb',
      [display, '-screen', '0', '1280x720x24', '-ac', '-nolisten', 'tcp'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.xvfbProc.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`[Xvfb] ${msg}`);
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
  }

  private async tryFillGuestName(page: Page, botName: string): Promise<boolean> {
    const selectors = [
      'input[placeholder*="Your name" i]',
      'input[aria-label*="Your name" i]',
      'input[placeholder*="名前"]',
      'input[aria-label*="名前"]',
      'input[type="text"]',
    ];
    for (const selector of selectors) {
      const input = page.locator(selector).first();
      if (await input.isVisible({ timeout: 1_500 }).catch(() => false)) {
        const current = await input.inputValue().catch(() => '');
        if (!current.trim()) {
          await input.fill(botName).catch(() => {});
          console.log(`[GoogleMeet] Filled guest name "${botName}" via ${selector}`);
          return true;
        }
      }
    }
    return false;
  }

  private async tryDisableCamera(page: Page): Promise<void> {
    const selectors = [
      'button[aria-label*="Turn off camera" i]',
      'div[role="button"][aria-label*="Turn off camera" i]',
      'button[aria-label*="カメラをオフ"]',
      'div[role="button"][aria-label*="カメラをオフ"]',
    ];
    for (const selector of selectors) {
      const btn = page.locator(selector).first();
      if (await btn.isVisible({ timeout: 1_000 }).catch(() => false)) {
        await btn.click().catch(() => {});
        console.log(`[GoogleMeet] Disabled camera via ${selector}`);
        return;
      }
    }
  }

  private async tryClickButton(page: Page, labels: string[]): Promise<boolean> {
    for (const label of labels) {
      const btn = page.getByRole('button', { name: label, exact: false }).first();
      if (await btn.isVisible({ timeout: 1_500 }).catch(() => false)) {
        const disabled = await btn.isDisabled().catch(() => false);
        if (!disabled) {
          await btn.click().catch(() => {});
          return true;
        }
      }
    }
    return false;
  }

  async captureScreenshot(quality = 60): Promise<Buffer> {
    if (!this.page || this.page.isClosed()) {
      throw new Error('Browser page is not active');
    }
    return await this.page.screenshot({ type: 'jpeg', quality });
  }

  async clickAt(x: number, y: number): Promise<void> {
    if (!this.page || this.page.isClosed()) {
      throw new Error('Browser page is not active');
    }
    await this.page.mouse.click(x, y);
  }

  async pressKey(key: string): Promise<void> {
    if (!this.page || this.page.isClosed()) {
      throw new Error('Browser page is not active');
    }
    await this.page.keyboard.press(key);
  }

  async leave(): Promise<void> {
    if (this.page && !this.page.isClosed()) {
      await this.tryClickButton(this.page, ['Leave call', '通話から退出']).catch(() => {});
    }
    try {
      await this.context?.close();
    } catch {
      // ignore
    }
    try {
      await this.browser?.close();
    } catch {
      // ignore
    }
    this.page = null;
    this.context = null;
    this.browser = null;

    if (this.xvfbProc && this.xvfbProc.exitCode === null) {
      try {
        this.xvfbProc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.xvfbProc = null;
  }
}
