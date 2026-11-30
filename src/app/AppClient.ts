import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';

export interface AppState {
  wsPort: number;
  token: string;
  pid: number;
  version: string;
  /** Hash of the app bundle this process was started from, so a same-version reinstall
   *  (a dev iteration) still gets the new app code. */
  build?: string;
  /** The binary is signed for passkeys and the Touch ID authenticator is configured. */
  webauthn?: boolean;
}

/** The real display the panel is on, in CSS px, so the page can describe its screen truthfully. */
export interface ScreenInfo {
  width: number;
  height: number;
  x: number;
  y: number;
}

/** A saved card as anything outside the app sees it: never the number or the code. */
export interface PublicCard {
  id: string;
  label: string;
  brand: string;
  last4: string;
  exp: string;
  name: string;
  hasCode: boolean;
  /** The person's Markdown notes about the card, for them and for agents. */
  notes: string;
}

/** A site permission a person decided, in one workspace. */
export interface SitePermission {
  key: string;
  origin: string;
  permission: string;
  kind: string;
  allowed: boolean;
  /** What it lets the site do: "know your location". */
  label: string;
}

export interface CreatedLogin {
  created: boolean;
  username?: string;
  host?: string;
  filled?: string[];
  replaced?: string;
  error?: string;
}

export interface AppTabInfo {
  tabId: string;
  url: string;
  title: string;
  /** The tab that opened this one (a site popup / target=_blank), if any. */
  opener?: string;
  /** Who opened it, kept by the app so it survives an editor reload. */
  by?: 'agent' | 'human';
  /** Which agent's task it belongs to, when agents work in parallel. */
  owner?: string;
}

export interface AppFrame {
  bytes: Uint8Array;
  /** deviceWidth/Height: the page's CSS coordinate space; frameWidth/Height: the bitmap. */
  metadata: { tabId: string; deviceWidth: number; deviceHeight: number; frameWidth?: number; frameHeight?: number };
}

export type NavigateKind = 'url' | 'back' | 'forward' | 'reload';

export interface NavigateResult {
  url: string;
  title: string;
  error?: string;
  timedOut?: boolean;
  /** back/forward with no history in that direction. */
  noop?: boolean;
}

export interface ConsoleEntry {
  seq: number;
  time: string;
  level: string;
  text: string;
  url?: string;
  line?: number;
  source?: string;
  pageUrl: string;
}

export interface RequestEntry {
  seq: number;
  time: string;
  method: string;
  url: string;
  type?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  error?: string;
  fromCache?: boolean;
  durationMs?: number;
  pageUrl: string;
}

/** Where the running app says how to reach it. Overridable with COBROWSER_STATE_DIR (the app
 *  honours the same variable), so a test or the development host runs its own app and never
 *  reaches the user's. Read on every call: the development host sets it after this loads. */
export function stateFile(): string {
  return path.join(process.env.COBROWSER_STATE_DIR || path.join(os.homedir(), '.cobrowser'), 'app.json');
}

/** The running app's connection details, or undefined if it isn't running. */
export function readAppState(): AppState | undefined {
  try {
    const file = stateFile();
    const s = JSON.parse(fs.readFileSync(file, 'utf8')) as AppState;
    process.kill(s.pid, 0); // throws when the pid is gone → the file is stale
    // An app that didn't quit (the Mac restarted) leaves its file, and after a restart its pid
    // can belong to some other process. That one started after the file was written; the app
    // that wrote it started before.
    if (startedAt(s.pid) > fs.statSync(file).mtimeMs + 2000) return undefined;
    return s;
  } catch {
    return undefined;
  }
}

/** When a process started (ms), or 0 when that can't be told: the app is then taken as running,
 *  as before. Remembered per pid, since a running process's start doesn't change. */
const starts = new Map<number, number>();
export function startedAt(pid: number): number {
  const known = starts.get(pid);
  if (known !== undefined) return known;
  let t = 0;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 2000 });
    t = Date.parse(out.trim()) || 0;
  } catch {
    t = 0;
  }
  if (t) starts.set(pid, t);
  return t;
}

type FrameListener = (f: AppFrame) => void;

/**
 * This editor window's connection to the app, scoped to one workspace. Tabs belong to the
 * workspace inside the app, not to this socket: a reload reconnects and finds them again.
 *
 * Everything the editor does to a tab goes over this one socket — frames out, input and
 * DevTools-protocol commands in. The app speaks the protocol to its own tabs in-process, so
 * no debugging port is ever opened: nothing else on the machine can attach to the user's
 * sessions, and the pages are not launched under an automation switch.
 */
export class AppConnection {
  private ws: WebSocket;
  private nextRequest = 1;
  private pending = new Map<number, (m: Record<string, unknown>) => void>();
  private frameListeners = new Map<string, FrameListener>();
  readonly version: string;
  onTabOpened?: (t: AppTabInfo) => void;
  onTabClosed?: (tabId: string) => void;
  onTabUpdated?: (t: AppTabInfo) => void;
  /** The app is quitting: the tab closes that follow are the quit, not the human. */
  onQuitting?: () => void;
  /** The page went fullscreen inside its tab (or left it). */
  onFullscreen?: (tabId: string, on: boolean) => void;
  /** A download a tab started: where it is saved, and how it went. */
  onDownload?: (tabId: string, file: string, state: 'started' | 'completed' | 'failed') => void;
  onClose?: () => void;

  private constructor(ws: WebSocket, hello: { version: string; tabs: AppTabInfo[] }) {
    this.ws = ws;
    this.version = hello.version;
    ws.on('message', (data, isBinary) => this.receive(data as Buffer, isBinary));
    ws.on('close', () => this.onClose?.());
    ws.on('error', () => undefined); // surfaced through 'close'
  }

  /** `forgotten`: the human forgot this workspace's browser since it last connected, so the
   *  editor should drop the tabs it saved for it rather than reopen them. */
  static async connect(state: AppState, workspace: string): Promise<{ conn: AppConnection; tabs: AppTabInfo[]; forgotten: boolean }> {
    const ws = new WebSocket(`ws://127.0.0.1:${state.wsPort}/?token=${state.token}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const hello = await new Promise<{ version: string; tabs: AppTabInfo[]; forgotten?: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('app did not answer hello')), 10000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse((data as Buffer).toString()));
      });
      ws.send(JSON.stringify({ type: 'hello', workspace }));
    });
    return { conn: new AppConnection(ws, hello), tabs: hello.tabs, forgotten: hello.forgotten === true };
  }

  private send(m: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private request(m: Record<string, unknown>, timeoutMs = 15000): Promise<Record<string, unknown>> {
    const requestId = this.nextRequest++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`app did not answer ${String(m.type)}`));
      }, timeoutMs);
      this.pending.set(requestId, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.send({ ...m, requestId });
    });
  }

  async openTab(url: string, width: number, height: number, by: 'agent' | 'human' = 'human', owner?: string): Promise<AppTabInfo> {
    return (await this.request({ type: 'openTab', url, width, height, by, ...(owner ? { owner } : {}) })) as unknown as AppTabInfo;
  }

  /** Record who a tab belongs to (a popup the agent's own click opened, and whose task it is). */
  markTab(tabId: string, by: 'agent' | 'human', owner?: string): void {
    this.send({ type: 'markTab', tabId, by, ...(owner ? { owner } : {}) });
  }

  async listTabs(): Promise<AppTabInfo[]> {
    const r = await this.request({ type: 'listTabs' });
    return r.tabs as AppTabInfo[];
  }

  closeTab(tabId: string): void {
    this.send({ type: 'closeTab', tabId });
  }

  /**
   * One DevTools-protocol command on a tab, executed by the app's in-process debugger.
   * Input.*, Runtime.evaluate, Page.captureScreenshot, WebAuthn.* — anything the page's
   * session supports. Throws with the protocol's error message.
   */
  async cdp<T = Record<string, unknown>>(tabId: string, method: string, params?: unknown, timeoutMs = 30000, opts: { human?: boolean } = {}): Promise<T> {
    const r = await this.request({ type: 'cdp', tabId, method, params: params ?? {}, ...(opts.human ? { human: true } : {}) }, timeoutMs);
    if (r.error) throw new Error(String(r.error));
    return (r.result ?? {}) as T;
  }

  /** Navigate a tab and wait for the new document's DOM (or an in-page navigation). */
  async navigate(tabId: string, kind: NavigateKind, url?: string, timeout = 30000): Promise<NavigateResult> {
    return (await this.request({ type: 'navigate', tabId, kind, url, timeout }, timeout + 5000)) as unknown as NavigateResult;
  }

  async consoleMessages(tabId: string, since = 0, opts: { limit?: number; level?: string } = {}): Promise<{ entries: ConsoleEntry[]; latest: number }> {
    return (await this.request({ type: 'console', tabId, since, ...opts })) as unknown as { entries: ConsoleEntry[]; latest: number };
  }

  async networkRequests(
    tabId: string,
    since = 0,
    opts: { limit?: number; failedOnly?: boolean; urlContains?: string; minStatus?: number } = {},
  ): Promise<{ entries: RequestEntry[]; latest: number; pending: number }> {
    return (await this.request({ type: 'network', tabId, since, ...opts })) as unknown as { entries: RequestEntry[]; latest: number; pending: number };
  }

  // --- vault: the agent can use logins without seeing them; passwords never cross this socket
  //     outbound except INTO the app (add/import), and never come back.
  /** `scope` defaults to this connection's workspace inside the app. */
  /** Resolves whether it replaced an existing login's password (same site and username). */
  /** `also`: other websites the same account signs in on (added, never removed, here). */
  async vaultAdd(host: string, username: string, password: string, scope?: 'all' | string[], also?: string[], notes?: string): Promise<{ replaced: boolean }> {
    const r = await this.request({ type: 'vault.add', host, username, password, ...(scope ? { scope } : {}), ...(also ? { also } : {}), ...(notes ? { notes } : {}) }, 120000);
    if (r.error) throw new Error(String(r.error));
    return { replaced: r.replaced === true };
  }
  async vaultImport(csv: string, scope?: 'all' | string[]): Promise<number> {
    return (await this.vaultImportDetailed(csv, scope)).count;
  }
  async vaultImportDetailed(csv: string, scope?: 'all' | string[]): Promise<{ count: number; added: number; replaced: number; skipped: number }> {
    const r = await this.request({ type: 'vault.import', csv, ...(scope ? { scope } : {}) }, 120000);
    if (r.error) throw new Error(String(r.error));
    return { count: Number(r.count) || 0, added: Number(r.added) || 0, replaced: Number(r.replaced) || 0, skipped: Number(r.skipped) || 0 };
  }
  async vaultList(): Promise<{ host: string; alsoOn?: string[]; username: string; noPassword?: boolean; hasCode?: boolean; notes?: string }[]> {
    const r = await this.request({ type: 'vault.list' }, 120000);
    if (r.error) throw new Error(String(r.error));
    return r.logins as { host: string; alsoOn?: string[]; username: string; noPassword?: boolean; notes?: string }[];
  }
  /** Ask the app to export every login to a CSV the human picks (Touch ID each time). The
   *  passwords are written by the app; nothing but the count and the path comes back. */
  async vaultExport(): Promise<{ ok: boolean; count?: number; file?: string; canceled?: boolean; error?: string }> {
    return (await this.request({ type: 'vault.export' }, 300000)) as unknown as { ok: boolean; count?: number; file?: string; canceled?: boolean; error?: string };
  }
  async vaultLock(): Promise<void> {
    await this.request({ type: 'vault.lock' });
  }
  /** The saved cards, as lists may see them: label, brand, last four digits, expiry. */
  /** forFill: listing to pick a card to fill, so an unlock here confirms that fill too. */
  async vaultCards(): Promise<PublicCard[]> {
    return (await this.vaultCardsForFill(false)).cards;
  }
  /** The cards, for Cobrowser: Fill Card. When this unlocked the vault, `fillToken` lets the
   *  fill that follows skip a second confirmation. */
  async vaultCardsForFill(forFill = true): Promise<{ cards: PublicCard[]; fillToken?: string }> {
    const r = await this.request({ type: 'vault.cards', ...(forFill ? { forFill: true } : {}) }, 120000);
    if (r.error) throw new Error(String(r.error));
    return { cards: r.cards as PublicCard[], ...(typeof r.fillToken === 'string' ? { fillToken: r.fillToken } : {}) };
  }
  async vaultAddCard(card: { number: string; exp: string; cvc?: string; name?: string; label?: string; notes?: string }): Promise<PublicCard> {
    const r = await this.request({ type: 'vault.addCard', card }, 120000);
    if (r.error) throw new Error(String(r.error));
    return r.card as PublicCard;
  }
  /** Fill a saved card into a tab's card fields, after the person confirms (every time). */
  /** Answer the page's open alert, confirm or prompt (handle_dialog). */
  async answerDialog(tabId: string, accept: boolean, text?: string): Promise<{ answered?: string; message?: string; accepted?: boolean; error?: string }> {
    return (await this.request({ type: 'dialog.answer', tabId, accept, ...(text !== undefined ? { text } : {}) })) as { answered?: string; message?: string; accepted?: boolean; error?: string };
  }

  /** Check files for upload_file and ask the human to confirm them (or, with ask false, tell
   *  them once the files are in); then the tab's next file picker takes them. Waits for the
   *  human's answer. */
  async uploadArm(tabId: string, files: string[], ask = true): Promise<{ armed?: string[]; declined?: boolean; error?: string }> {
    return (await this.request({ type: 'upload.arm', tabId, files, ask }, 300000)) as { armed?: string[]; declined?: boolean; error?: string };
  }

  /** What became of the armed files: given to the picker the click opened, or not. */
  async uploadOutcome(tabId: string, wait = 5000): Promise<{ uploaded?: string[]; host?: string; error?: string; noPicker?: boolean }> {
    return (await this.request({ type: 'upload.outcome', tabId, wait }, wait + 5000)) as { uploaded?: string[]; host?: string; error?: string; noPicker?: boolean };
  }

  async vaultFillCard(tabId: string, card: string | undefined, by: 'human' | 'agent', fillToken?: string): Promise<{ filled: string[]; card?: string; last4?: string; error?: string; cards?: string[] }> {
    return (await this.request({ type: 'vault.fillCard', tabId, card, by, ...(fillToken ? { fillToken } : {}) }, 180000)) as unknown as { filled: string[]; card?: string; last4?: string; error?: string; cards?: string[] };
  }
  /** Test instances only: run a script in the vault window, and optionally photograph it. */
  async vaultWindow(script?: string, opts: { capture?: boolean; wait?: number } = {}): Promise<{ value?: unknown; width: number; height: number; png?: string; error?: string }> {
    return (await this.request({ type: 'vault.window', script, ...opts }, 60000)) as unknown as { value?: unknown; width: number; height: number; png?: string; error?: string };
  }
  /** Bring up the app's vault window, where logins and cards are viewed, edited and scoped. */
  async vaultOpenWindow(view?: 'cards'): Promise<void> {
    await this.request({ type: 'vault.open', ...(view ? { view } : {}) });
  }
  /** Ask the human (native dialog) to let this workspace use a login it is not scoped for. */
  async vaultRequest(site: string, username: string | undefined, reason: string | undefined): Promise<{ granted: 'workspace' | 'once' | 'already' | 'denied'; host?: string; username?: string; error?: string }> {
    // Long timeout: Touch ID plus a dialog the human may take a while to notice.
    return (await this.request({ type: 'vault.request', site, username, reason }, 300000)) as unknown as { granted: 'workspace' | 'once' | 'already' | 'denied'; host?: string; username?: string; error?: string };
  }
  /** A new password made up in the app, saved with the username and typed into the page's
   *  password field(s); never returned. */
  async vaultCreateLogin(tabId: string, opts: { username: string; usernameUid?: string; passwordUid: string; confirmUid?: string; length?: number; symbols?: boolean }): Promise<CreatedLogin> {
    const { requestId: _id, ...r } = await this.request({ type: 'vault.createLogin', tabId, ...opts }, 120000);
    return r as unknown as CreatedLogin;
  }
  /** The bridge's upload_file: the files checked and confirmed for a site in the human's own
   *  browser (no tab here), or why not. `ask` false: Uploads Without Asking, announced instead. */
  async confirmBridgeUpload(files: unknown, host: string, browser: 'chrome' | 'firefox', ask: boolean): Promise<{ files?: { path: string; name: string; size: number }[]; error?: string; declined?: boolean }> {
    const { requestId: _id, ...r } = await this.request({ type: 'upload.confirmFor', files, host, browser, ask }, 5 * 60_000);
    return r as { files?: { path: string; name: string; size: number }[]; error?: string; declined?: boolean };
  }
  async vaultFill(tabId: string, opts: { usernameUid?: string; passwordUid?: string; codeUid?: string; username?: string }): Promise<{ filled: string[]; username?: string; error?: string; candidates?: string[] }> {
    const { requestId: _id, ...r } = await this.request({ type: 'vault.fill', tabId, ...opts }, 120000);
    return r as unknown as { filled: string[]; username?: string; error?: string; candidates?: string[] };
  }
  private async profile(type: string, extra: Record<string, unknown> = {}, timeoutMs = 30000): Promise<Record<string, unknown>> {
    const r = await this.request({ type: `profile.${type}`, ...extra }, timeoutMs);
    if (r.error) throw new Error(String(r.error));
    return r;
  }
  /** This workspace's remembered site permissions (allowed or blocked). */
  async sitePermissions(): Promise<SitePermission[]> {
    return (await this.profile('permissions')).permissions as SitePermission[];
  }
  /** Forget permission decisions, so those sites ask again. */
  async forgetSitePermissions(keys: string[]): Promise<number> {
    return Number((await this.profile('forgetPermissions', { keys })).forgotten) || 0;
  }
  /** Clear this workspace's cookies, sign-ins, site storage and cache. */
  async clearBrowsingData(): Promise<void> {
    await this.profile('clearBrowsingData', {}, 120000);
  }
  /** Every workspace the app has a browser for. */
  async knownWorkspaces(): Promise<{ id: string; tabs: number; open: boolean }[]> {
    return (await this.profile('workspaces')).workspaces as { id: string; tabs: number; open: boolean }[];
  }
  /** This workspace (a renamed or moved folder) takes over the browser of the path it had
   *  before: its browsing data, site permissions and the logins allowed there. */
  async takeOverWorkspace(id: string): Promise<void> {
    await this.profile('takeOverWorkspace', { id }, 120000);
  }
  /** Delete another workspace's browser: tabs, browsing data, permissions (not its logins). */
  async forgetWorkspace(id: string): Promise<void> {
    await this.profile('forgetWorkspace', { id }, 120000);
  }
  /** Strip any unlocked password out of text bound for the agent. */
  async scrub(text: string): Promise<string> {
    const r = await this.request({ type: 'vault.scrub', text });
    return typeof r.text === 'string' ? r.text : text;
  }

  closeAll(): void {
    this.send({ type: 'closeAll' });
  }

  /** Lay the page out at cssW x cssH CSS px (divided by `zoom`), rasterized at `scale` device
   *  pixels per CSS px — the frame comes back css*scale pixels wide. */
  resize(tabId: string, width: number, height: number, scale = 1, zoom = 1, screen?: ScreenInfo): void {
    this.send({ type: 'resize', tabId, width, height, scale, zoom, screen });
  }

  subscribe(tabId: string, listener: FrameListener): void {
    this.frameListeners.set(tabId, listener);
    this.send({ type: 'subscribe', tabId });
  }

  unsubscribe(tabId: string): void {
    this.frameListeners.delete(tabId);
    this.send({ type: 'unsubscribe', tabId });
  }

  private receive(data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      const metaLen = data.readUInt32LE(0);
      const metadata = JSON.parse(data.subarray(4, 4 + metaLen).toString()) as AppFrame['metadata'];
      const listener = this.frameListeners.get(metadata.tabId);
      if (!listener) return;
      const bytes = new Uint8Array(data.buffer, data.byteOffset + 4 + metaLen, data.length - 4 - metaLen);
      listener({ bytes, metadata });
      return;
    }
    const m = JSON.parse(data.toString()) as Record<string, unknown>;
    if (typeof m.requestId === 'number') {
      const cb = this.pending.get(m.requestId);
      this.pending.delete(m.requestId);
      cb?.(m);
      return;
    }
    if (m.type === 'tab') {
      this.onTabOpened?.(m as unknown as AppTabInfo);
    } else if (m.type === 'tabUpdated') {
      this.onTabUpdated?.(m as unknown as AppTabInfo);
    } else if (m.type === 'fullscreen') {
      this.onFullscreen?.(String(m.tabId), !!m.on);
    } else if (m.type === 'download') {
      const state = m.state === 'completed' || m.state === 'failed' ? m.state : 'started';
      this.onDownload?.(String(m.tabId), String(m.file), state);
    } else if (m.type === 'quitting') {
      this.onQuitting?.();
    } else if (m.type === 'tabClosed') {
      const id = String(m.tabId);
      this.frameListeners.delete(id);
      this.onTabClosed?.(id);
    }
  }

  close(): void {
    this.ws.close();
  }
}
