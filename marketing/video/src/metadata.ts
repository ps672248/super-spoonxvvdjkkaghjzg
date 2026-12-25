import type { ArticleVideoMeta, Vertical } from './fetchContent';
import type { Beat } from './NewsRecap';
import type { QuizVideoContent } from './quizContent';

/** The exam cycle viewers are searching for: from July on, people prep for
 * NEXT year's exams (Dec 2026 → #JEE2027). Was hardcoded 2026, so by late 2026
 * every upload carried last cycle's tags. */
export function examYear(now: Date = new Date()): number {
  return now.getUTCFullYear() + (now.getUTCMonth() >= 6 ? 1 : 0);
}

// Fixed per-vertical hashtag sets — deterministic, not Gemini-generated per upload,
// so tagging doesn't drift into spam-looking territory run over run. `{Y}` is
// filled with examYear(). Exported so analyticsReport.ts can match them (any
// year) as a legacy fallback when a video predates VERTICAL_MARKER.
export const VERTICAL_HASHTAG_TEMPLATES: Record<Vertical, string[]> = {
  engineering: ['#GATE{Y}', '#PSU', '#GATEexam', '#PSUjobs'],
  entrance: ['#JEE{Y}', '#NEET{Y}', '#CUET', '#BITSAT'],
  govt: ['#SSC{Y}', '#IBPS', '#SSCCGL', '#GovtJobs'],
  college: ['#BCA', '#MCA', '#MBBS', '#NursingExam'],
  schooling: ['#CBSE', '#Class10', '#Class12', '#Boards{Y}'],
};

export function verticalHashtags(vertical: Vertical, year: number = examYear()): string[] {
  return VERTICAL_HASHTAG_TEMPLATES[vertical].map((t) => t.replace('{Y}', String(year)));
}

/**
 * Vertical markers — the reliable way analyticsReport.ts attributes a video to
 * its vertical. Hashtags alone weren't enough: the Gemini-written news copy
 * (most uploads) never included them, so ~90% of videos reported as "unknown".
 * Same rules as FORMAT_MARKER: literals written by our own code, never by a
 * model, and on EVERY description/caption via markers().
 */
export const VERTICAL_MARKER: Record<Vertical, string> = {
  engineering: '#AAengineering',
  entrance: '#AAentrance',
  govt: '#AAgovt',
  college: '#AAcollege',
  schooling: '#AAschooling',
};

const VERTICAL_KEYWORDS: Record<Vertical, string[]> = {
  engineering: ['gate exam', 'psu recruitment', 'engineering jobs india'],
  entrance: ['jee main', 'neet', 'cuet', 'bitsat'],
  govt: ['ssc cgl', 'ibps po', 'sbi po', 'govt job preparation'],
  college: ['bca', 'mca', 'mbbs', 'nursing exam'],
  schooling: ['cbse class 10', 'cbse class 12', 'board exam preparation'],
};

const BRAND_HASHTAGS = ['#AspirantArcade', '#FreeMCQ', '#ExamPrep'];
const BRAND_KEYWORDS = ['aspirant arcade', 'free mcq practice', 'exam prep app'];

/**
 * Format markers — how analyticsReport.ts tells a quiz reel from a news recap
 * from a meme. It already reverse-matches VERTICAL_HASHTAGS against descriptions
 * to attribute a vertical; without these it can't split by format at all.
 *
 * Deliberately written as literals by our own code and NEVER sourced from a
 * Gemini/model response — one hallucinated marker and per-format attribution
 * silently rots with no error anywhere. Checked: none of these three shares a
 * substring with any VERTICAL_HASHTAG_TEMPLATES entry or VERTICAL_MARKER, so
 * adding them can't confuse detectVertical().
 */
export const FORMAT_MARKER = {
  quiz: '#AAquiz',
  news: '#AAnews',
  meme: '#AAmeme',
} as const;

const WEBSITE_URL = 'https://aspirant-arcade.xyz';
const TELEGRAM_URL = 'https://t.me/+k3ITt2cgZKM4N2Y1';
const YOUTUBE_URL= 'https://www.youtube.com/@aspirant-arcade'
const INSTAGRAM_URL='https://www.instagram.com/aspirant_arcade783?igsh=Znprem83Njd1OHhn'

/** Fixed brand pitch — deliberately identical on every upload so repeat viewers
 * start recognizing it (a Gemini-varied pitch would defeat the point). Feature
 * claims mirror the website's own copy (website/app/page.tsx + FaqSection.tsx);
 * if those features change, update both places. */
const BRAND_LINES = [
  '🎯 Aspirant Arcade — free gamified exam prep for GATE, PSU, JEE, NEET, SSC & boards. No login, no ads.',
  '📵 Focus Mode (Android): catches you on Reels/Shorts and makes you clear a few MCQs before you keep scrolling.',
  '⚔️ Challenge Mode: live multiplayer lobbies for up to 10 friends — share a code, duel in real time.',
];

/** Brand pitch + link block appended to every YouTube description and Instagram
 * caption, right after the (Gemini or deterministic) copy and before the hashtags.
 *
 * `platform` only changes the full-story line: Instagram strips links, so a bare
 * URL there isn't tappable and the bio link is the only route — saying so is the
 * difference between a CTA that works and one that just looks like it does. */
function linkBlock(blogUrl?: string, platform: 'youtube' | 'instagram' = 'youtube'): string {
  return [
    ...BRAND_LINES,
    ...(blogUrl ? [`📰 Full story: ${blogUrl}${platform === 'instagram' ? ' (link in bio)' : ''}`] : []),
    `📲 App + free practice: ${WEBSITE_URL}`,
    `💬 Telegram: ${TELEGRAM_URL}`,
    `📸 Instagram: ${INSTAGRAM_URL}`,
    `▶️ YouTube: ${YOUTUBE_URL}`,
  ].join('\n');
}

// Fallback hook pool — used on-screen (and in the title) only when the Gemini
// quiz-content call failed. Kept per-vertical so a GATE line never fronts an SSC reel.
const QUIZ_HOOKS: Record<Vertical, string[]> = {
  engineering: ['Only 1% of GATE aspirants get this', 'PSU exam level — 10 seconds ⏱️', 'GATE toppers hesitate on this one'],
  entrance: ['This one line decides your NEET rank', 'JEE aspirants keep getting this wrong', '90% of CUET takers miss this'],
  govt: ['SSC toppers solve this in 10 seconds', 'Bank PO level — can you keep up?', 'This question filters the SSC merit list'],
  college: ['Every BCA student gets this wrong', 'Semester exam classic — still tricky', 'MBBS-level recall check in 10 seconds'],
  schooling: ['Class 12 boards ask this every year', 'NCERT line 90% of students skip', 'Board exam trap question — careful'],
};

// Rotating title openers — one fixed "Can you solve this?" every day reads as spam
// to both viewers and search. Picked deterministically off the date so re-renders
// of the same day keep the same title.
const TITLE_FORMULAS = [
  'Can you solve this?',
  'Only 1% get this right —',
  '10 seconds. One question.',
  'Toppers answer this instantly:',
  'This one filters the merit list:',
];

export function quizFallbackHook(vertical: Vertical): string {
  const pool = QUIZ_HOOKS[vertical];
  return pool[new Date().getDate() % pool.length];
}

function hashtags(vertical: Vertical, extra: string[] = []): string[] {
  return [...new Set([...verticalHashtags(vertical), ...extra, ...BRAND_HASHTAGS])].slice(0, 8);
}

/** Vertical + format markers, appended to every description and caption. */
function markers(vertical: Vertical, format: keyof typeof FORMAT_MARKER): string {
  return `${VERTICAL_MARKER[vertical]} ${FORMAT_MARKER[format]}`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export type UploadMetadata = {
  youtube: { title: string; description: string; tags: string[] };
  instagram: { caption: string };
};

/** Prefers the Gemini quiz copy (src/quizContent.ts) when available; deterministic fallback otherwise. */
export function buildQuizMetadata(vertical: Vertical, question: string, gemini?: QuizVideoContent | null): UploadMetadata {
  const tags = hashtags(vertical);

  if (gemini?.youtubeTitle && gemini?.instagramCaption) {
    const igHashtags = (gemini.instagramHashtags?.length ? gemini.instagramHashtags : tags).slice(0, 5);
    return {
      youtube: {
        title: truncate(gemini.youtubeTitle, 95),
        description: `${gemini.youtubeDescription || question}\n\n${linkBlock()}\n\n${tags.join(' ')} ${markers(vertical, 'quiz')}\n#Shorts`,
        tags: gemini.youtubeTags?.length ? gemini.youtubeTags : [...VERTICAL_KEYWORDS[vertical], ...BRAND_KEYWORDS],
      },
      instagram: { caption: `${gemini.instagramCaption}\n\n${linkBlock()}\n\n${igHashtags.join(' ')} ${markers(vertical, 'quiz')}` },
    };
  }

  const hook = TITLE_FORMULAS[new Date().getDate() % TITLE_FORMULAS.length];
  const title = `${hook} ${truncate(question, 95 - hook.length - 1)}`;
  const description = [
    question,
    '',
    'Comment your answer 👇',
    '',
    linkBlock(),
    '',
    `${tags.join(' ')} ${markers(vertical, 'quiz')}`,
  ].join('\n');

  return {
    youtube: {
      title,
      description: `${description}\n#Shorts`, // hints YouTube's Shorts classifier alongside the 9:16/<=3min signal
      tags: [...VERTICAL_KEYWORDS[vertical], ...BRAND_KEYWORDS, 'mcq', 'quiz', 'exam preparation'],
    },
    instagram: { caption: `${title}\n\n${linkBlock()}\n\n${tags.join(' ')} ${markers(vertical, 'quiz')}` },
  };
}

/** Prefers Gemini's own news-specific upload copy (scripts/blog_bot.ts VIDEO_META_INSTRUCTION)
 * when the article has it; falls back to the fixed deterministic metadata below otherwise
 * (e.g. articles generated before this field existed, or where Gemini omitted it).
 * `blogUrl` (derived from the headline slug by renderNewsRecap.ts) lands in the link block. */
/** Partner platform as stored on the article doc (`videoPartners`) by the
 *  private repo's Blog Bot — links/codes live in website/lib/partners.ts there. */
export type VideoPartner = { id?: string; name: string; code: string; frameLine: string; url: string };

const PARTNER_DISCLOSURE = 'Partner links — we may earn a referral reward, at no extra cost to you.';

/** YouTube-only block under the brand links. Instagram captions never get it. */
function partnerBlock(partners?: VideoPartner[]): string {
  if (!partners?.length) return '';
  const lines = partners.map((p) => `• ${p.name} — ${p.frameLine} · referral code ${p.code}: ${p.url}`);
  return `\n\n🎯 Selection ka Formula (partner links):\n💸 Max discount ke liye ye referral codes use karo:\n${lines.join('\n')}\n${PARTNER_DISCLOSURE}`;
}

export function buildNewsMetadata(
  vertical: Vertical,
  headline: string,
  beats: Beat[],
  geminiMeta?: ArticleVideoMeta,
  blogUrl?: string,
  format: 'reel' | 'landscape' = 'reel',
  partners?: VideoPartner[],
): UploadMetadata {
  const isLandscape = format === 'landscape';
  const partnerText = isLandscape ? '' : partnerBlock(partners);

  // Compute chapter timestamps for landscape long-form
  let chaptersText = '';
  if (isLandscape && beats.length > 0) {
    let currentSec = 3; // headline duration
    const lines = ['📌 Chapters:', '0:00 Introduction & Headline'];
    beats.forEach((b) => {
      const min = Math.floor(currentSec / 60);
      const sec = Math.floor(currentSec % 60).toString().padStart(2, '0');
      lines.push(`${min}:${sec} ${b.label}: ${b.text.slice(0, 30)}`);
      currentSec += 4; // average beat duration
    });
    chaptersText = `\n\n${lines.join('\n')}`;
  }

  if (geminiMeta?.youtubeTitle && geminiMeta?.instagramCaption) {
    const igHashtags = (geminiMeta.instagramHashtags?.length ? geminiMeta.instagramHashtags : hashtags(vertical)).slice(0, 5);
    const ytDesc = `${geminiMeta.youtubeDescription || headline}${chaptersText}\n\n${linkBlock(blogUrl)}${partnerText}\n\n${hashtags(vertical, ['#ExamNews']).join(' ')} ${markers(vertical, 'news')}${isLandscape ? '' : '\n#Shorts'}`;
    return {
      youtube: {
        title: truncate(geminiMeta.youtubeTitle, 95),
        description: ytDesc,
        tags: geminiMeta.youtubeTags?.length ? geminiMeta.youtubeTags : [...VERTICAL_KEYWORDS[vertical], ...BRAND_KEYWORDS],
      },
      instagram: { caption: `${geminiMeta.instagramCaption}\n\n📌 Save this reel so you don't miss the deadline!\n\n${linkBlock(blogUrl, 'instagram')}\n\n${igHashtags.join(' ')} ${markers(vertical, 'news')}` },
    };
  }

  const tags = hashtags(vertical, ['#ExamNews']);
  const title = truncate(headline, 95);
  const beatLines = beats.map((b) => `• ${b.label}: ${b.text}`).join('\n');
  const description = [
    headline,
    '',
    beatLines,
    chaptersText,
    '',
    `${linkBlock(blogUrl)}${partnerText}`,
    '',
    `${tags.join(' ')} ${markers(vertical, 'news')}`,
  ].filter(Boolean).join('\n');

  return {
    youtube: {
      title,
      description: `${description}${isLandscape ? '' : '\n#Shorts'}`,
      tags: [...VERTICAL_KEYWORDS[vertical], ...BRAND_KEYWORDS, 'exam news', 'recruitment notification'],
    },
    instagram: { caption: `${title}\n\n📌 Save this reel to prepare later!\n\n${beatLines}\n\n${linkBlock(blogUrl, 'instagram')}\n\n${tags.join(' ')} ${markers(vertical, 'news')}` },
  };
}

/**
 * Meme reels carry no Gemini-authored upload copy — the joke and the concept are
 * both inside the image, so the caption's whole job is search/discovery plus the
 * link block. Deterministic on purpose.
 *
 * `topic` is the source question, used only to derive searchable text; it is
 * deliberately NOT quoted verbatim in the title, because the meme has already
 * reframed it and repeating the raw question reads like a mismatched caption.
 */
export function buildMemeMetadata(vertical: Vertical, template: string, topic: string): UploadMetadata {
  const tags = hashtags(vertical, ['#Memes', '#ExamMemes']);
  const subject = truncate(topic.replace(/\s+/g, ' ').trim(), 70);
  const title = truncate(`${VERTICAL_TITLE_HINT[vertical]} memes that actually teach you something 😭`, 95);

  const description = [
    `If you know, you know. Today's one: ${subject}`,
    '',
    'Practice the real thing free on Aspirant Arcade 👇',
    '',
    linkBlock(),
    '',
    `${tags.join(' ')} ${markers(vertical, 'meme')}`,
  ].join('\n');

  return {
    youtube: {
      title,
      description: `${description}\n#Shorts`,
      tags: [...VERTICAL_KEYWORDS[vertical], ...BRAND_KEYWORDS, 'exam memes', 'study memes', 'indian exam memes', template.toLowerCase()],
    },
    instagram: {
      caption: `If you know, you know 😭\n${subject}\n\n${linkBlock()}\n\n${tags.slice(0, 5).join(' ')} ${markers(vertical, 'meme')}`,
    },
  };
}

/** Short, meme-caption-friendly name for the audience — not the formal VERTICAL_LABEL. */
const VERTICAL_TITLE_HINT: Record<Vertical, string> = {
  engineering: 'GATE/PSU aspirant',
  entrance: 'JEE/NEET aspirant',
  govt: 'SSC aspirant',
  college: 'College exam',
  schooling: 'Board exam',
};
