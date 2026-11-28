import { cloudsToAvoid, cloudZoneAtCell, type CloudZone } from './dragonDanger.js';

/**
 * The dragon's breath, as a walking route search keeps out of it (the End only), shared by `go` and by every hand that walks with `walkMovements` (pickup, use, getNear, furnace...).
 * The zones the search keeps out of sit on the movements (`__cloudZones`), so that a walk that is under way can change them and have the way drawn again without new movements.
 */
const KEY = '__cloudZones';

export const cloudZonesOf = (movements: any): CloudZone[] | undefined => (movements && Array.isArray(movements[KEY]) ? movements[KEY] : undefined);
export const setCloudZones = (movements: any, zones: CloudZone[]): void => { if (movements) movements[KEY] = zones; };

/** The rule for a movements that has no rule of its own: a move into a cloud's cell is no move. */
export function installCloudRule(movements: any, bot: any): void {
  if (!movements || movements.__cloudRule) return;
  movements.__cloudRule = true;
  setCloudZones(movements, cloudsToAvoid(bot));
  const getNeighbors = movements.getNeighbors.bind(movements);
  movements.getNeighbors = (node: any) => {
    const moves = getNeighbors(node) as any[];
    const zones = cloudZonesOf(movements);
    return zones?.length ? moves.filter(move => !cloudZoneAtCell(zones, move.x, move.y, move.z)) : moves;
  };
}

/** The same cloud as drawn: a lying one is where it was, a fireball's landing moves a little as the ball is read again. */
export const sameCloudZone = (a: CloudZone, b: CloudZone): boolean => Math.hypot(a.centre.x - b.centre.x, a.centre.z - b.centre.z) <= 3 && Math.abs(a.centre.y - b.centre.y) <= 3;

const CHECK_GAP_MS = 250;
const REDRAW_GAP_MS = 1000;

/**
 * For a walk that is under way: a look every quarter second (the walk's own watch calls it) for a cloud that was not there when the way was drawn. A cloud on the part of the way still
 * ahead has the way drawn again with it (the movements are set again: the goal stays, the search is not asked every tick). A cloud off the way is only written into the movements for the
 * next drawing. Returns true when the way was set to be drawn again.
 */
export function cloudWatcher(bot: any, route: () => any[]): () => boolean {
  let checkedAt = 0, redrawnAt = 0;
  return () => {
    const now = Date.now();
    if (now - checkedAt < CHECK_GAP_MS) return false;
    checkedAt = now;
    const movements = bot.pathfinder?.movements;
    const drawn = cloudZonesOf(movements);
    const position = bot.entity?.position;
    if (!drawn || !position) return false;
    const current = cloudsToAvoid(bot, now);
    const fresh = current.filter(zone => !drawn.some(old => sameCloudZone(old, zone)));
    if (!fresh.length) { if (current.length !== drawn.length) setCloudZones(movements, current); return false; }
    const nodes = route();
    let nearest = 0, best = Infinity;
    nodes.forEach((node, i) => { const d = Math.hypot(node.x - position.x, node.y - position.y, node.z - position.z); if (d < best) { best = d; nearest = i; } });
    const ahead = nodes.slice(nearest).some(node => cloudZoneAtCell(fresh, Math.floor(node.x), Math.floor(node.y), Math.floor(node.z)));
    if (!ahead) { setCloudZones(movements, current); return false; }
    if (now - redrawnAt < REDRAW_GAP_MS) return false;
    redrawnAt = now;
    setCloudZones(movements, current);
    try { bot.pathfinder.setMovements(movements); } catch { return false; }
    return true;
  };
}
