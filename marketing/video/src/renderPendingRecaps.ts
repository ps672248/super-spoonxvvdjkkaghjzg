/* eslint-disable no-console */
/**
 * Scheduled entry point for automatic NewsRecap videos, replacing the old
 * spawnSync call blog_bot.ts (private repo) used to make directly into this
 * package when both lived in one repo. That local-subprocess call can't cross
 * a repo boundary, so the two sides are now decoupled: blog_bot.ts persists
 * the video content onto the article's Firestore doc instead of piping it
 * over env vars, and this script discovers + renders whatever's pending —
 * triggered by a payload-less workflow_dispatch from a tiny same-repo
 * workflow in the private repo (workflow_run on "Blog Bot" completing), not
 * told which article by the dispatch itself.
 *
 * Self-healing by construction: a render that fails partway leaves the
 * article's videoStatus at 'pending', so the next trigger just picks it back
 * up. No retry-count bookkeeping — matches how video_fallback.ts's own catch-up
 * scan already tolerates partial failure (missing videoLinks = try again).
 *
 * Firestore contract this depends on (written by blog_bot.ts, private repo):
 *   videoStatus   'pending' | 'video_ready' — this script only picks up 'pending'
 *   videoBeats    Beat[] — required, articles without it never got a video
 *   videoMeta     ArticleVideoMeta — optional
 *   videoTelegram TelegramCta — optional, this exam's Telegram CTA if it has one
 *   videoPartners VideoPartner[] — optional, partner platforms for the reel's
 *                 prep-stack frame + YouTube description (govt/engineering only)
 *   videoKind     string — optional, 'strategy' picks the Telegram CTA over the
 *                 full-story one (see renderNewsRecap.ts's spokenCta)
 *
 * On success, writes back: videoStatus: 'video_ready', videoLinks: {...}.
 * On failure: leaves videoStatus untouched (stays 'pending'), logs, continues
 * to the next candidate — one bad render never blocks the rest of the run.
 *
 * Env:
 *   FIREBASE_SERVICE_ACCOUNT   required
 *   RECAP_TARGET_DATE          override target publishDate (YYYY-MM-DD), default today (UTC)
 *   PUBLISH                    'true' to upload to YouTube/Instagram (default: off — see render-news-recap.yml)
 *   SARVAM_API_KEY / GEMINI_API_KEYS   optional, Hinglish narration
 *   YT_CLIENT_SECRET / YT_UPLOAD_TOKEN / IG_BUSINESS_ACCOUNT_ID / IG_ACCESS_TOKEN /
 *   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET   required if PUBLISH=true
 */
import 'dotenv/config';
import { getFirebaseApp } from './firebaseAdmin';
import type { ArticleVideoMeta, Vertical } from './fetchContent';
import type { Beat } from './NewsRecap';
import type { InstaFrameData } from './NewsRecapSingleFrame';
import type { TelegramCta } from './Brand';
import type { VideoPartner } from './metadata';
import { renderOneRecap } from './renderNewsRecap';
import { cleanupOldCloudinaryArtifacts } from './cloudinaryCleanup';

/** Off by default — see the format choice in main(). */
const LONG_FORM_ENABLED = process.env.NEWS_RECAP_LONG_FORM === 'true';

const ARTICLES_COLLECTION = 'articles';
const TARGET_DATE = process.env.RECAP_TARGET_DATE || new Date().toISOString().slice(0, 10);

// Mirrors scripts/blog_bot.ts's mappings — keep in sync.
const CATEGORY_TO_VERTICAL: Record<string, Vertical> = {
  psu: 'engineering',
  entrance: 'entrance',
  govt: 'govt',
  college: 'college',
  boards: 'schooling',
  schooling: 'schooling',
  engineering: 'engineering',
};

// Maps the 5 strictly typed notifyCategory values to their corresponding video verticals.
const NOTIFY_CATEGORY_TO_VERTICAL: Record<string, Vertical> = {
  psu: 'engineering',
  govt: 'govt',
  entrance: 'entrance',
  college: 'college',
  schooling: 'schooling',
};

interface PendingArticleDoc {
  title: string;
  category?: string;
  notifyCategory?: string;
  relatedVertical?: Vertical;
  videoVertical?: Vertical;
  videoFormat?: 'reel' | 'landscape' | 'both';
  videoBeats?: Beat[];
  videoMeta?: ArticleVideoMeta;
  reelBeats?: Beat[];
  reelMeta?: ArticleVideoMeta;
  landscapeBeats?: Beat[];
  landscapeMeta?: ArticleVideoMeta;
  videoTelegram?: TelegramCta;
  videoKind?: string;
  instaFrame?: InstaFrameData;
  videoPartners?: VideoPartner[];
}

function resolveArticleVertical(doc: PendingArticleDoc): Vertical | undefined {
  if (doc.videoVertical) return doc.videoVertical;
  if (doc.relatedVertical) return doc.relatedVertical;
  if (doc.notifyCategory && NOTIFY_CATEGORY_TO_VERTICAL[doc.notifyCategory]) {
    return NOTIFY_CATEGORY_TO_VERTICAL[doc.notifyCategory];
  }
  if (doc.category && CATEGORY_TO_VERTICAL[doc.category]) {
    return CATEGORY_TO_VERTICAL[doc.category];
  }
  return undefined;
}

function normalizeBeatRows(beats?: Beat[]): Beat[] | undefined {
  if (!Array.isArray(beats)) return beats;
  return beats.map((b) => {
    if (!b || !b.table || !Array.isArray(b.table.rows)) return b;
    const rawRows = b.table.rows as unknown[];
    return {
      ...b,
      table: {
        ...b.table,
        rows: rawRows.map((r) =>
          Array.isArray(r) ? (r as string[]) : (((r as { cells?: string[] })?.cells) ?? Object.values((r as object) || {}))
        ),
      },
    };
  });
}

async function main() {
  const db = getFirebaseApp().firestore();
  console.log(`[render-pending] Scanning articles/publishDate=${TARGET_DATE} videoStatus=pending...`);

  const snap = await db.collection(ARTICLES_COLLECTION)
    .where('publishDate', '==', TARGET_DATE)
    .where('videoStatus', '==', 'pending')
    .get();

  const candidates = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as PendingArticleDoc) }))
    .filter((a) => {
      const vertical = resolveArticleVertical(a);
      const hasBeats = (a.videoBeats && a.videoBeats.length > 0) || (a.reelBeats && a.reelBeats.length > 0) || (a.landscapeBeats && a.landscapeBeats.length > 0);
      return vertical && hasBeats;
    });

  console.log(`[render-pending] ${snap.size} pending doc(s), ${candidates.length} renderable.`);
  if (candidates.length === 0) {
    console.log('[render-pending] Nothing to do.');
    return;
  }

  let rendered = 0;
  for (const article of candidates) {
    const vertical = resolveArticleVertical(article)!;
    // Long-form (16:9) news recaps are switched off: they doubled the TTS calls
    // (burning Gemini quota mid-video) and added uploads nobody watched. Every
    // article — including ones Blog Bot already queued as 'both' — renders the
    // 9:16 reel only. NEWS_RECAP_LONG_FORM=true brings 'both'/'landscape' back.
    const requestedFormat = article.videoFormat || 'reel';
    const format: 'reel' | 'landscape' | 'both' = LONG_FORM_ENABLED ? requestedFormat : 'reel';
    console.log(`[render-pending] Rendering: articles/${article.id} ("${article.title.slice(0, 60)}") [format: ${format}${format !== requestedFormat ? `, requested ${requestedFormat}` : ''}]`);

    try {
      const videoLinks: Record<string, string> = {};

      if (format === 'both') {
        const reelBeats = normalizeBeatRows(article.reelBeats || article.videoBeats!)!;
        const reelMeta = article.reelMeta || article.videoMeta;
        const landscapeBeats = normalizeBeatRows(article.landscapeBeats || article.videoBeats!)!;
        const landscapeMeta = article.landscapeMeta || article.videoMeta;

        // 1. Render 9:16 Reel (Fast-Paced, 30-45s) for YouTube Shorts + Instagram Reels
        console.log(`  [render-pending] (1/2) Rendering 9:16 Reel (${reelBeats.length} beats)...`);
        const reelLinks = await renderOneRecap({
          vertical,
          headline: article.title,
          beats: reelBeats,
          videoMeta: reelMeta,
          telegram: article.videoTelegram,
          format: 'reel',
          kind: article.videoKind,
          instaFrame: article.instaFrame,
          partners: article.videoPartners,
        });
        if (reelLinks.youtubeUrl) {
          videoLinks.youtube = reelLinks.youtubeUrl;
          videoLinks.youtubeShort = reelLinks.youtubeUrl;
        }
        if (reelLinks.instagramUrl) videoLinks.instagram = reelLinks.instagramUrl;

        // 2. Render 16:9 Landscape (Detailed Long-Form) for YouTube Main Channel
        console.log(`  [render-pending] (2/2) Rendering 16:9 Landscape (${landscapeBeats.length} beats)...`);
        const landscapeLinks = await renderOneRecap({
          vertical,
          headline: article.title,
          beats: landscapeBeats,
          videoMeta: landscapeMeta,
          telegram: article.videoTelegram,
          format: 'landscape',
          kind: article.videoKind,
        });
        if (landscapeLinks.youtubeUrl) {
          videoLinks.youtubeLongForm = landscapeLinks.youtubeUrl;
          if (!videoLinks.youtube) videoLinks.youtube = landscapeLinks.youtubeUrl;
        }
      } else {
        // Render single format. Reel falls back to landscapeBeats only when an
        // article has nothing else (e.g. an old landscape-only admin script).
        const rawTargetBeats = format === 'landscape'
          ? article.landscapeBeats || article.videoBeats
          : article.reelBeats || article.videoBeats || article.landscapeBeats;
        const targetBeats = normalizeBeatRows(rawTargetBeats)!;
        const targetMeta = format === 'landscape'
          ? article.landscapeMeta || article.videoMeta
          : article.reelMeta || article.videoMeta || article.landscapeMeta;

        const links = await renderOneRecap({
          vertical,
          headline: article.title,
          beats: targetBeats,
          videoMeta: targetMeta,
          telegram: article.videoTelegram,
          format,
          kind: article.videoKind,
          instaFrame: article.instaFrame,
          partners: article.videoPartners,
        });
        if (links.youtubeUrl) {
          videoLinks.youtube = links.youtubeUrl;
          if (format === 'landscape') videoLinks.youtubeLongForm = links.youtubeUrl;
          else videoLinks.youtubeShort = links.youtubeUrl;
        }
        if (links.instagramUrl) videoLinks.instagram = links.instagramUrl;
      }

      await db.collection(ARTICLES_COLLECTION).doc(article.id).update({
        videoStatus: 'video_ready',
        ...(Object.keys(videoLinks).length > 0 ? { videoLinks } : {}),
      });
      console.log(`  [render-pending] Done — articles/${article.id} marked video_ready.`);
      rendered++;
    } catch (e) {
      console.error(`  [render-pending] Render failed for articles/${article.id}, left pending for next run: ${e}`);
    }
  }

  // Automatically remove staging reels and video artifacts older than 2 days
  await cleanupOldCloudinaryArtifacts(2);

  console.log(`[render-pending] Done. Rendered ${rendered}/${candidates.length}.`);
}

main().catch((e) => {
  console.error('[render-pending] Fatal:', e);
  process.exit(1);
});
