/**
 * dc-voice: what she says in the VC, as a line in the game too (ShannonUIMod's chat bubble, `POST /bot_chat`), for the
 * people who are in the world and not in the call.
 *
 * It is driven by the speech player's segment starts, so every spoken sentence (a reply's sentence, a mouth line) is shown
 * once, when it begins to be heard. Fillers and backchannels ("un") are not shown. The same words twice in a few seconds are
 * shown once. A missing mod is not an error; the call is never held up by it (fire and forget, 2 s limit).
 */
import type { PlaybackKind, SegmentStart } from './speechPlayer.js';

export interface GameSubtitleOptions {
  /** The UI mod's origin (loopback), or empty when there is none. Read at each line (the world can change). */
  baseUrl: () => string | undefined;
  fetcher?: typeof fetch;
  now?: () => number;
  /** Same words within this time are one line. */
  dedupMs?: number;
}

const MAX_CHARS = 400;

/** One line into the game's chat (the UI mod's `/bot_chat`). Resolves whether the mod took it; never throws. */
export async function postGameChatLine(baseUrl: string | undefined, text: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS);
  if (!baseUrl || !line) return false;
  try {
    const response = await fetcher(`${baseUrl}/bot_chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: line }),
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch { return false; }
}

export function createGameSubtitle(options: GameSubtitleOptions): (kind: PlaybackKind, start: SegmentStart) => void {
  const now = options.now ?? Date.now;
  const dedupMs = options.dedupMs ?? 5_000;
  const recent = new Map<string, number>();
  return (kind, start) => {
    if (kind === 'backchannel' || start.kind === 'filler') return;
    const text = start.text.replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS);
    if (!text) return;
    const at = now();
    for (const [key, when] of recent) if (at - when >= dedupMs) recent.delete(key);
    if (recent.has(text)) return;
    recent.set(text, at);
    const base = options.baseUrl();
    if (!base) return;
    void (options.fetcher ?? fetch)(`${base}/bot_chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: text }),
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined);
  };
}
