/**
 * dc-voice: the call voice she speaks with (the head's named candidates), for the `/voice_cast` command.
 *
 * - `VoiceTimingStats`: the first sound of her replies, counted per voice name, so changing the voice and talking is a number to compare.
 * - `formatVoiceCastReply`: what the command answers.
 * - `isVoiceCastOwner`: who may use it.
 */
import { validatedBindings } from '../../integration/shannonCoreBridge.js';
import type { ShannonCoreVoiceClient, VoiceCastState } from '../../integration/shannonCoreVoiceClient.js';

const KEEP_LAST = 20;

export interface TimingSummary {
  averageMs: number;
  count: number;
}

function summarize(values: readonly number[] | undefined): TimingSummary | null {
  if (!values || values.length === 0) return null;
  return { averageMs: values.reduce((sum, value) => sum + value, 0) / values.length, count: values.length };
}

/** The last 20 of each kind, per voice, in memory: a restart starts the count again. */
export class VoiceTimingStats {
  private readonly replies = new Map<string, number[]>();
  private readonly syntheses = new Map<string, number[]>();

  private push(map: Map<string, number[]>, name: string, ms: number): void {
    if (!name || !Number.isFinite(ms) || ms < 0) return;
    const list = map.get(name) ?? [];
    list.push(ms);
    if (list.length > KEEP_LAST) list.shift();
    map.set(name, list);
  }

  /** A reply's first voice: the end of what was said to her until her first sentence started (`firstSentenceMs`). */
  recordReply(name: string | undefined, ms: number): void {
    if (name) this.push(this.replies, name, ms);
  }

  /** The voice's own time: asking the head for a sentence until its first audio arrived. */
  recordSynthesis(name: string | undefined, ms: number): void {
    if (name) this.push(this.syntheses, name, ms);
  }

  summary(name: string): { reply: TimingSummary | null; synthesis: TimingSummary | null } {
    return { reply: summarize(this.replies.get(name)), synthesis: summarize(this.syntheses.get(name)) };
  }
}

let shared: VoiceTimingStats | null = null;

export function getVoiceTimingStats(): VoiceTimingStats {
  shared ??= new VoiceTimingStats();
  return shared;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(1);

/** `この声の直近の最初の音まで：平均 x 秒（n 回）`, or that it is not measured yet. */
export function timingLine(stats: Pick<VoiceTimingStats, 'summary'>, name: string): string {
  const { reply, synthesis } = stats.summary(name);
  if (!reply && !synthesis) return 'この声の直近の最初の音まで：まだ測っていません（話しかけると数えます）';
  const parts: string[] = [];
  parts.push(reply
    ? `この声の直近の最初の音まで：平均 ${seconds(reply.averageMs)} 秒（${reply.count} 回）`
    : 'この声の直近の最初の音まで：まだ測っていません');
  if (synthesis) parts.push(`声の合成だけでは：平均 ${seconds(synthesis.averageMs)} 秒（${synthesis.count} 回）`);
  return parts.join('、');
}

const ENGINE_LABEL: Record<string, string> = { eleven: 'ElevenLabs', gemini: 'Gemini' };
const label = (engine: string): string => ENGINE_LABEL[engine] ?? engine;

/** The reply of `/voice_cast`: after a change (`changed`) or as a look at the voices (`name` not given). */
export function formatVoiceCastReply(
  state: VoiceCastState,
  stats: Pick<VoiceTimingStats, 'summary'>,
  options: { changed?: boolean; fillersRedone?: boolean } = {},
): string {
  const current = state.items.find(item => item.name === state.current);
  const head = options.changed
    ? `通話の声を **${state.current}**（${label(current?.engine ?? '')}）に切り替えました。${options.fillersRedone ? '相づちをこの声で取り直しています。' : ''}`
    : `いまの通話の声：**${state.current}**（${label(current?.engine ?? '')}）`;
  const lines = [head, timingLine(stats, state.current)];
  if (!options.changed) {
    lines.push('候補：');
    for (const item of state.items) {
      const marks = [item.name === state.current ? '今' : '', item.name === state.defaultName ? '既定' : ''].filter(Boolean).join('・');
      const { reply } = stats.summary(item.name);
      const timing = reply ? `、最初の音まで平均 ${seconds(reply.averageMs)} 秒（${reply.count} 回）` : '';
      lines.push(`・${item.name}（${label(item.engine)}）${marks ? `　← ${marks}` : ''}${timing}`);
    }
    lines.push('切り替えは `/voice_cast voice:名前`。サーバーを再起動すると既定に戻ります。');
  }
  return lines.join('\n');
}

/** The sound made to warm the voice up: a few characters, never played. */
export const WARM_UP_TEXT = 'うん。';

/**
 * One short synthesis, read and thrown away, so the voice's first connection is made before a person is waiting (ElevenLabs can take
 * seconds the first time). Done when she joins a call and when the voice is changed. Never throws; true when audio came.
 */
export async function warmCallVoice(client: Pick<ShannonCoreVoiceClient, 'speech'>, signal?: AbortSignal): Promise<boolean> {
  try {
    const speech = await client.speech(WARM_UP_TEXT, { signal });
    if (speech.status !== 'ok') return false;
    let bytes = 0;
    for await (const chunk of speech.chunks) bytes += chunk.length;
    return bytes > 0;
  } catch {
    return false;
  }
}

/** Only the owner of a binding (the Discord user the bridge is bound to) may change her voice. */
export function isVoiceCastOwner(bindingsJson: string | undefined, userId: string): boolean {
  if (!bindingsJson?.trim() || !userId) return false;
  try {
    return validatedBindings(bindingsJson).some(binding => binding.ownerUserId === userId);
  } catch {
    return false;
  }
}
