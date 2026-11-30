/** What the nearest walks of one walk to a group did (kept across its legs): the ways walked, their seconds (ms) and metres, the replans at their end, whether the search said at last that none is nearer. */
export interface NearestWalk { walks: number; ms: number; metres: number; replans: number; nomore: boolean; /** The search was asked once more after a bad answer from a body that had walked meanwhile (the next bad answer ends the walk). */ reasked: boolean; walking: boolean; since: number; from: { x: number; z: number } | null }
export const newNearestWalk = (): NearestWalk => ({ walks: 0, ms: 0, metres: 0, replans: 0, nomore: false, reasked: false, walking: false, since: 0, from: null });
/** Closes the way being walked (at its end, or at the end of the walk): its seconds and metres are counted. */
export function closeNearestWalk(state: NearestWalk, bot: any, now = Date.now()): void {
  if (!state.walking) return;
  state.walking = false;
  state.ms += Math.max(0, now - state.since);
  const here = bot?.entity?.position;
  if (here && state.from) state.metres += Math.hypot(here.x - state.from.x, here.z - state.from.z);
}
