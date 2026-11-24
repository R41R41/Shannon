import type { ShannonCoreVoiceClient } from '../../integration/shannonCoreVoiceClient.js';

/**
 * The first reply of a call is slow (the journal of 2026-11-24: 7.0 s against 3.5 s for the ones after it), and the extra 3 s is in the head's
 * model call: the provider has to prepare her reply's output format (and its prompt cache) again once the call's last request is long enough
 * ago. The head fills them with one request of a few tokens (`ShannonCoreVoiceClient.warm`); this asks it when a call opens, and again every
 * `REPLY_WARM_EVERY_MS` while the room stands, so a call that is silent for a long time still opens with a warm reply. Nothing here waits for
 * the head, says anything, or fails a call: an answer that is not ok is only a line in the log (a head without the route answers 404).
 */
export const REPLY_WARM_EVERY_MS = 25 * 60_000;

export interface ReplyWarmerDependencies {
  client: Pick<ShannonCoreVoiceClient, 'warm'>;
  /** Whether someone but the owner is in the call (the head warms the audiences it may then hear). */
  others(): boolean;
  /** The conversation this room serves (`discord:<guild>:<text channel>`): the head warms the system its binding makes the first reply with. */
  conversationId?(): string | undefined;
  log(line: string): void;
  everyMs?: number;
  /** Timer functions, for a test. */
  setTimer?: (work: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export class VoiceReplyWarmer {
  private timer: unknown = null;
  private running = false;
  private stopped = false;

  constructor(private readonly dependencies: ReplyWarmerDependencies) {}

  /** The call opened: warms now, then keeps warming while the call stands. */
  start(): void {
    this.stop();
    this.stopped = false;
    this.warm('join');
    const set = this.dependencies.setTimer ?? ((work, ms) => { const timer = setInterval(work, ms); timer.unref?.(); return timer; });
    this.timer = set(() => this.warm('periodic'), this.dependencies.everyMs ?? REPLY_WARM_EVERY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer === null) return;
    (this.dependencies.clearTimer ?? ((timer) => clearInterval(timer as NodeJS.Timeout)))(this.timer);
    this.timer = null;
  }

  /** One warm-up at a time; the answer only goes to the log. Never throws. */
  warm(reason: 'join' | 'periodic'): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.ask(reason).finally(() => { this.running = false; });
  }

  private async ask(reason: string): Promise<void> {
    const { client, others, log } = this.dependencies;
    try {
      const conversationId = this.dependencies.conversationId?.();
      const result = await client.warm({ others: others(), ...(conversationId ? { conversationId } : {}) });
      if (result.status !== 'ok') {
        log(`[DcVoice] reply warm-up (${reason}) not done: ${result.reason}${result.httpStatus ? ` ${result.httpStatus}` : ''}`);
        return;
      }
      const detail = result.audiences.map(item => `${item.audience}:${item.warmed ? `cacheWrite=${item.cacheWrite ?? 0}` : 'no'}${item.milliseconds === undefined ? '' : ` ${item.milliseconds}ms`}`).join(' ');
      log(`[DcVoice] reply warm-up (${reason}) ${detail || (result.warmed ? 'aux only' : 'nothing to do')}`);
    } catch (error) {
      log(`[DcVoice] reply warm-up (${reason}) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
