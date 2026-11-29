import type { BodyPlanNode, BodyPlanView, BodyValue } from './bodyControlContract.js';
/** A plan as the bridge keeps it (the revision may be missing from an earlier draft of the head). */
type BodyPlanTree = Omit<BodyPlanView, 'revision'> & { revision?: number };
import type { CommonFcaObserver } from './controlLoop.js';
import type { MinecraftControlCommand as Command, MinecraftControlReceipt as Receipt } from './minecraftControlContract.js';
import { createUiModPusher } from '../uiModPush.js';
import type { QueueSnapshot } from '../CompanionBodyClient.js';
import { stepLabel, type StepLike } from '../../utils/actLabel.js';

/**
 * What the common FCA body shows ShannonUIMod (the task tab, the status card, the developer log).
 *
 * The task lives in the API: the body only receives commands, each carrying the task's goal and how far it has got
 * (`BodyTaskContext`). This watches those commands and their receipts and posts the same views the old task runtime
 * posted: `/task` (the task and its steps), `/task_list` (the queue, here at most the one task), `/task_logs`. It
 * only reads what the body already receives and sends best effort; the mod being absent or slow never reaches the body.
 *
 * With a plan (design mb-llm-centric 2.7: `BodyTaskContext.plan`) the task tab shows the plan tree nested
 * (`hierarchicalSubTasks` with `children`, as the mod v2 draws it), the node worked on now as `currentSubTaskId`, and the running
 * act's steps as that node's children ("the next moves"). Without one, the commands as a flat list, as before.
 *
 * Request queue: her mind keeps the list of requests (what is asked, in what order, which one runs, which wait or are held). The bridge reads it from her mind
 * every 2 seconds (at once after a control of the mod) and adds it to the `/task_list` push as `queue`; the `tasks` of that push keep their old shape, so an
 * older mod draws what it drew before.
 *
 * What she thinks (the task tab): each act the head sends carries its `why` (in the arguments) and, when the model wrote one, its
 * `thought` (in the command's context, `taskState.thought`; display only). The bridge keeps the last few thoughts and the aim of each act and posts them
 * beside the tree: `thought` and `thoughts` (what she thinks, newest first), `aim` (the act that runs), `next` (the acts that wait), `moves` (the last acts with
 * what came of them) and `waits` (what the body is waiting for). `currentThinking` is the newest thought, else the aim, else the task's progress as before.
 * Times go as "seconds ago" (the mod adds the time since it received the push). Nothing here goes back into what the body does.
 *
 * Task queue: a running item shows its hands under the plan node the item is for (`queue.node`), not under whatever the plan's current node
 * is; the items that wait show under their own nodes as pending. The log line of a `/task` push also says how many items run and wait.
 */

/** A task with no command for this long is no longer shown as the current one (its steps stay on screen). */
const IDLE_MS = 120_000;
const MAX_STEPS = 12;
const MAX_TEXT = 160;
const LOG_FLUSH_MS = 500;
const MAX_PENDING_LOGS = 200;
/** What the mod is given of a plan: 64 nodes, 4 deep (the planner's own limits). */
const MAX_PLAN_NODES = 64;
const MAX_PLAN_DEPTH = 4;
/** The longest a node's where / doneWhen / note, and each of its forbid / caution lines, shown in the mod; how many lines. */
const MAX_NODE_TEXT = 120;
const MAX_RULE_TEXT = 80;
const MAX_RULES = 4;
/** How often her mind's request queue is read; after this many reads in a row that failed (an older mind has none), only one in ten is tried. */
const QUEUE_POLL_MS = 2000;
const QUEUE_FAILS_BEFORE_SLOW = 5;
/** What the task tab is given of her thinking: how many thoughts and recent acts are kept, and the longest of each text. */
const MAX_THOUGHTS = 8;
const MAX_MOVES = 8;
const MAX_THOUGHT_TEXT = 90;
const MAX_AIM_TEXT = 120;
const MAX_RESULT_TEXT = 100;

type StepStatus = 'in_progress' | 'completed' | 'error';
type TreeStatus = StepStatus | 'pending';
/** What an act is for, from its `why`: the text without the plan node's tag, that node's id, and whether it was an urgent decision. */
export interface Aim { text: string; node: string | null; urgent: boolean }
interface Step { id: string; goal: string; status: StepStatus; result?: string; failureReason?: string; aim?: Aim; at?: number; endedAt?: number }
/** The model's thought for an act (its command's id is the key: one act, one thought). */
interface Thought { key: string; text: string; node: string | null; at: number }
interface ActStep { label: string; status: TreeStatus; detail: string }
interface Task {
  id: string; goal: string; condition: string; startedAt: number; touchedAt: number;
  status: 'in_progress' | 'completed' | 'aborted' | 'failed'; progress: string;
  steps: Step[]; running: Map<string, Step>; counter: number; current: boolean;
  plan?: BodyPlanTree;
  /** The latest act's steps (shown under the plan's current node), and the command it belongs to. */
  act?: { commandId: string; startedAt: number; steps: ActStep[]; node: string | null; hands?: Array<StepLike & { note?: string }> };
  /** The queue items that wait (command id), with the plan node each is for. */
  waiting: Map<string, { node: string | null; label: string; aim?: Aim }>;
  /** The model's thoughts, oldest first, at most {@link MAX_THOUGHTS}. */
  thoughts: Thought[];
  /** A queue item has been seen for this task (the items line of the push log is written only then). */
  queued: boolean;
}
interface LogEntry { timestamp: string; phase: 'tool_call' | 'tool_result' | 'reflection'; level: 'info' | 'success' | 'warning' | 'error'; source: string; content: string }
export interface TreeNode {
  id: string; goal: string; status: TreeStatus; result: string; failureReason: string; depth: number; children: TreeNode[];
  /** A plan node's own words for the mod's tooltips (not on an act's steps), each only when the node has it. */
  where?: string; doneWhen?: string; note?: string; forbid?: string[]; caution?: string[];
}

export interface QueueSource { snapshot(since?: number): Promise<QueueSnapshot | { rev: number; unchanged: true } | null> }

export interface UiModBridgeOptions {
  /** The UI mod's origin (it differs per world, so it is read on every push). */
  baseUrl: () => string;
  fetcher?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Her mind's request queue (the head's `GET /v1/body/minecraft/queue`); `attachQueue` gives it later. */
  queue?: QueueSource;
  /** The body, for the act's step events (`minebotActStep`); absent, an act shows its steps as asked, without their progress. */
  source?: { on(event: string, listener: (...args: any[]) => void): unknown; removeListener?(event: string, listener: (...args: any[]) => void): unknown };
}

const clip = (text: unknown, max = MAX_TEXT): string => String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const compact = (value: BodyValue | undefined): string => {
  if (value === undefined || value === null) return '';
  try { return clip(typeof value === 'string' ? value : JSON.stringify(value), 60); } catch { return ''; }
};

/** An act's hands from its arguments (hands, the contract's name; steps, an earlier draft's), or null. */
function actHands(args: unknown): Array<StepLike & { note?: string }> | null {
  const value = args as { hands?: unknown; steps?: unknown } | undefined;
  const list = Array.isArray(value?.hands) ? value!.hands : Array.isArray(value?.steps) ? value!.steps : null;
  return list as Array<StepLike & { note?: string }> | null;
}

/** The skill and its arguments in a few words, as a step of the task. */
export function describeCommand(command: Pick<Command, 'kind' | 'skill' | 'arguments' | 'operation'> & { queue?: { item?: string } }): string {
  if (command.kind === 'skill') {
    const handsOf = actHands(command.arguments);
    if (command.skill === 'act' && handsOf) {
      const steps = handsOf;
      const repeat = Number((command.arguments as { repeat?: unknown } | undefined)?.repeat);
      return clip(`${command.queue?.item ? `${command.queue.item} ` : ''}act ${steps.length}手${repeat >= 2 ? `×${repeat}回まで` : ''}: ${steps.slice(0, 3).map(step => stepLabel(step)).join(' / ')}${steps.length > 3 ? ' …' : ''}`);
    }
    const args = Object.keys(command.arguments ?? {}).length ? ` ${compact(command.arguments as BodyValue)}` : '';
    return `${command.skill ?? 'skill'}${args}`;
  }
  if (command.kind === 'reflex') return `反射: ${clip(command.operation?.candidate.label ?? 'reflex', 60)}`;
  return command.kind;
}

/**
 * What an act is for: its `why` as the head wrote it (「[p2.1] 夜の骸骨待ち」, 「[急] ゾンビを倒し食べる」) split into the text, the plan node's tag and the urgent mark.
 * A reflex is its own aim. Null when the command says none.
 */
export function aimOf(command: Pick<Command, 'kind' | 'skill' | 'arguments' | 'operation'>): Aim | null {
  if (command.kind === 'reflex') return { text: clip(`反射: ${command.operation?.candidate.label ?? 'reflex'}`, MAX_AIM_TEXT), node: null, urgent: true };
  if (command.kind !== 'skill') return null;
  const why = (command.arguments as { why?: unknown } | undefined)?.why;
  if (typeof why !== 'string') return null;
  const tagged = /^\s*\[([^\]\s]{1,24})\]\s*/u.exec(why);
  const tag = tagged?.[1] ?? '';
  const urgent = /急/u.test(tag);
  const text = clip(tagged ? why.slice(tagged[0].length) : why, MAX_AIM_TEXT);
  return text ? { text, node: /^p\d/iu.test(tag) ? tag : null, urgent } : null;
}

/** The thought an act's command carries (display only, `taskState.thought`), one line, or null. */
export function thoughtOf(command: Pick<Command, 'context'>): string | null {
  const thought = (command.context?.taskState as { thought?: unknown } | undefined)?.thought;
  return typeof thought === 'string' ? clip(thought.replace(/\s+/gu, ' '), MAX_THOUGHT_TEXT) || null : null;
}

/**
 * 11/30: where the hand that runs now is going, for the mod's "あと N ブロック" (`aim.dest`, contract-mod): the end point of a `go` (its `to`) or a `walk` (its `to`, else the last
 * point of its `path`), as the hand asked it, in the world the body is in. `y` only when the hand gave one (a go without a height is the body's to settle). None for a hand that
 * goes nowhere in particular, for `goals` (any one of several: which one is reached is not known), and for a spot given relative to the feet or to the facing (it
 * has no fixed point until the hand starts). The mod works the distance out from the body's own position, so nothing is sent at each step.
 */
export function destOf(hand: (StepLike & { rel?: boolean }) | undefined, dimension: unknown): { x: number; y?: number; z: number; dimension?: string } | null {
  if (!hand || (hand.do !== 'go' && hand.do !== 'walk') || hand.rel) return null;
  const spot = hand.to ?? (hand.do === 'walk' && Array.isArray(hand.path) ? hand.path.at(-1) : undefined);
  const p = spot as { x?: unknown; y?: unknown; z?: unknown } | undefined;
  if (!p || typeof p.x !== 'number' || typeof p.z !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.z)) return null;
  // The mod names its world with the namespace (minecraft:overworld) and compares exactly; the body's game.dimension has none (dimensionKeeper strips it), so it is put on here.
  const named = typeof dimension === 'string' ? dimension.trim() : '';
  const world = named ? (named.startsWith('minecraft:') ? named : `minecraft:${named}`) : undefined;
  return { x: p.x, ...(typeof p.y === 'number' && Number.isFinite(p.y) ? { y: p.y } : {}), z: p.z, ...(world ? { dimension: world } : {}) };
}

/**
 * 11/30: how far a long hand is, from what the body already counts (`aim.progress`, contract-mod): the pearls in the pack against the hunt's `pearls` goal (the number the
 * hand itself stops at), else, for an act of two hands or more, the hands done of those asked (unit 手). None when no count is known.
 */
export function progressOf(hand: (StepLike & { pearls?: unknown }) | undefined, steps: Array<{ status: string }> | undefined, pack: Array<{ name?: string; count?: number }> | undefined)
  : { done: number; total: number; unit: string } | null {
  const goal = Number(hand?.pearls);
  if (hand?.do === 'fight' && typeof hand.target === 'string' && /^enderman$/u.test(hand.target.trim()) && Number.isInteger(goal) && goal >= 1 && goal <= 64 && pack) {
    const have = pack.filter(item => item?.name === 'ender_pearl').reduce((sum, item) => sum + Math.max(0, Number(item.count) || 0), 0);
    return { done: Math.min(have, goal), total: goal, unit: '個' };
  }
  if (steps && steps.length >= 2) return { done: steps.filter(step => step.status === 'completed').length, total: steps.length, unit: '手' };
  return null;
}

/** What the body is waiting for while the running act's hand is a wait, a sleep or a smelt: a few words, or null. */
export function waitingFor(hand: StepLike | undefined): string | null {
  switch (hand?.do) {
    case 'wait': return `待つ ${hand?.seconds ?? 1}秒`;
    case 'sleep': return '朝まで寝る';
    case 'smelt': return 'かまどの焼き上がり';
    default: return null;
  }
}

/** The planner's state as the mod shows it: done completed, the current node in progress, continue and wait pending, blocked error. */
function planStatus(node: BodyPlanNode, current: string | null): TreeStatus {
  if (node.id === current && node.state !== 'done') return node.state === 'blocked' ? 'error' : 'in_progress';
  return node.state === 'done' ? 'completed' : node.state === 'blocked' ? 'error' : 'pending';
}

/** A plan node's text field, or nothing: a string with something in it. */
const nodeText = (value: unknown): string | undefined => (typeof value === 'string' ? clip(value, MAX_NODE_TEXT) || undefined : undefined);
/** A plan node's forbid / caution lines: the strings of the list with something in them, at most four. */
const nodeRules = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const lines = value.filter((line): line is string => typeof line === 'string').map(line => clip(line, MAX_RULE_TEXT)).filter(Boolean).slice(0, MAX_RULES);
  return lines.length ? lines : undefined;
};
/** The words of a plan node the mod's tooltips show, only those it has. */
function nodeWords(node: Pick<BodyPlanNode, 'where' | 'doneWhen' | 'note' | 'forbid' | 'caution'>)
  : Pick<TreeNode, 'where' | 'doneWhen' | 'note' | 'forbid' | 'caution'> {
  const where = nodeText(node.where), doneWhen = nodeText(node.doneWhen), note = nodeText(node.note), forbid = nodeRules(node.forbid), caution = nodeRules(node.caution);
  return { ...(where ? { where } : {}), ...(doneWhen ? { doneWhen } : {}), ...(note ? { note } : {}), ...(forbid ? { forbid } : {}), ...(caution ? { caution } : {}) };
}

/** A plan from the wire, kept only as far as it is well formed (ids, titles, parents that exist, no loop, the limits). */
export function sanitizePlan(raw: unknown): BodyPlanTree | undefined {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as BodyPlanTree).nodes)) return undefined;
  const states = new Set(['done', 'continue', 'wait', 'blocked']);
  const nodes: BodyPlanNode[] = [];
  const ids = new Set<string>();
  for (const value of (raw as BodyPlanTree).nodes) {
    if (nodes.length >= MAX_PLAN_NODES) break;
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id || ids.has(value.id)) continue;
    ids.add(value.id);
    nodes.push({ id: clip(value.id, 64), parentId: typeof value.parentId === 'string' && value.parentId ? value.parentId : null,
      title: clip(value.title, 120) || value.id, state: states.has(value.state) ? value.state : 'continue',
      ...(typeof value.reason === 'string' && value.reason ? { reason: clip(value.reason, 120) } : {}), ...nodeWords(value) });
  }
  for (const node of nodes) if (node.parentId && !ids.has(node.parentId)) node.parentId = null;
  const current = typeof (raw as BodyPlanTree).current === 'string' && ids.has((raw as BodyPlanTree).current!) ? (raw as BodyPlanTree).current : null;
  const revision = Number((raw as BodyPlanTree).revision);
  return { ...(Number.isFinite(revision) ? { revision } : {}), current, nodes };
}

/**
 * The plan as the mod's nested tree: roots in order, each node's children under it (4 deep at most; a node deeper or in a loop is
 * left out), the act's steps as children of the current node. Pure, for the bridge and its tests.
 */
export function planTree(plan: BodyPlanTree, act?: { steps: ActStep[]; node?: string | null }, waiting: ReadonlyArray<{ node: string | null; label: string }> = []): TreeNode[] {
  // The running item's hands go under its own node when the plan has it, else under the current one.
  const shown = act?.node && plan.nodes.some(node => node.id === act.node) ? act.node : plan.current;
  const byParent = new Map<string | null, BodyPlanNode[]>();
  for (const node of plan.nodes) {
    const list = byParent.get(node.parentId) ?? [];
    list.push(node); byParent.set(node.parentId, list);
  }
  const seen = new Set<string>();
  const build = (node: BodyPlanNode, depth: number): TreeNode => {
    seen.add(node.id);
    const children = depth + 1 < MAX_PLAN_DEPTH ? (byParent.get(node.id) ?? []).filter(child => !seen.has(child.id)).map(child => build(child, depth + 1)) : [];
    if (node.id === shown && act?.steps.length) {
      children.push(...act.steps.map((step, index) => ({ id: `${node.id}/act-${index + 1}`, goal: clip(`手${index + 1}: ${step.label}`, 100), status: step.status,
        result: step.status === 'completed' ? clip(step.detail, 120) : '', failureReason: step.status === 'error' ? clip(step.detail, 120) : '', depth: depth + 1, children: [] })));
    }
    const queued = waiting.filter(item => item.node === node.id);
    children.push(...queued.map((item, index) => ({ id: `${node.id}/wait-${index + 1}`, goal: clip(`待ち: ${item.label}`, 100), status: 'pending' as TreeStatus,
      result: '', failureReason: '', depth: depth + 1, children: [] })));
    return { id: node.id, goal: node.title, status: planStatus(node, plan.current), result: node.state === 'done' ? '済み' : '',
      failureReason: node.state === 'blocked' ? node.reason ?? '止まっている' : '', depth, children, ...nodeWords(node) };
  };
  return (byParent.get(null) ?? []).map(root => build(root, 0));
}

export class CommonFcaUiModBridge implements CommonFcaObserver {
  private task: Task | null = null;
  /** The reflex holding the body now (its command's id and label), or null. */
  private reflex: { id: string; label: string } | null = null;
  private logs: LogEntry[] = [];
  private logTimer?: ReturnType<typeof setTimeout>;
  private logChain: Promise<void> = Promise.resolve();
  private idleTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private queueSource?: QueueSource;
  private queueState: QueueSnapshot | null = null;
  private queueTimer?: ReturnType<typeof setInterval>;
  private queueReading = false;
  private queueFails = 0;
  private queueAgain = false;
  private queueTick = 0;
  private readonly push: (route: string, value: unknown) => Promise<void>;
  private readonly now: () => number;
  private readonly onActStep = (event: { startedAt?: number; index?: number; status?: string; detail?: string }) => this.actStep(event);

  constructor(private readonly options: UiModBridgeOptions) {
    this.now = options.now ?? Date.now;
    this.queueSource = options.queue;
    this.push = createUiModPusher(options.baseUrl, options.timeoutMs ?? 2000, options.fetcher, (route, status, value) => this.pushed(route, status, value));
  }

  /** Clears whatever the mod still shows from an earlier run and starts watching for an idle task. */
  start(): void {
    if (this.closed || this.idleTimer) return;
    this.idleTimer = setInterval(() => this.sweep(), 5000);
    this.idleTimer.unref();
    this.queueTimer = setInterval(() => { void this.readQueue(); }, QUEUE_POLL_MS);
    this.queueTimer.unref();
    void this.readQueue(true);
    try { this.options.source?.on('minebotActStep', this.onActStep); } catch { /* the steps' progress is optional */ }
    void this.pushState();
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.idleTimer); clearInterval(this.queueTimer); clearTimeout(this.logTimer);
    try { this.options.source?.removeListener?.('minebotActStep', this.onActStep); } catch { /* gone */ }
    this.task = null; this.logs = []; this.queueState = null;
  }

  // ===== Request queue (her mind keeps it; the bridge shows it) =====

  /** Where the queue is read from (the body's connection to her mind exists after the bridge does). */
  attachQueue(source: QueueSource): void {
    this.queueSource = source;
    void this.readQueue(true);
  }

  /** The queue as last read, or null (not read yet, or her mind has none). */
  queueView(): QueueSnapshot | null { return this.queueState; }

  /**
   * A control of the mod was answered by her mind: the queue it answered with is shown at once (a revision older than the one shown is not taken); with
   * none, the queue is read again now.
   */
  queueChanged(queue?: QueueSnapshot): void {
    if (this.closed) return;
    if (!queue) { void this.readQueue(true); return; }
    if (this.queueState && queue.rev < this.queueState.rev) return;
    this.queueState = queue; this.queueFails = 0;
    void this.push('/task_list', this.taskList());
  }

  private async readQueue(force = false): Promise<void> {
    const source = this.queueSource;
    if (this.closed || !source) return;
    // A read asked for while one is under way is made once more when it ends (what it shows may be older than the operation).
    if (this.queueReading) { if (force) this.queueAgain = true; return; }
    // An older mind has no queue: after a few failed reads in a row the poll slows down (a read that works brings it back).
    this.queueTick++;
    if (!force && this.queueFails >= QUEUE_FAILS_BEFORE_SLOW && this.queueTick % 10 !== 0) return;
    this.queueReading = true;
    try {
      const answer = await source.snapshot(this.queueState?.rev).catch(() => null);
      if (this.closed) return;
      if (!answer) {
        // Her mind gone for good (restarted, or an older one): the list shown is not hers any more, so the mod's tab goes.
        if (++this.queueFails === QUEUE_FAILS_BEFORE_SLOW && this.queueState) { this.queueState = null; void this.push('/task_list', this.taskList()); }
        return;
      }
      this.queueFails = 0;
      if ('unchanged' in answer) return;
      if (this.queueState && answer.rev === this.queueState.rev && JSON.stringify(answer) === JSON.stringify(this.queueState)) return;
      this.queueState = answer;
      void this.push('/task_list', this.taskList());
    } finally {
      this.queueReading = false;
      if (this.queueAgain) { this.queueAgain = false; void this.readQueue(true); }
    }
  }

  // ===== The control loop's view =====

  /** A queue item was accepted and waits: shown under its plan node as pending. */
  commandQueued(command: Command): void {
    if (this.closed || command.kind !== 'skill') return;
    const task = this.taskFor(command);
    task.queued = true;
    const aim = aimOf(command);
    task.waiting.set(command.id, { node: command.queue?.node ?? null, label: describeCommand(command), ...(aim ? { aim } : {}) });
    this.noteThought(task, command);
    this.addLog('tool_call', 'info', `待ち: ${describeCommand(command)}`);
    this.publish();
  }

  commandStarted(command: Command): void {
    if (this.closed) return;
    const context = command.context;
    if (command.kind === 'stop' || command.kind === 'release') {
      this.addLog('reflection', 'info', `${command.kind}${command.stop?.reason ? `: ${command.stop.reason}` : ''} (${clip(context.goal, 60)})`);
      return;
    }
    if (command.kind === 'capture') return;
    const task = this.taskFor(command);
    task.waiting.delete(command.id);
    if (command.queue) task.queued = true;
    const aim = aimOf(command);
    const step: Step = { id: `s${++task.counter}`, goal: describeCommand(command), status: 'in_progress', at: this.now(), ...(aim ? { aim } : {}) };
    this.noteThought(task, command);
    task.running.set(command.id, step);
    task.steps.push(step);
    this.trim(task);
    if (command.kind === 'skill' && command.skill === 'act') {
      const steps = actHands(command.arguments) ?? [];
      task.act = { commandId: command.id, startedAt: this.now(), node: command.queue?.node ?? null, hands: steps.slice(0, 12),
        steps: steps.slice(0, 12).map(item => ({ label: clip(item.note ?? stepLabel(item), 60), status: 'pending' as TreeStatus, detail: '' })) };
    }
    if (command.kind === 'reflex') this.reflex = { id: command.id, label: clip(command.operation?.candidate.label ?? 'reflex', 60) };
    this.addLog('tool_call', 'info', step.goal);
    this.publish();
  }

  commandEnded(command: Command, receipt: Receipt): void {
    if (this.closed) return;
    const task = this.task;
    if (command.kind === 'capture') return;
    const ok = receipt.outcome === 'completed';
    if (command.kind === 'stop' || command.kind === 'release') {
      if (task && task.id === command.context.taskId) this.finish(task, ok ? (command.stop?.reason === 'cancel' ? 'aborted' : 'completed') : 'failed');
      this.addLog('reflection', ok ? 'success' : 'warning', `${command.kind} → ${receipt.outcome}`);
      this.publish();
      return;
    }
    if (this.reflex?.id === command.id) this.reflex = null;
    task?.waiting.delete(command.id);
    let step = task?.running.get(command.id);
    // A queue item that never started (dropped, refused, its condition unmet) still leaves its line among the steps.
    if (task && !step && command.queue && command.context.taskId === task.id) {
      const aim = aimOf(command);
      task.steps.push({ id: `s${++task.counter}`, goal: describeCommand(command), status: 'error', at: this.now(), endedAt: this.now(), ...(aim ? { aim } : {}) });
      step = task.steps.at(-1);
      task.running.set(command.id, step!);
      this.trim(task);
    }
    if (task && step) {
      task.running.delete(command.id);
      step.status = ok ? 'completed' : 'error';
      step.endedAt = this.now();
      step.result = clip(receipt.result);
      if (!ok) step.failureReason = clip(receipt.failureType ?? receipt.outcome);
      task.touchedAt = this.now();
    }
    // The act's steps that were still shown running end with the command: done when it was, else where it stopped.
    if (task?.act && task.act.commandId === command.id) {
      for (const item of task.act.steps) if (item.status === 'in_progress') item.status = ok ? 'completed' : 'error';
    }
    this.addLog('tool_result', ok ? 'success' : receipt.outcome === 'cancelled' ? 'warning' : 'error',
      `${describeCommand(command)} → ${receipt.outcome}${receipt.result ? `: ${clip(receipt.result)}` : ''}`);
    this.publish();
  }

  /** An act's step began, made progress, or ended (`minebotActStep` from the body). */
  actStep(event: { startedAt?: number; index?: number; status?: string; detail?: string }): void {
    const act = this.task?.act;
    if (this.closed || !act || typeof event?.index !== 'number' || !act.steps[event.index]) return;
    const step = act.steps[event.index];
    if (event.status === 'in_progress' || event.status === 'completed' || event.status === 'error') step.status = event.status;
    step.detail = clip(event.detail, 120);
    this.publish();
  }

  /** What the mind window shows of her task: how she sees it going (the task's progress, one line), and the plan node in hand (with the planner's reason). Null with no current task. */
  mindContext(): { thinking: string; node: { title: string; reason?: string } | null } | null {
    const task = this.task;
    if (!task?.current) return null;
    const shown = task.plan ? this.shownNode(task) : null;
    const node = shown ? task.plan?.nodes.find(item => item.id === shown) : undefined;
    return { thinking: clip(this.thinkingText(task), 240), node: node ? { title: clip(node.title, 120), ...(node.reason ? { reason: clip(node.reason, 240) } : {}) } : null };
  }

  /** The task shown as current, if any. */
  currentTaskId(): string | null { return this.task?.current ? this.task.id : null; }

  /** Where the mod would read the queue from, for `GET /task_list`. */
  taskList(): { tasks: unknown[]; emergencyTask: null; currentTaskId: string | null; currentTaskTree?: unknown; queue?: QueueSnapshot } {
    const task = this.task;
    const queue = this.queueState;
    return {
      tasks: task?.current ? [{ id: task.id, goal: task.goal, status: 'executing', createdAt: task.startedAt }] : [],
      emergencyTask: null,
      currentTaskId: task?.current ? task.id : null,
      ...(task ? { currentTaskTree: this.tree(task) } : {}),
      ...(queue ? { queue: { rev: queue.rev, autoRun: queue.autoRun, entries: queue.entries, recent: queue.recent } } : {}),
    };
  }

  // ===== Task =====

  private taskFor(command: Command): Task {
    const context = command.context;
    let task = this.task;
    if (!task || task.id !== context.taskId) {
      task = { id: context.taskId, goal: clip(context.goal), condition: clip(context.completionCondition), startedAt: this.now(), touchedAt: this.now(),
        status: 'in_progress', progress: '', steps: [], running: new Map(), counter: 0, current: true, waiting: new Map(), queued: false, thoughts: [] };
      // After a reconnect the API tells how far the task is; show it rather than an empty list.
      for (const result of context.taskState?.recentResults ?? []) {
        task.steps.push({ id: `s${++task.counter}`, goal: clip(result.name, 60), status: result.ok ? 'completed' : 'error', result: clip(result.summary) });
      }
      this.reflex = null;
      this.task = task;
    }
    task.goal = clip(context.goal) || task.goal;
    task.condition = clip(context.completionCondition) || task.condition;
    task.progress = clip(context.taskState?.progress) || task.progress;
    // The newest plan by its revision (a command carrying an older one, delivered late, does not take it back).
    const plan = sanitizePlan(context.plan);
    if (plan && !(typeof plan.revision === 'number' && typeof task.plan?.revision === 'number' && plan.revision < task.plan.revision)) task.plan = plan;
    task.status = 'in_progress'; task.current = true; task.touchedAt = this.now();
    return task;
  }

  private finish(task: Task, status: Task['status']): void {
    for (const step of task.running.values()) step.status = 'error';
    task.running.clear();
    this.reflex = null;
    task.status = status; task.current = false; task.touchedAt = this.now();
  }

  private trim(task: Task): void {
    while (task.steps.length > MAX_STEPS) {
      const index = task.steps.findIndex(step => step.status !== 'in_progress');
      if (index < 0) break;
      task.steps.splice(index, 1);
    }
  }

  private sweep(): void {
    const task = this.task;
    if (this.closed || !task?.current || task.running.size > 0 || this.now() - task.touchedAt < IDLE_MS) return;
    task.current = false;
    this.publish();
  }

  // ===== What the mod is sent =====

  private tree(task: Task) {
    if (task.plan && task.plan.nodes.length) {
      return {
        goal: task.goal, strategy: task.condition, status: task.status, currentThinking: this.thinkingText(task),
        ...this.thinkingView(task),
        currentSubTaskId: this.shownNode(task),
        ...(typeof task.plan.revision === 'number' ? { planRevision: task.plan.revision } : {}),
        hierarchicalSubTasks: planTree(task.plan, task.act, [...task.waiting.values()]),
        activeReflex: this.reflex?.label ?? null,
      };
    }
    const running = [...task.running.values()].at(-1);
    return {
      goal: task.goal, strategy: task.condition, status: task.status, currentThinking: this.thinkingText(task),
      ...this.thinkingView(task),
      currentSubTaskId: running?.id ?? null,
      hierarchicalSubTasks: task.steps.map(step => ({ id: step.id, goal: step.goal, status: step.status, result: step.result ?? '',
        failureReason: step.failureReason ?? '', depth: 0, children: [] })),
      activeReflex: this.reflex?.label ?? null,
    };
  }

  /** Keeps the thought a command carries (one per act; the same words again are not a new thought). */
  private noteThought(task: Task, command: Command): void {
    const text = thoughtOf(command);
    if (!text || task.thoughts.some(item => item.key === command.id) || task.thoughts.at(-1)?.text === text) return;
    const aim = aimOf(command);
    task.thoughts.push({ key: command.id, text, node: aim?.node ?? command.queue?.node ?? null, at: this.now() });
    if (task.thoughts.length > MAX_THOUGHTS) task.thoughts.splice(0, task.thoughts.length - MAX_THOUGHTS);
  }

  /** What the tab and the mind view show as her thinking: the newest thought, else the aim of the act that runs, else the task's progress. */
  private thinkingText(task: Task): string {
    return task.thoughts.at(-1)?.text ?? this.runningAim(task)?.text ?? task.progress;
  }

  private runningAim(task: Task): Aim | null {
    let aim: Aim | null = null;
    for (const step of task.running.values()) aim = step.aim ?? aim;
    return aim;
  }

  /** What the mod's task tab shows of her thinking, beside the tree (see the header). Every list is newest first. */
  private thinkingView(task: Task) {
    const now = this.now();
    const ago = (at: number) => Math.max(0, Math.round((now - at) / 1000));
    const title = (node: string | null) => (node ? task.plan?.nodes.find(item => item.id === node)?.title : undefined);
    const shown = (aim: Aim) => ({ text: aim.text, node: aim.node, ...(title(aim.node) ? { nodeTitle: clip(title(aim.node), 120) } : {}), urgent: aim.urgent });
    const thoughts = [...task.thoughts].reverse().map(item => ({ text: item.text, node: item.node, ...(title(item.node) ? { nodeTitle: clip(title(item.node), 120) } : {}),
      agoSeconds: ago(item.at) }));
    const aim = this.runningAim(task);
    const running = [...task.running.values()].at(-1);
    const moves = task.steps.filter(step => step.aim).slice(-MAX_MOVES).reverse().map(step => ({ ...shown(step.aim!),
      state: step.status === 'in_progress' ? 'running' : step.status === 'completed' ? 'done' : 'error',
      result: clip(step.status === 'error' ? step.failureReason || step.result : step.result, MAX_RESULT_TEXT),
      agoSeconds: ago(step.endedAt ?? step.at ?? now) }));
    const next = [...task.waiting.values()].filter(item => item.aim).map(item => shown(item.aim!));
    const hand = running && task.act && task.running.has(task.act.commandId) ? this.handOfRunning(task) : undefined;
    const waited = waitingFor(hand);
    // 11/30: the end point of the hand that runs and a count, for the mod's distance and progress. A reflex that holds the body is not the hand's going: no end point then.
    const body = this.options.source as { game?: { dimension?: unknown }; inventory?: { items?(): Array<{ name?: string; count?: number }> } } | undefined;
    const dest = hand && !this.reflex ? destOf(hand, body?.game?.dimension) : null;
    let pack: Array<{ name?: string; count?: number }> | undefined;
    try { pack = body?.inventory?.items?.(); } catch { pack = undefined; }
    const progress = hand ? progressOf(hand, task.act?.steps, pack) : null;
    const waits = waited ? [clip(aim ? `${aim.text}（${waited}）` : waited, MAX_AIM_TEXT)] : [];
    return {
      thought: thoughts[0] ?? null,
      thoughts,
      aim: aim ? { ...shown(aim), ...(running?.at ? { agoSeconds: ago(running.at) } : {}), ...(dest ? { dest } : {}), ...(progress ? { progress } : {}) } : null,
      next, moves, waits,
    };
  }

  /** The hand of the running act that is being done now (its first step still running), as the command asked it. */
  private handOfRunning(task: Task): StepLike | undefined {
    const act = task.act;
    if (!act) return undefined;
    const index = act.steps.findIndex(step => step.status === 'in_progress');
    return index >= 0 ? act.hands?.[index] : undefined;
  }

  /** The plan node the mod shows as current: the running item's own node when the plan has it, else the plan's current. */
  private shownNode(task: Task): string | null {
    const node = task.act && task.running.has(task.act.commandId) ? task.act.node : null;
    return node && task.plan?.nodes.some(item => item.id === node) ? node : task.plan?.current ?? null;
  }

  private publish(): void {
    if (this.closed) return;
    void this.pushState();
  }

  /**
   * dragon26: what was sent to the mod and whether it arrived, in one line (the mod's display was said to lag the plan and nothing recorded what
   * the body had sent). `/task` only (the tree and list change many times a second): a line when the plan revision, its current node or the
   * mod's answer changed, and at most one failure line every 10 seconds. No text of the plan, only its revision and current node's id.
   */
  private lastPush = { key: '', failedAt: 0, items: '' };
  private pushed(route: string, status: number | null, value: unknown): void {
    if (route !== '/task' || !this.options.log) return;
    const tree = value as { planRevision?: unknown; currentSubTaskId?: unknown; status?: unknown } | null;
    const ok = typeof status === 'number' && status >= 200 && status < 300;
    const revision = typeof tree?.planRevision === 'number' ? tree.planRevision : '-';
    const current = typeof tree?.currentSubTaskId === 'string' ? clip(tree.currentSubTaskId, 40) : '-';
    const key = `${ok}|${status}|${revision}|${current}`;
    const now = this.now();
    // Task queue: the items that run and wait, in a line of their own when they change (the line above is the rel52 one and stays as it was).
    const items = `${this.task?.running.size ?? 0}+${this.task?.waiting.size ?? 0}`;
    if (this.task?.queued && items !== this.lastPush.items) {
      this.lastPush.items = items;
      try { this.options.log(`UI_MOD push /task items=${items} current=${current} ok=${ok ? 1 : 0} task=${clip(this.task?.id ?? '-', 12)}`); } catch { /* a log never fails a push */ }
    }
    if (key === this.lastPush.key || (!ok && now - this.lastPush.failedAt < 10_000)) return;
    this.lastPush = { ...this.lastPush, key, failedAt: ok ? this.lastPush.failedAt : now };
    try { this.options.log(`UI_MOD push /task ok=${ok ? 1 : 0} status=${status ?? 'none'} revision=${revision} current=${current} task=${clip(this.task?.id ?? '-', 12)}`); } catch { /* a log never fails a push */ }
  }

  private async pushState(): Promise<void> {
    const task = this.task;
    await Promise.all([task ? this.push('/task', this.tree(task)) : Promise.resolve(), this.push('/task_list', this.taskList())]);
  }

  private addLog(phase: LogEntry['phase'], level: LogEntry['level'], content: string): void {
    this.logs.push({ timestamp: new Date(this.now()).toISOString(), phase, level, source: 'body', content });
    if (this.logs.length > MAX_PENDING_LOGS) this.logs.splice(0, this.logs.length - MAX_PENDING_LOGS);
    // Bursts go out together: the mod once dropped its connection under a flood of single-line posts.
    this.logTimer ??= setTimeout(() => this.flushLogs(), LOG_FLUSH_MS);
    this.logTimer.unref?.();
  }

  private flushLogs(): void {
    this.logTimer = undefined;
    if (this.closed || !this.logs.length) return;
    const batch = this.logs.splice(0);
    // One batch after another: the pusher keeps only the newest waiting body per route, which would drop log lines.
    this.logChain = this.logChain.then(() => this.push('/task_logs', { logs: batch }));
  }
}
