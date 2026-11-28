/** Pure packet/diagnostic and closed hand input values. Owned runtime (or isolated probe) owns writes and timing. */
type Cell = { x: number; y: number; z: number };
export type BedBurstPacket = { stage: 'unsneak' | 'look' | 'place' | 'use'; name: 'player_input' | 'look' | 'block_place'; data: Record<string, any> };
export type BedBurstSend = BedBurstPacket & { tick: number; position: Cell; yaw: number; pitch: number; written: boolean };
export type BedBurstEvidence = {
  sent: BedBurstSend[]; blockUpdates: Array<{ tick: number; cell: Cell; name: string; halves: { foot: Cell; head: Cell } | null }>;
  samples: Array<{ tick: number; foot: string | null; head: string | null }>;
  useTick: number | null; detonationTick: number | null; previousDetonationTick: number | null;
  placeSeen: boolean; orientationMatches: boolean | null; orientationMismatch: boolean;
  awaitingPosition: boolean; reach: number | null; dragonOverlap: string | null;
  failure?: string; observationInterrupted?: string; completedTick?: number; useToDetonationTicks?: number | null;
  placeToUseTicks?: number | null; detonationToBurstTicks?: number | null; classification?: ReturnType<typeof classifyBedBurst>;
};

/** Phase 2 (the approach flight) alone takes 3-30 s on the lab, phase 3 another 7-15 s before the head is in the window, and the perched dragon a further 3 s (20 s timed out 6 of 20 rows, 40 s 4 of 20). */
export const BED_BURST_MAX_SECONDS = 60;

/** Closed public hand input; no placement/target policy is encoded here. */
export function bedBurstProblem(hand: Record<string, any>): string | null {
  if (hand.rel === true) return 'bed_burst は絶対座標だけ（rel:true は使えない）';
  if (!Array.isArray(hand.at) || hand.at.length !== 2 || hand.at.some((p: any) => !p || Object.keys(p).some(k => !['x', 'y', 'z'].includes(k))
    || ![p.x, p.y, p.z].every(Number.isSafeInteger))) return 'at は絶対整数座標の [foot,head] 2セル';
  const [foot, head] = hand.at;
  if (foot.y !== head.y || Math.abs(foot.x - head.x) + Math.abs(foot.z - head.z) !== 1) return 'at は同じ高さで水平に隣接する foot,head';
  if (typeof hand.target !== 'string' || !/^#(?:0|[1-9][0-9]*)$/u.test(hand.target) || !Number.isSafeInteger(Number(hand.target.slice(1)))) return 'target は # と非負の safe integer ID';
  if (!Number.isInteger(hand.count) || hand.count < 1 || hand.count > 5) return 'count は1〜5の整数（同じ進入の上限）';
  if (!Number.isFinite(hand.seconds) || hand.seconds < 1 || hand.seconds > BED_BURST_MAX_SECONDS) return `seconds は1〜${BED_BURST_MAX_SECONDS}`;
  return null;
}

/** The hand `bed_reserve` (utils/primitives/bedReserve): how many explosions it may be asked for (the default is 5), and for how long (seconds, the default is 120). */
export const BED_RESERVE_DEFAULTS = { count: 5, seconds: 120 } as const;
export const BED_RESERVE_SECONDS = { least: 10, most: 150 } as const;
export const BED_RESERVE_COUNT_MAX = 10;

/**
 * Why a bed_burst stopped, in plain words for the head (11/28: the head read "新設黒曜石6/12" as "no obsidian" and let a chance go; words that carry their meaning only as a fraction,
 * an arrow or an internal name are not told to it). The closed word stays in the result's `code`.
 */
const STOP_WORDS: Readonly<Record<string, string>> = {
  landing_train_finished: '頼まれた数を撃ち終えた',
  landing_time_limit: '決められた秒数が来た',
  landing_window_ended: '竜が降りる場面が終わった（飛び立った、または進入が変わった）',
  landing_five_bed_limit: '1 回の降下で撃てる 5 個に達した',
  beds_exhausted: '持っているベッドを使い切った',
  landing_not_prepared_in_phase2: '竜が降りてくる間に、この配置を読んでいなかった',
  landing_target_changed: '竜の降りる先の地面が変わった',
  landing_layout_unobserved: 'この降下で読んだ配置と、頼まれた配置が合わなかった',
  landing_stand_changed: '立ち位置から動いてしまった',
  landing_hazard: '竜の息や火の玉などが体に届く状態だった',
  landing_stand_under_wings: '降りてくる竜の翼が立ち位置にかかる',
  landing_stand_in_dragon: '竜の頭や首が立ち位置にかかる',
  landing_footing_not_durable: '足元が黒曜石か岩盤ではなかった',
  landing_fire_or_unloaded_neighbour: '足元の近くに火があるか、まだ読み込まれていないマスがあった',
  reflex_or_shield_owns_body: '体の反射か盾が体を動かしていた',
  bed_not_in_hand: 'ベッドを手に持てなかった',
  landing_previous_blast_unconfirmed: '前の爆発が確かめられなかった',
  landing_previous_health_unconfirmed: '前の爆発で竜の体力が減ったことを確かめられなかった',
  landing_burst_unconfirmed: '爆発が確かめられなかった',
  landing_use_not_sent: 'ベッドを使う操作を送れなかった',
  landing_health_unobserved: '竜の体力が読めなかった',
  landing_computation_budget: '安全の計算が時間内に終わらなかった',
  landing_prediction_missing: '竜の動きの予測が足りなかった',
  life_or_world_changed: '死亡や世界の切り替えがあった',
  cancelled: '取り消された',
  not_this_landing: '指定の竜が降りる進入ではなかった',
};
export function bedBurstStopWords(code: string): string {
  return STOP_WORDS[code] ?? (code.startsWith('packet_write_failed') ? '通信の書き込みに失敗した' : `理由の語 ${code}`);
}

export function emptyBedBurst(previousDetonationTick: number | null): BedBurstEvidence {
  return { sent: [], blockUpdates: [], samples: [], useTick: null, detonationTick: null, previousDetonationTick,
    placeSeen: false, orientationMatches: null, orientationMismatch: false, awaitingPosition: false, reach: null, dragonOverlap: null };
}

/** minecraft-data pc/1.21.11: use_item_on is named block_place by this protocol library.
 * `down` reference in the place hand = foot below, clicked UP (direction 1), centre of top face.
 * Each click has a distinct prediction sequence; the probe allocates them above every observed write. */
export function bedBurstPackets(foot: Cell, head: Cell, yaw: number, pitch: number, onGround: boolean, sequence: number): BedBurstPacket[] {
  if (![...Object.values(foot), ...Object.values(head)].every(Number.isInteger)
    || head.y !== foot.y || Math.abs(head.x - foot.x) + Math.abs(head.z - foot.z) !== 1
    || !Number.isFinite(yaw) || !Number.isFinite(pitch) || Math.abs(pitch) > Math.PI / 2
    || !Number.isInteger(sequence) || sequence < 1 || sequence >= 0x7fffffff) throw new Error('invalid_bed_burst');
  const click = (location: Cell, cursorY: number, seq: number) => ({ hand: 0, location, direction: 1,
    cursorX: 0.5, cursorY, cursorZ: 0.5, insideBlock: false, worldBorderHit: false, sequence: seq });
  return [
    { stage: 'unsneak', name: 'player_input', data: { inputs: { forward: false, backward: false, left: false, right: false, jump: false, shift: false, sprint: false } } },
    { stage: 'look', name: 'look', data: { yaw: Math.fround(180 - yaw * 180 / Math.PI), pitch: Math.fround(-pitch * 180 / Math.PI),
      flags: { onGround, hasHorizontalCollision: false } } },
    { stage: 'place', name: 'block_place', data: click({ ...foot, y: foot.y - 1 }, 1, sequence) },
    // Click the FOOT's top surface. This still explodes at the pillow, and a wrong facing is observable.
    { stage: 'use', name: 'block_place', data: click({ ...foot }, 0.5625, sequence + 1) },
  ];
}

// A receipt tick is not a server tick: M2 reserves one tick beyond the server's
// ten-tick hurt cooldown. This is a minimum, never a deadline or a cadence slot.
export const LANDING_BLAST_GAP_TICKS = 11;
export function bedBurstDue(now: number, previousDetonationTick: number | null, minimumGap = 10): boolean {
  return Number.isInteger(now) && Number.isInteger(minimumGap) && minimumGap >= 10 && (previousDetonationTick === null
    || (Number.isInteger(previousDetonationTick) && now - previousDetonationTick >= minimumGap));
}

/** Server reach is eye -> closest point in the clicked block AABB, 4.5+1.0 in survival.
 * The probe additionally retains its existing, stricter centre-distance 4.5 m safety gate. */
export function bedBurstReach(feet: Cell, foot: Cell, eyeHeight = 1.62): number {
  const eye = { ...feet, y: feet.y + eyeHeight };
  const distance = (cell: Cell) => Math.hypot(...(['x', 'y', 'z'] as const).map(k => Math.max(cell[k] - eye[k], 0, eye[k] - cell[k] - 1)));
  return Math.max(distance({ ...foot, y: foot.y - 1 }), distance(foot));
}

export function classifyBedBurst(e: Pick<BedBurstEvidence, 'placeSeen' | 'orientationMatches' | 'orientationMismatch' | 'detonationTick' | 'awaitingPosition' | 'reach' | 'dragonOverlap' | 'failure'>) {
  const reasons: string[] = [];
  if (e.orientationMismatch) reasons.push('orientation_mismatch');
  if (e.reach !== null && e.reach > 5.5) reasons.push('out_of_reach');
  if (e.awaitingPosition && e.detonationTick === null) reasons.push('awaitingPositionFromClient_possible');
  if (e.dragonOverlap) reasons.push('dragon_overlap');
  if (e.failure) reasons.push(e.failure);
  const placed = e.placeSeen ? 'block_update_confirmed' : e.detonationTick !== null ? 'inferred_from_explosion' : 'unconfirmed';
  const used = e.detonationTick !== null ? 'explosion_confirmed' : 'unconfirmed';
  if (placed === 'unconfirmed') reasons.push('placement_unconfirmed');
  else if (used === 'unconfirmed') reasons.push('use_without_explosion');
  return { placed, used, orientation: e.orientationMismatch ? 'mismatch' : e.orientationMatches ? 'confirmed' : 'unobserved',
    reasons, causeCertainty: 'client_evidence_only; server awaitingPositionFromClient and rejection reason are not transmitted' };
}
