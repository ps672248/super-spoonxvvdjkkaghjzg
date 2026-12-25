import type { VideoPartner } from './metadata';

/**
 * Shared by the daily news reel (renderNewsRecap.ts) and the admin studio
 * render (renderAdminVideo.ts), so both gate and voice the prep-stack frame
 * the same way.
 *
 * Partners are pre-matched by exam on the article doc (`videoPartners`, from
 * the private repo's website/lib/partners.ts). This re-checks the vertical and
 * format so a stray doc field can't put a partner on an entrance / college /
 * schooling reel or on a long-form video.
 */
export function reelPartners(vertical: string, format: 'reel' | 'landscape', raw?: VideoPartner[] | null): VideoPartner[] {
  if (format !== 'reel' || (vertical !== 'govt' && vertical !== 'engineering')) return [];
  return (raw ?? []).filter((p) => p?.name && p?.code).slice(0, 2);
}

/** The one Hinglish line spoken over the frame; null when there's no frame. */
export function prepStackLine(partners: VideoPartner[]): string | null {
  if (!partners.length) return null;
  const hasKg = partners.some((p) => /knowledgegate/i.test(p.id || p.name));
  return hasKg
    ? 'Mocks ke liye Testbook, concepts ke liye KnowledgeGate — aur roz ki free practice ke liye Aspirant Arcade.'
    : 'Mocks ke liye Testbook, aur roz ki free practice — games aur interview simulator ke saath — Aspirant Arcade pe.';
}

/** Frame props only — the URL stays in the description, never on screen. */
export function framePartners(partners: VideoPartner[]) {
  return partners.map(({ id, name, code, frameLine }) => ({ id, name, code, frameLine }));
}
