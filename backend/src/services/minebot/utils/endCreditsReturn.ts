/**
 * The end credits (11/29, run 28): through the End's exit portal the server sends `game_state_change` win_game and keeps the player in no
 * world until the client says it is done with the credits (`client_command` perform_respawn, what a player's Esc sends). Mineflayer 4.35
 * answers win_game with `{ action: 0 }`, a field the 1.21 packet does not have (it is `actionId`), so the server never heard it: the body
 * stood in no dimension after it killed the dragon and walked into the portal. This sends the packet the server reads, a moment after
 * the server's word (the client's own credits screen opens first; the server takes the answer at any time).
 */
export const CREDITS_SKIP_MS = 1_500;

interface CreditsBot {
  _client?: { on?(event: string, listener: (packet: any) => void): unknown; write?(name: string, params: Record<string, unknown>): unknown };
  supportFeature?(name: string): boolean;
}

export function installEndCreditsReturn(bot: CreditsBot, delayMs = CREDITS_SKIP_MS): void {
  try {
    bot._client?.on?.('game_state_change', (packet: any) => {
      if (!(packet?.reason === 4 || packet?.reason === 'win_game')) return;
      const timer = setTimeout(() => {
        try {
          const params = bot.supportFeature?.('respawnIsPayload') ? { payload: 0 } : { actionId: 0 };
          bot._client?.write?.('client_command', params);
        } catch { /* the connection is gone: nothing to skip */ }
      }, delayMs);
      (timer as { unref?: () => void }).unref?.();
    });
  } catch { /* a body without the packets */ }
}
