/* eslint-disable no-console */
/**
 * Renders + publishes a single NewsRecap reel for one article.
 *
 * Two entry points into the same logic:
 *   - renderOneRecap() — the reusable function, takes its input as a typed
 *     object. Used by renderPendingRecaps.ts, which queries Firestore for
 *     articles blog_bot.ts (in the private repo) marked videoStatus:'pending'
 *     and calls this in-process, once per article, no subprocess involved.
 *   - main() — CLI entry point for a single manual/scripted render, reading
 *     the same fields from env vars. Kept for local testing/debugging; not
 *     used by the scheduled path above.
 *
 * No Firestore access in this file itself — unlike render.ts (QuizCard), it
 * never reads FIREBASE_SERVICE_ACCOUNT. The caller already has the content.
 *
 * Env (main() / CLI form only):
 *   NEWS_RECAP_VERTICAL     engineering|entrance|govt|college|schooling
 *   NEWS_RECAP_HEADLINE     article title
 *   NEWS_RECAP_BEATS_JSON   JSON array of { label, text } (see NewsRecap.tsx Beat)
 *   NEWS_RECAP_META_JSON    optional JSON ArticleVideoMeta (Gemini-authored upload copy)
 *   NEWS_RECAP_TELEGRAM_JSON  optional JSON TelegramCta
 *   NEWS_RECAP_KIND         optional — 'strategy' picks the Telegram CTA over the full-story one
 *   NEWS_RECAP_PARTNERS_JSON optional JSON VideoPartner[] — prep-stack frame + YT description
 *   SARVAM_API_KEY          optional — Sarvam bulbul:v3 Hinglish narration (needs GEMINI_API_KEYS
 *                           too for the Hinglish rewrite; see src/hinglish.ts + src/tts.ts)
 *   PUBLISH                 'true' to upload to YouTube/Instagram after rendering (default: off)
 *   YT_CLIENT_SECRET / YT_UPLOAD_TOKEN / IG_BUSINESS_ACCOUNT_ID / IG_ACCESS_TOKEN /
 *   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET   only needed if PUBLISH=true — see render.ts / publishInstagram.ts
 */
import 'dotenv/config';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { bundle } from '@remotion/bundler';
import type { ArticleVideoMeta, Vertical } from './fetchContent';
import { resolveBeats, type Beat, type NewsNarration, type NewsRecapProps } from './NewsRecap';
import type { InstaFrameData, NewsRecapSingleFrameProps } from './NewsRecapSingleFrame';
import type { TelegramCta } from './Brand';
import { buildNewsMetadata, type UploadMetadata, type VideoPartner } from './metadata';
import { framePartners, prepStackLine as prepStackLineFor, reelPartners } from './prepStackPartners';
import { hinglishEnabled, toHinglish } from './hinglish';
import { synthesizeNarrationSet, type SpeakerRole } from './tts';
import { audioFlags, flagUploadFailureForCI, OUTPUT_DIR, PUBLIC_DIR, publish, renderComposition, renderCoverStill, type PublishResult } from './renderShared';
import { cleanupOldCloudinaryArtifacts } from './cloudinaryCleanup';
import { cadenceForClip } from './dynamicScript';

const SITE_URL = 'https://www.aspirant-arcade.xyz';

// Keep in sync with scripts/blog_bot.ts slugify() — the article doc id IS
// slugify(title), and NEWS_RECAP_HEADLINE is that exact title, so this
// reconstructs the article's URL without an extra env var.
function slugify(text: string): string {
  return text.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 80);
}

// Minimal inline Discord poster — marketing/video is its own deployable
// package (no dependency on website/lib), so this is a small duplicate of
// website/lib/discord.ts's embed builder rather than a cross-package import.
async function notifyDiscord(vertical: Vertical, meta: UploadMetadata, links: PublishResult, articleUrl: string): Promise<void> {
  const webhookUrl = process.env.DISCORD_WEBHOOK_NEWCONTENT;
  if (!webhookUrl || (!links.youtubeUrl && !links.instagramUrl && !links.instagramStagedVideoUrl)) return;

  const descriptionLines = meta.youtube.description.split('\n').slice(0, 3).join('\n');
  const fields: { name: string; value: string; inline?: boolean }[] = [{ name: 'Category', value: vertical, inline: true }];
  if (links.youtubeUrl) fields.push({ name: 'YouTube', value: links.youtubeUrl });
  if (links.instagramUrl) fields.push({ name: 'Instagram', value: links.instagramUrl });
  if (links.instagramStagedVideoUrl) {
    fields.push({
      name: '📱 Instagram Reel Ready (1-Tap Trending Audio)',
      value: `[Download Staged Reel MP4](${links.instagramStagedVideoUrl})\n**Action:** Share to Reels -> Audio -> Pick #1 Trending Song -> Paste Caption!`,
    });
  }
  fields.push({ name: 'Article', value: articleUrl });

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [{
          title: `📰 New video: ${meta.youtube.title}`,
          description: descriptionLines,
          color: 0x6366f1,
          fields,
          timestamp: new Date().toISOString(),
        }],
      }),
    });
    if (!res.ok) console.error(`[news-recap] Discord webhook post failed: ${res.status} ${await res.text()}`);
  } catch (e) {
    console.error('[news-recap] Discord webhook post error:', e);
  }
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[news-recap] Missing required env ${name}`);
    process.exit(1);
  }
  return v;
}

export type RenderOneRecapInput = {
  vertical: Vertical;
  headline: string;
  beats: Beat[];
  videoMeta?: ArticleVideoMeta;
  telegram?: TelegramCta;
  format?: 'reel' | 'landscape';
  /** 'strategy' picks the Telegram CTA over the full-story one — see spokenCta below. */
  kind?: string;
  instaFrame?: InstaFrameData;
  /** Partner platforms for the prep-stack frame + YouTube description (reel only). */
  partners?: VideoPartner[];
};

/** Renders, uploads (if PUBLISH=true), and returns the platform links. Throws
 * on a hard failure; publish() itself swallows per-platform upload errors so
 * one platform failing doesn't block the other — see PublishResult. */
export async function renderOneRecap(input: RenderOneRecapInput): Promise<PublishResult> {
  const { vertical, headline, beats, videoMeta, telegram, format = 'reel', kind } = input;
  // Prep-stack frame ("Selection ka Formula"): govt/engineering YouTube reels only.
  const partners = reelPartners(vertical, format, input.partners);
  const prepStackLine = prepStackLineFor(partners);
  console.log(`[news-recap] Vertical: ${vertical}. Format: ${format}. PUBLISH=${process.env.PUBLISH === 'true'}`);

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);

  const hookLine = videoMeta?.hookLine?.trim() || undefined;
  const articleUrl = `${SITE_URL}/blog/${slugify(headline)}`;
  const fullStoryLabel = `${SITE_URL.replace(/^https?:\/\/(www\.)?/, '')}/blog`;

  // ONE spoken CTA, never two. Telegram wins on strategy reels — the evergreen
  // ones people subscribe off — and the full-story line wins everywhere else,
  // where there's an article worth clicking through to today. Two CTAs inside a
  // two-second outro is noise.
  const isStrategy = kind === 'strategy';
  const spokenCta = telegram && isStrategy
    ? `Telegram par join karo — ${telegram.purpose || 'exam updates'}.`
    : 'Poori khabar ka link description mein hai.';

  // Narration must exist on disk before bundle() below copies public/ into the bundle.
  // Spoken lines only — on-screen text always stays English. With Sarvam TTS
  // active these become Hinglish: preferably the hinglishHeadline/hinglishBeats
  // piggybacked on the caller's video-content Gemini call (zero extra requests),
  // else one toHinglish() fallback call (per-line fallback to English).
  const resolved = resolveBeats(beats);
  const headlineSpeech = `${hookLine ? `${hookLine}. ` : ''}${headline}`;

  // The on-screen host decides the voice: Arjun (male) on news, Priya on
  // strategy. Before, no speaker was passed, so Arjun spoke in the default
  // female narrator voice.
  const character: 'arjun' | 'priya' = isStrategy ? 'priya' : 'arjun';
  const speaker: SpeakerRole = character;

  const spokenBeatLines: (string | null)[] = await Promise.all(
    resolved.map(async (beat, i) => {
      if (beat.noAudio || !beat.text?.trim()) return null;
      let line = beat.spokenText?.trim() || beat.text;
      if (!beat.spokenText && hinglishEnabled()) {
        if (videoMeta?.hinglishBeats?.[i]) {
          line = videoMeta.hinglishBeats[i]!;
        } else {
          const h = await toHinglish([line]);
          line = h[0] ?? line;
        }
      }
      return line;
    }),
  );

  // Spoken CTA over the outro. Sound-on is the default for a first Reels view,
  // and a spoken line converts where an on-screen pill gets skipped.
  // Headline, beats and CTA are voiced as ONE set so the whole video keeps a
  // single engine/voice even when Gemini quota runs out mid-render.
  const [nHeadline, ...rest] = await synthesizeNarrationSet(
    [
      { text: headlineSpeech, name: 'news-headline' },
      ...spokenBeatLines.map((line, i) => ({ text: line, name: `news-beat-${i}` })),
      { text: spokenCta, name: 'news-cta' },
      { text: prepStackLine, name: `news-prepstack-${partners.length}` },
    ],
    speaker,
  );
  const nBeats = rest.slice(0, spokenBeatLines.length);
  const nCta = rest[spokenBeatLines.length] ?? null;
  const nPrepStack = rest[spokenBeatLines.length + 1] ?? null;

  const narration: NewsNarration = {
    headline: nHeadline,
    beats: nBeats,
    headlineCadence: cadenceForClip(nHeadline, headlineSpeech, PUBLIC_DIR),
    beatCadences: nBeats.map((clip, i) => cadenceForClip(clip, spokenBeatLines[i] ?? null, PUBLIC_DIR)),
    cta: nCta,
    prepStack: nPrepStack,
    prepStackCadence: cadenceForClip(nPrepStack, prepStackLine, PUBLIC_DIR),
  };
  console.log(`[news-recap] Prep-stack frame: ${partners.length ? `${partners.map((p) => p.name).join(' + ')} + Aspirant Arcade (spoken:${!!nPrepStack})` : 'off'}`);
  const voices = [nHeadline, ...nBeats, nCta, nPrepStack].filter(Boolean).map((c) => c!.engine);
  console.log(`[news-recap] Narration (${speaker}, ${[...new Set(voices)].join('/') || 'silent'}) — headline:${!!nHeadline} beats:${nBeats.map((n) => !!n).join(',')}`);
  console.log(`[news-recap] Spoken CTA (${telegram && isStrategy ? 'telegram' : 'full-story'}): ${!!nCta}`);

  const compositionId = format === 'landscape' ? 'NewsRecapLandscape' : 'NewsRecap';
  console.log(`[news-recap] Bundling Remotion project for ${compositionId} (${format})...`);
  // audioFlags() also writes the procedural SFX into public/ — it must run
  // BEFORE bundle() copies public/, or a fresh checkout (every CI run) bundles
  // without them and the render 404s on audio/sfx/hook-boom.wav.
  const { hasNewsBgm, hasInstaTrendingBgm, hasMotivationBgm, hasCorporateBgm, hasOutro, hasSfx } = audioFlags();
  const bundleLocation = await bundle({ entryPoint: path.join(process.cwd(), 'src', 'index.ts') });
  console.log(`[news-recap] Audio available — newsBgm:${hasNewsBgm} instaBgm:${hasInstaTrendingBgm} outro:${hasOutro} sfx:${hasSfx}`);

  const normalizedKind =
    kind === 'strategy' || kind === 'experience' || kind === 'marketing' ? kind : 'news';

  console.log(`[news-recap] BGM mood: ${normalizedKind === 'strategy' || normalizedKind === 'experience' ? (hasMotivationBgm ? 'motivation' : 'motivation→bgm.mp3 fallback') : 'breaking_news'}`);
  const newsProps: NewsRecapProps = {
    vertical,
    headline,
    beats: resolved,
    hookLine,
    narration,
    format,
    videoKind: normalizedKind,
    // Same rule as dynamicScript.ts: evergreen strategy/experience videos get
    // the motivation bed, everything else the breaking-news bed. NewsRecap
    // falls back to bgm.mp3 if the mood track is missing.
    bgmMood: normalizedKind === 'strategy' || normalizedKind === 'experience' ? 'motivation' : 'breaking_news',
    character,
    hasBgm: hasNewsBgm,
    hasMotivationBgm,
    hasCorporateBgm,
    hasOutro,
    hasSfx,
    fullStoryLabel,
    telegram,
    duckOutroSting: !!nCta,
    partners: framePartners(partners),
  };
  const outFile = await renderComposition(
    bundleLocation,
    compositionId,
    newsProps,
    path.join(OUTPUT_DIR, `${today}-${vertical}-${slugify(headline)}.mp4`),
  );

  // For Instagram Reels (9:16): render high-retention 6-second single-frame video
  // with no voiceover narration and low-tone trending BGM.
  let outFileInsta: string | undefined;
  if (format === 'reel') {
    console.log(`[news-recap] Rendering 6s Single-Frame Reel for Instagram...`);
    const singleFrameProps: NewsRecapSingleFrameProps = {
      vertical,
      headline,
      hookLine,
      beats: resolved,
      instaFrame: input.instaFrame,
      hasBgm: hasNewsBgm,
      hasInstaTrendingBgm,
    };
    outFileInsta = await renderComposition(
      bundleLocation,
      'NewsRecapSingleFrame',
      singleFrameProps as unknown as Record<string, unknown>,
      path.join(OUTPUT_DIR, `${today}-${vertical}-${slugify(headline)}-insta.mp4`),
    );
  }

  // Cover/thumbnail: the headline card at 1.5s — entrance animation settled,
  // still inside the 2.5s headline section. Best-effort (undefined on failure).
  const coverPath = await renderCoverStill(
    bundleLocation, compositionId, newsProps, 45, outFile.replace(/\.mp4$/, '-cover.jpg'),
  );

  const meta = buildNewsMetadata(vertical, headline, resolved, videoMeta, articleUrl, format, partners);
  writeFileSync(outFile.replace(/\.mp4$/, '.meta.json'), JSON.stringify(meta, null, 2));
  const links = await publish(
    outFile,
    meta,
    coverPath,
    undefined,
    format === 'landscape' ? 'landscape' : 'reel',
    outFileInsta,
  );
  flagUploadFailureForCI(links);

  await notifyDiscord(vertical, meta, links, articleUrl);

  // Automatically remove staging reels and video artifacts older than 2 days
  await cleanupOldCloudinaryArtifacts(2);

  console.log('[news-recap] Done.');
  return links;
}

// ── CLI entry point — reads the same fields renderOneRecap() takes, from env
// vars, for a manual/scripted single render. Not used by the scheduled path
// (renderPendingRecaps.ts calls renderOneRecap() directly, in-process). ──────
async function main() {
  const vertical = requireEnv('NEWS_RECAP_VERTICAL') as Vertical;
  const headline = requireEnv('NEWS_RECAP_HEADLINE');
  const beats: Beat[] = JSON.parse(requireEnv('NEWS_RECAP_BEATS_JSON'));
  const videoMeta: ArticleVideoMeta | undefined = process.env.NEWS_RECAP_META_JSON
    ? JSON.parse(process.env.NEWS_RECAP_META_JSON)
    : undefined;
  const telegram: TelegramCta | undefined = process.env.NEWS_RECAP_TELEGRAM_JSON
    ? JSON.parse(process.env.NEWS_RECAP_TELEGRAM_JSON)
    : undefined;
  const instaFrame: InstaFrameData | undefined = process.env.NEWS_RECAP_INSTA_FRAME_JSON
    ? JSON.parse(process.env.NEWS_RECAP_INSTA_FRAME_JSON)
    : undefined;
  const kind = process.env.NEWS_RECAP_KIND;

  const partners: VideoPartner[] | undefined = process.env.NEWS_RECAP_PARTNERS_JSON
    ? JSON.parse(process.env.NEWS_RECAP_PARTNERS_JSON)
    : undefined;
  const links = await renderOneRecap({ vertical, headline, beats, videoMeta, telegram, kind, instaFrame, partners });

  // Parseable line for anything scripting this CLI form to pick the links
  // back up.
  console.log(`NEWS_RECAP_RESULT=${JSON.stringify(links)}`);
}

// Only run the CLI entry point when this file is executed directly (`tsx
// renderNewsRecap.ts`) — not when renderPendingRecaps.ts imports renderOneRecap.
if (process.argv[1] && process.argv[1].endsWith('renderNewsRecap.ts')) {
  main().catch((e) => {
    console.error('[news-recap] Fatal:', e);
    process.exit(1);
  });
}
