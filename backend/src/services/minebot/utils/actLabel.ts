/** One act step in a few words, for the result's lines and the UI mod's task tab ("dig (12,40,7)", "walk → (3,64,9)"). */
export interface StepLike {
  do?: string; to?: unknown; path?: unknown[]; at?: unknown; block?: string; item?: string; count?: number; target?: string | number;
  seconds?: number; n?: number; goals?: unknown[]; items?: Array<{ item?: string; count?: number }>;
}

const pos = (spec: unknown): string => {
  if (!spec || typeof spec !== 'object') return '';
  const p = spec as Record<string, number>;
  return 'x' in p ? `(${p.x},${p.y},${p.z})` : `(前${p.front ?? 0}・右${p.right ?? 0}・上${p.up ?? 0})`;
};

export function stepLabel(step: StepLike): string {
  const at = Array.isArray(step.at) ? step.at.map(pos).join(' ') : pos(step.at);
  switch (step.do) {
    case 'walk': return `walk → ${step.path?.length ? `${step.path.length}マスの道` : pos(step.to)}`;
    case 'go': return `go → ${step.goals?.length ? `${step.goals.length}か所のどれか` : pos(step.to)}`;
    case 'dig': case 'place': return `${step.do}${step.block ? ` ${step.block}` : ''} ${at}`.trim();
    case 'use': return `use ${step.item ?? '手の物'}${at ? ` ${at}` : ''}${step.target !== undefined ? ` → ${step.target}` : ''}`;
    case 'bed_burst': return `bed_burst ${step.target ?? ''} 最大${step.count ?? '?'}床 ${at}`.trim();
    case 'bed_reserve': return (step as { on?: boolean }).on === false ? 'bed_reserve 取り消し' : `bed_reserve 爆発${step.count ?? 5}回まで ${step.seconds ?? 120}秒`;
    case 'break_spawner': return `break_spawner ${at || '近くの銀魚のスポナー'}`.trim();
    case 'craft': return `craft ${step.item}×${step.count ?? 1}`;
    case 'attack': case 'shoot': return `${step.do} ${step.target ?? at}`;
    case 'fight': return `fight ${step.target ?? ''}${(step as { stance?: string }).stance === 'flee' ? ' 逃げ' : ''}`.trim();
    case 'wait': return `wait ${step.seconds ?? 1}秒`;
    case 'hunt': return `hunt ${step.target ?? ''}${step.count ? `×${step.count}` : ''}`.trim();
    case 'mine': return `mine ${step.block ?? ''}${step.count ? `×${step.count}` : ''} ${at}`.trim();
    case 'make': return `make ${step.item}×${step.count ?? 1}`;
    case 'tidy': return `tidy ${(step.items ?? []).map(entry => `${entry.item}${entry.count ? `:${entry.count}` : ''}`).join(',')}`.trim();
    case 'smelt': return `smelt ${(step.items ?? []).map(entry => `${entry.item}×${entry.count ?? '?'}`).join(' ')}${at ? ` ${at}` : ''}`.trim();
    case 'vertical': return `vertical ${(step as { dir?: string }).dir ?? '?'} ${(step as { shape?: string }).shape ?? '?'}${(step as { toward?: string }).toward ? ` ${(step as { toward?: string }).toward}` : ''} y=${(step as { toY?: number }).toY ?? '?'}`;
    case 'pillarUp': return `pillarUp ${step.n ?? 1}段 ${step.block ?? ''}`.trim();
    case 'obsidian': return `obsidian ${step.count ?? 1}個 ${at}`.trim();
    case 'portal': return `portal ${at} ${(step as { axis?: string }).axis ?? ''}`.trim();
    default: return `${step.do ?? '?'}${step.item ? ` ${step.item}` : ''}${at ? ` ${at}` : ''}`;
  }
}
