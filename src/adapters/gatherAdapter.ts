import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { MeetingAdapter, MeetingJoinOptions } from './types.js';

export class GatherAdapter implements MeetingAdapter {
  readonly kind = 'gather' as const;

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
      permissions: ['microphone', 'camera'],
    });
    this.page = await this.context.newPage();

    console.log(`[Gather] Navigating to ${options.url}`);
    await this.page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await this.page.waitForTimeout(2_500);

    // Step through Gather 1.0 guest onboarding (Request Permissions -> Name/Avatar -> AV Preview -> Join)
    let joined = false;
    for (let step = 0; step < 6; step++) {
      if (await this.tryClickButton(this.page, ['Request Permissions', 'Allow', '許可'])) {
        console.log('[Gather] Clicked Request Permissions');
        await this.page.waitForTimeout(2_000);
        continue;
      }

      await this.tryFillGuestName(this.page, options.botName);
      await this.tryDisableCamera(this.page);

      if (
        await this.tryClickButton(this.page, [
          'Join the Gathering',
          'Join Gathering',
          'Join',
          '参加',
        ])
      ) {
        console.log('[Gather] Clicked Join button');
        joined = true;
        break;
      }

      if (await this.tryClickButton(this.page, ['Next step', 'Next', 'Continue', 'Finish', '次へ'])) {
        console.log('[Gather] Clicked Next/Continue');
        await this.page.waitForTimeout(1_500);
        continue;
      }

      await this.page.waitForTimeout(1_000);
    }

    if (!joined) {
      console.warn('[Gather] Join button was not found automatically; check /api/session/screenshot');
    }

    await this.page.waitForTimeout(2_500);
    // Dismiss optional tutorial / welcome overlay if shown
    await this.tryClickButton(this.page, ['Skip tutorial', 'Skip', 'Got it', 'スキップ']);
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
      'input[placeholder*="name" i]',
      'input[aria-label*="name" i]',
      'input[placeholder*="名前"]',
      'input[type="text"]',
    ];
    for (const selector of selectors) {
      const input = page.locator(selector).first();
      if (await input.isVisible({ timeout: 1_500 }).catch(() => false)) {
        const current = await input.inputValue().catch(() => '');
        if (!current.trim()) {
          await input.fill(botName).catch(() => {});
          console.log(`[Gather] Filled guest name "${botName}" via ${selector}`);
          return true;
        }
      }
    }
    return false;
  }

  private async tryDisableCamera(page: Page): Promise<void> {
    const selectors = [
      'button[aria-label*="Turn off camera" i]',
      'button[aria-label*="camera off" i]',
      'button[aria-label*="カメラをオフ"]',
    ];
    for (const selector of selectors) {
      const btn = page.locator(selector).first();
      if (await btn.isVisible({ timeout: 1_000 }).catch(() => false)) {
        await btn.click().catch(() => {});
        console.log(`[Gather] Disabled camera via ${selector}`);
        return;
      }
    }
  }

  private async tryClickButton(page: Page, labels: string[]): Promise<boolean> {
    for (const label of labels) {
      const btn = page.getByRole('button', { name: label, exact: false }).first();
      if (await btn.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await btn.click().catch(() => {});
        return true;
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
    await this.page.keyboard.down(key);
    await this.page.waitForTimeout(180);
    await this.page.keyboard.up(key);
  }

  async leave(): Promise<void> {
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
