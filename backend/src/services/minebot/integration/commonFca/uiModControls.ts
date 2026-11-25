import { randomUUID } from 'node:crypto';
import type { PlanOpName, PlanOpReply, QueueArgs, QueueEntryView, QueueOp, QueuePlacement, QueueReply, QueueSnapshot } from '../CompanionBodyClient.js';

/**
 * What ShannonUIMod's buttons mean for the common FCA body.
 *
 * The body no longer owns a task queue, a planner or the always-on skills: Shannon's mind in the API decides what the
 * body does. So a button is something the owner says to her: it goes to her mind as the same words a player would
 * write, and her mind acts (and answers in her own voice, in game chat and in the mod). The one thing the body does at
 * once on its own is stand still: stop and cancel abort the running commands first, then tell her mind.
 *
 * dragon26: 「やめる」 (cancel) is not a conversation. Said to her as 「今の作業をやめて」 the button was refused twice as `turn_not_visible` by her
 * mind and the task ran on. A cancel of the task the mod shows now goes straight to her mind's stop of that task (`stopTask`), with the running
 * commands aborted first; only when her mind cannot be reached is it said to her as before. Every control the mod sends, and how it ended, is one log line.
 */
export const BOT_COMMANDS = ['STOP', 'FOLLOW', 'COME', 'RESUME', 'CANCEL'] as const;
export type BotCommand = (typeof BOT_COMMANDS)[number];

export function parseBotCommand(value: unknown): BotCommand | null {
  return typeof value === 'string' && (BOT_COMMANDS as readonly string[]).includes(value) ? (value as BotCommand) : null;
}

/** Minecraft player names are 3 to 16 of these characters. */
export function isPlayerName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(value);
}

/** The words each order is said to her mind in. */
export const COMMAND_WORDS: Record<BotCommand, string> = {
  STOP: '止まって', FOLLOW: 'ついてきて', COME: 'こっちに来て', RESUME: '続けて', CANCEL: '今の作業をやめて',
};

export interface UiControlResult { success: boolean; result: string; status?: number; queue?: QueueSnapshot }

export interface FcaUiControls {
  command(command: BotCommand, sender: string): Promise<UiControlResult>;
  /** The inventory tab's "give": the owner asks her to hand the item over. `sender`: the player the mod says it is. */
  giveItem(item: string, count: number, sender?: string): Promise<UiControlResult>;
  /** The skills tab's switch. Only the follow switch has a meaning for this body. */
  switchSkill(skillName: string, enabled: boolean, sender?: string): Promise<UiControlResult>;
  /** Delete/prioritize on a task in the queue. */
  taskAction(action: 'delete' | 'prioritize', taskId: string, sender?: string): Promise<UiControlResult>;
  /** The task list the mod can read (`GET /task_list`). */
  taskList(): unknown;
  /** One operation on the request queue of her mind (the mod's queue tab). */
  queueAction(op: QueueOp, args: QueueArgs, sender?: string): Promise<UiControlResult>;
  /**
   * The mod's button on one node of the plan of a request: skip it, hold it, put it back (the request goes on). `node` is the node's id as the mod shows it;
   * `taskId` the task the mod shows (absent: the request that runs). The head does the work (it holds the plan and the acts); this only carries it.
   */
  planAction(op: PlanOpName, node: string, taskId?: string, sender?: string): Promise<UiControlResult>;
}

export interface FcaUiControlsOptions {
  /** One line to her mind from this player; true when she answered. */
  say(speaker: { uuid: string; name: string }, message: string): Promise<boolean>;
  uuidOf(name: string): string | undefined;
  /** Players on the server other than the body. */
  humans(): string[];
  /** Aborts the commands running now; the number aborted. */
  abortActive(): number;
  /** The task the mod is showing (its id), if any. */
  currentTaskId(): string | null;
  taskList(): unknown;
  /** Says a short line in game chat and in the mod. */
  tell(message: string): void;
  /**
   * The owner's cancel of this task, straight to her mind's stop (no message to her): what it stopped, or null when her mind could not be
   * reached (or this body cannot). Absent: a cancel is said to her as a message, as before.
   */
  stopTask?(taskId: string): Promise<{ stopped: string[]; open: number } | null>;
  /**
   * One operation on the request queue her mind keeps; null when her mind could not be reached. Absent: this body has no queue (an older mind), and the
   * buttons mean what they meant before.
   */
  queue?(op: QueueOp, args: QueueArgs): Promise<QueueReply | null>;
  /** The queue as last read (what the mod is shown), to tell the running request and the order. */
  queueView?(): QueueSnapshot | null;
  /** One operation on a node of a plan; null when her mind could not be reached. Absent: this body cannot (an older mind has no such route). */
  planOp?(op: PlanOpName, node: string, task?: string): Promise<PlanOpReply | null>;
  /** An operation was answered: the queue it answered with (or none: read it again now), so the mod is shown it at once. */
  queueChanged?(queue?: QueueSnapshot): void;
  /** One content-free line per control received and per result (the task ids cut to 12 characters, no text of hers or his). */
  log?(line: string): void;
}

const NO_MIND = 'いま心と話せないよ。';
const QUEUE_REFUSALS: Record<string, { status: number; text: string }> = {
  not_found: { status: 404, text: 'その依頼は列に見つからないよ。' },
  bad_state: { status: 409, text: '今の状態ではできないよ。' },
  running: { status: 409, text: '走っている依頼にはできないよ。先にやめてね。' },
  queue_full: { status: 409, text: '列がいっぱいだよ（待ちは 20 件まで）。' },
  invalid: { status: 400, text: '依頼の指定が正しくないよ。' },
};
const PLAN_REFUSALS: Record<string, { status: number; text: string }> = {
  no_task: { status: 409, text: 'いま動いている依頼がないよ。' },
  no_plan: { status: 409, text: 'この依頼の計画がまだ見えないよ。少し待ってね。' },
  no_such_node: { status: 404, text: 'その段が計画に見つからないよ。' },
  ambiguous: { status: 409, text: 'どの段か決められなかったよ。' },
  node_done: { status: 409, text: 'その段はもう済んでいるよ。' },
  not_blocked: { status: 409, text: 'その段は止まっていないよ。' },
  unchanged: { status: 409, text: 'その段はもうそうなっているよ。' },
  invalid: { status: 400, text: '段の指定が正しくないよ。' },
  unsupported: { status: 501, text: 'まだ使えません（心がこの操作を知らない版だよ）。' },
};
const PLAN_OPS: readonly string[] = ['skip', 'hold', 'resume'];
const PLACEMENTS: readonly string[] = ['end', 'next', 'now'];
const MAX_GOAL = 120;
const ADD_REPEAT_MS = 15_000;
const UNKNOWN_PLAYER = '誰が言っているのか分からないよ。ゲーム内チャットで話しかけてね。';

export function createFcaUiControls(options: FcaUiControlsOptions): FcaUiControls {
  const speak = async (name: string, message: string): Promise<UiControlResult | null> => {
    const uuid = options.uuidOf(name);
    if (!uuid) return { success: false, result: UNKNOWN_PLAYER, status: 409 };
    let answered = false;
    try { answered = await options.say({ uuid, name }, message); } catch { /* reported below */ }
    return answered ? null : { success: false, result: NO_MIND, status: 503 };
  };
  /** The mod sends the player's name with these; without a proper one, with exactly one other player on the server it is that player. */
  const onlyHuman = (): string | null => { const humans = options.humans(); return humans.length === 1 ? humans[0] : null; };
  const senderOr = (sender?: string): string | null => (isPlayerName(sender) ? sender : onlyHuman());

  const recentAdds = new Map<string, { requestId: string; at: number }>();
  const say = (line: string) => { try { options.log?.(line); } catch { /* a log never fails a control */ } };
  const short = (id: string | null | undefined) => (id ?? '-').slice(0, 12);
  const ended = (what: string, path: string, result: UiControlResult): UiControlResult => {
    say(`UI_MOD ${what} result success=${result.success ? 1 : 0} path=${path} status=${result.status ?? (result.success ? 200 : 400)}`);
    return result;
  };
  /** A cancel of the task the mod shows, straight to her mind's stop; null when her mind did not take it (then it is said to her). */
  const direct = async (taskId: string): Promise<UiControlResult | null> => {
    let reply: { stopped: string[]; open: number } | null = null;
    try { reply = options.stopTask ? await options.stopTask(taskId) : null; } catch { reply = null; }
    say(`UI_MOD cancel direct task=${short(taskId)} reached=${reply ? 1 : 0} stopped=${reply?.stopped.length ?? 0} open=${reply?.open ?? 0}`);
    if (!reply) return null;
    options.tell('止めたよ。');
    return { success: true, result: reply.stopped.length ? 'stopped' : 'nothing was running' };
  };

  const entries = (): QueueEntryView[] => [...(options.queueView?.()?.entries ?? [])].sort((a, b) => a.pos - b.pos);
  const runningEntry = (): QueueEntryView | undefined => entries().find(entry => entry.state === 'running');
  /** The queue's id of what the mod names: an entry's own id, or the id of the task an entry runs (the old task list's row). */
  const entryIdOf = (id: string): string => entries().find(entry => entry.id === id || entry.taskId === id)?.id ?? id;

  /** One operation to her mind, logged content-free. Null: her mind could not be reached. */
  const queueRun = async (op: QueueOp, args: QueueArgs): Promise<QueueReply | null> => {
    let reply: QueueReply | null = null;
    try { reply = options.queue ? await options.queue(op, args) : null; } catch { reply = null; }
    say(`UI_MOD queue op=${op} id=${short(args.id)} reached=${reply ? 1 : 0} code=${reply?.code ?? '-'}`);
    if (reply) { try { options.queueChanged?.(reply.queue); } catch { /* a view never fails an operation */ } }
    return reply;
  };
  const queueResult = (reply: QueueReply | null): UiControlResult => {
    if (!reply) return { success: false, result: NO_MIND, status: 503 };
    if (reply.ok) return { success: true, result: reply.waiting === 'body' ? '体の準備ができたら始めるよ。' : '受け付けたよ。', ...(reply.queue ? { queue: reply.queue } : {}) };
    const refusal = QUEUE_REFUSALS[reply.code];
    return { success: false, result: refusal?.text ?? `できなかったよ（${reply.code}）。`, status: refusal?.status ?? 409, ...(reply.queue ? { queue: reply.queue } : {}) };
  };
  /** A request taken off the list: one that runs is cancelled first (the commands stop at once), then removed from the history too. */
  const deleteEntry = async (id: string): Promise<QueueReply | null> => {
    const reply = await queueRun('delete', { id });
    if (reply?.code !== 'running') return reply;
    // Her mind puts the request down first (it reads a stop of the commands before that as the request ending by itself); the commands stop after.
    const cancelled = await queueRun('cancel', { id });
    options.abortActive();
    if (cancelled?.ok) await queueRun('delete', { id });
    return cancelled;
  };

  /** `tried`: a cancel whose commands were aborted and whose direct stop was asked already (it was not taken), with the number aborted. */
  const command = async (cmd: BotCommand, sender: string, tried?: { aborted: number }): Promise<UiControlResult> => {
    const stands = cmd === 'STOP' || cmd === 'CANCEL';
    const current = options.currentTaskId();
    say(`UI_MOD command ${cmd} received task=${short(current)}`);
    // With her mind's queue a stop reaches her first and the commands stop after her answer (a stop of the commands before it reads as the request ending).
    const queued = !!options.queue && !tried && (cmd === 'STOP' || cmd === 'RESUME');
    let aborted = tried ? tried.aborted : stands && !(queued && cmd === 'STOP') ? options.abortActive() : 0;
    if (cmd === 'CANCEL' && current && !tried) {
      const stopped = await direct(current);
      if (stopped) return ended(`command ${cmd}`, 'direct', stopped);
    }
    // With her mind's queue: stop holds the whole list, resume starts it (the words said to her are the way of an older mind).
    if (queued) {
      const reply = await queueRun(cmd === 'STOP' ? 'stop' : 'start', {});
      if (cmd === 'STOP') aborted = options.abortActive();
      if (reply) {
        if (reply.ok) options.tell(cmd === 'STOP' ? '止まったよ。' : '続けるよ。');
        return ended(`command ${cmd}`, 'queue', queueResult(reply));
      }
    }
    const refused = await speak(sender || onlyHuman() || '', COMMAND_WORDS[cmd]);
    if (!refused) return ended(`command ${cmd}`, 'mind', { success: true, result: 'sent to her mind' });
    // Standing still does not need her mind; the rest does.
    if (stands) { options.tell('止まったよ。'); return ended(`command ${cmd}`, 'local', { success: true, result: aborted ? 'stopped locally' : 'nothing was running' }); }
    return ended(`command ${cmd}`, 'refused', refused);
  };
  return {
    command,
    async giveItem(item, count, sender) {
      const name = senderOr(sender);
      if (!name) return { success: false, result: UNKNOWN_PLAYER, status: 409 };
      const clean = item.includes(':') ? item.split(':')[1] : item;
      return (await speak(name, `${clean}を${Math.max(1, Math.floor(count))}個ちょうだい`)) ?? { success: true, result: 'sent to her mind' };
    },
    async switchSkill(skillName, enabled, sender) {
      if (skillName !== 'auto-follow') return { success: false, result: 'this body has no always-on skills to switch', status: 409 };
      const name = senderOr(sender);
      if (!name) return { success: false, result: UNKNOWN_PLAYER, status: 409 };
      return command(enabled ? 'FOLLOW' : 'STOP', name);
    },
    async taskAction(action, taskId, sender) {
      const current = options.currentTaskId();
      if (options.queue) {
        const id = entryIdOf(taskId);
        const known = entries().some(entry => entry.id === id);
        if (action === 'prioritize') {
          // Next: right behind the running one, ahead of everything else that waits.
          // Only a request that is queued runs by itself; held and stopped ones wait for a resume.
          const idle = entries().filter(entry => entry.state !== 'running');
          const waiting = idle.some(entry => entry.state === 'queued') ? idle.filter(entry => entry.state === 'queued') : idle;
          if (!known || !waiting.length) return ended('task_prioritize', 'none', { success: false, result: QUEUE_REFUSALS.not_found.text, status: 404 });
          if (waiting[0].id === id) return ended('task_prioritize', 'queue', { success: true, result: waiting[0].state === 'queued' ? '次に走るよ。' : '先頭にいるよ。再開すると走るよ。' });
          return ended('task_prioritize', 'queue', queueResult(await queueRun('move', { id, before: waiting[0].id })));
        }
        // The old row of the running task (not in the queue's list) is taken the way below.
        if (known || current !== taskId) {
          say(`UI_MOD task_delete received task=${short(taskId)} entry=${short(id)} known=${known ? 1 : 0}`);
          return ended('task_delete', 'queue', queueResult(await deleteEntry(id)));
        }
      }
      if (action === 'prioritize') return { success: false, result: 'her mind decides the order of work', status: 409 };
      say(`UI_MOD task_delete received task=${short(taskId)} current=${short(current)} matched=${current === taskId ? 1 : 0}`);
      if (!current || current !== taskId) return ended('task_delete', 'none', { success: false, result: 'task not found', status: 404 });
      // The commands stop first; her mind's stop of the task needs no player's name, only the words said to her do.
      const aborted = options.abortActive();
      const stopped = await direct(taskId);
      if (stopped) return ended('task_delete', 'direct', stopped);
      const name = senderOr(sender);
      if (!name) return ended('task_delete', 'none', { success: false, result: UNKNOWN_PLAYER, status: 409 });
      return command('CANCEL', name, { aborted });
    },
    async queueAction(op, args) {
      say(`UI_MOD queue_action ${op} received id=${short(args.id)}`);
      if (!options.queue) return ended(`queue_${op}`, 'none', { success: false, result: 'her mind has no request queue', status: 501 });
      const id = args.id ? entryIdOf(args.id) : undefined;
      const invalid = (what: string): UiControlResult => ended(what, 'none', { success: false, result: QUEUE_REFUSALS.invalid.text, status: 400 });
      if (op === 'add') {
        const goal = typeof args.goal === 'string' ? args.goal.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_GOAL) : '';
        if (!goal || (args.placement && !PLACEMENTS.includes(args.placement))) return invalid('queue_add');
        // A button pressed twice is one request: the id is kept by her mind. With none sent, the same words within a short while share one.
        const placement = (args.placement ?? 'end') as QueuePlacement;
        const now = Date.now();
        let requestId = args.requestId;
        if (!requestId) {
          const key = `${placement}:${goal}`;
          const last = recentAdds.get(key);
          requestId = last && now - last.at < ADD_REPEAT_MS ? last.requestId : `ui-mod:${randomUUID()}`;
          recentAdds.set(key, { requestId, at: now });
          for (const [k, v] of recentAdds) if (now - v.at >= ADD_REPEAT_MS) recentAdds.delete(k);
        }
        return ended('queue_add', 'queue', queueResult(await queueRun('add', { goal, placement, requestId })));
      }
      if (op === 'stop') { const reply = await queueRun('stop', {}); options.abortActive(); return ended('queue_stop', 'queue', queueResult(reply)); }
      if ((op === 'move' || op === 'delete' || op === 'resume') && !id) return invalid(`queue_${op}`);
      // A move with no place named is not a move to the end (that is a null named).
      if (op === 'move' && args.before === undefined) return invalid('queue_move');
      if (op === 'delete') return ended('queue_delete', 'queue', queueResult(await deleteEntry(id!)));
      // What puts the running request down stops the commands first, as the stop and the cancel buttons do.
      const running = runningEntry();
      const putsDown = op === 'cancel' || op === 'hold' ? (!id ? !!running : running?.id === id) : op === 'start' ? !!id && !!running && running.id !== id : false;
      const reply = await queueRun(op, { ...(id ? { id } : {}),
        ...(op === 'move' ? { before: args.before ? entryIdOf(args.before) : null } : {}) });
      // Her mind puts it down first, then the commands stop (a stop before reads as the request ending by itself).
      if (putsDown) options.abortActive();
      // A resume only puts a held or stopped request back in line; with the list stopped as a whole, it is started by name.
      if (op === 'resume' && reply?.ok && options.queueView?.()?.autoRun === false && !runningEntry()) {
        const started = await queueRun('start', { id: id! });
        if (started) return ended('queue_resume', 'queue', queueResult(started));
      }
      return ended(`queue_${op}`, 'queue', queueResult(reply));
    },
    async planAction(op, node, taskId) {
      say(`UI_MOD plan_action ${op} received task=${short(taskId)} node=${short(node)}`);
      const name = typeof node === 'string' ? node.replace(/[ -]/g, ' ').trim().slice(0, 60) : '';
      if (!PLAN_OPS.includes(op) || !name) return ended(`plan_${op}`, 'none', { success: false, result: PLAN_REFUSALS.invalid.text, status: 400 });
      if (!options.planOp) return ended(`plan_${op}`, 'none', { success: false, result: PLAN_REFUSALS.unsupported.text, status: 501 });
      let reply: PlanOpReply | null = null;
      try { reply = await options.planOp(op, name, taskId ? entryIdOf(taskId) : undefined); } catch { reply = null; }
      say(`UI_MOD plan op=${op} task=${short(taskId)} reached=${reply ? 1 : 0} code=${reply?.code ?? '-'}`);
      if (!reply) return ended(`plan_${op}`, 'none', { success: false, result: NO_MIND, status: 503 });
      // The plan the mod shows is read again at once (the node's new state is drawn without waiting for the next poll).
      if (reply.ok) { try { options.queueChanged?.(); } catch { /* a view never fails an operation */ } }
      const refusal = PLAN_REFUSALS[reply.code];
      const label = reply.node ? `「${reply.node.title}」` : '';
      const done = op === 'skip' ? `${label}を飛ばしたよ。` : op === 'hold' ? `${label}を止めたよ。` : `${label}を再開するよ。`;
      return ended(`plan_${op}`, 'plan', reply.ok ? { success: true, result: done }
        : { success: false, result: `${refusal?.text ?? `できなかったよ（${reply.code}）。`}${reply.detail && reply.code === 'ambiguous' ? ` ${reply.detail}` : ''}`, status: refusal?.status ?? 409 });
    },
    taskList: () => options.taskList(),
  };
}
