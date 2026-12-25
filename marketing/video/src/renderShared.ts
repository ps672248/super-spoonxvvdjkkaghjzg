import path from 'node:path';
import { existsSync, appendFileSync } from 'node:fs';
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import {
  BGM_CORPORATE_FILE,
  BGM_FILE,
  BGM_INSTA_TRENDING_FILE,
  BGM_MOTIVATION_FILE,
  OUTRO_FILE,
  QUIZ_BGM_FILE,
  REVEAL_FILE,
  TICK_FILE,
} from './audio';
import { ensureProceduralSfx } from './sfxSynth';
import type { UploadMetadata } from './metadata';
import { setYouTubeThumbnail, uploadYouTubeShort } from './publishYouTube';
import { stageToCloudinary, uploadInstagramReel } from './publishInstagram';

export const OUTPUT_DIR = path.join(process.cwd(), 'output');
export const PUBLIC_DIR = path.join(process.cwd(), 'public');
export const PUBLISH = String(process.env.PUBLISH ?? '').trim().toLowerCase() === 'true';

/**
 * Use local Chrome/Edge if already installed so local renders don't have to
 * download 113MB+ chrome-headless-shell on every fresh setup. Returns undefined
 * in CI (or when none found) so Remotion falls back to its own headless shell.
 */
export function resolveBrowserExecutable(): string | undefined {
  if (process.env.REMOTION_BROWSER_EXECUTABLE) return process.env.REMOTION_BROWSER_EXECUTABLE;
  if (process.env.CI) return undefined;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find((p) => existsSync(p));
}

/** Audio is optional — only pass the has* flags true if the file was actually added to public/. */
export function audioFlags() {
  const sfx = ensureProceduralSfx(PUBLIC_DIR);
  return {
    hasQuizBgm: existsSync(path.join(PUBLIC_DIR, QUIZ_BGM_FILE)),
    hasNewsBgm: existsSync(path.join(PUBLIC_DIR, BGM_FILE)),
    hasInstaTrendingBgm: existsSync(path.join(PUBLIC_DIR, BGM_INSTA_TRENDING_FILE)),
    hasMotivationBgm: existsSync(path.join(PUBLIC_DIR, BGM_MOTIVATION_FILE)),
    hasCorporateBgm: existsSync(path.join(PUBLIC_DIR, BGM_CORPORATE_FILE)),
    hasTick: existsSync(path.join(PUBLIC_DIR, TICK_FILE)),
    hasReveal: existsSync(path.join(PUBLIC_DIR, REVEAL_FILE)),
    hasOutro: existsSync(path.join(PUBLIC_DIR, OUTRO_FILE)),
    hasSfx: sfx.hasHookBoom && sfx.hasWhoosh && sfx.hasDing && sfx.hasPop && sfx.hasPhoneBuzz && sfx.hasAlertBlip,
  };
}

export async function renderComposition(bundleLocation: string, compositionId: string, inputProps: Record<string, unknown>, outFile: string): Promise<string> {
  const browserExecutable = resolveBrowserExecutable();
  const composition = await selectComposition({ serveUrl: bundleLocation, id: compositionId, inputProps, browserExecutable });
  let lastPercent = -1;
  await renderMedia({
    composition,
    serveUrl: bundleLocation,
    codec: 'h264',
    colorSpace: 'bt709',
    outputLocation: outFile,
    inputProps,
    browserExecutable,
    onProgress: ({ progress }) => {
      const percent = Math.round(progress * 100);
      if (percent !== lastPercent) {
        lastPercent = percent;
        if (percent % 5 === 0 || percent === 100) {
          console.log(`[video] Rendering ${compositionId}: ${percent}%`);
        }
      }
    },
  });
  console.log(`[video] Rendered: ${outFile}`);
  return outFile;
}

/**
 * Renders a single frame of the composition as a JPEG cover/thumbnail image —
 * used as the YouTube custom thumbnail and the Instagram Reel cover so the
 * feed/grid shows the designed headline card instead of a random video frame.
 * Best-effort: returns undefined on failure (a missing cover must never block
 * the video itself from publishing).
 */
export async function renderCoverStill(
  bundleLocation: string, compositionId: string, inputProps: Record<string, unknown>, frame: number, outFile: string,
): Promise<string | undefined> {
  try {
    const browserExecutable = resolveBrowserExecutable();
    const thumbCompId =
      compositionId === 'NewsRecapLandscape'
        ? 'NewsThumbnailLandscape'
        : compositionId === 'NewsRecap'
        ? 'NewsThumbnailReel'
        : compositionId;

    let composition;
    try {
      composition = await selectComposition({ serveUrl: bundleLocation, id: thumbCompId, inputProps, browserExecutable });
    } catch {
      composition = await selectComposition({ serveUrl: bundleLocation, id: compositionId, inputProps, browserExecutable });
    }

    await renderStill({
      composition,
      serveUrl: bundleLocation,
      output: outFile,
      frame: Math.min(frame, composition.durationInFrames - 1),
      inputProps,
      browserExecutable,
      imageFormat: 'jpeg',
      jpegQuality: 92, // High clarity, well under YouTube 2MB cap
    });
    console.log(`[video] High-CTR Cover still rendered: ${outFile}`);
    return outFile;
  } catch (e) {
    console.warn('[video] Cover still render failed (continuing without a custom cover):', e);
    return undefined;
  }
}

export type PublishResult = {
  youtubeUrl?: string;
  youtubeShortUrl?: string;
  youtubeLongFormUrl?: string;
  instagramUrl?: string;
  instagramStagedVideoUrl?: string;
};

/** Uploads to both platforms independently — one failing doesn't block the other,
 * and never throws (a bad upload shouldn't fail the whole render run). Returns
 * whatever links were obtained so callers can surface/persist them.
 * `coverPath`, when given, becomes the YouTube custom thumbnail and the
 * Instagram Reel cover — both best-effort on top of an already-successful upload. */
export async function publish(
  filePath: string,
  meta: UploadMetadata,
  coverPath?: string,
  /** Overrides the shared PUBLISH env gate. The meme bucket has its own switch
   * (MEME_PUBLISH) and must not depend on the quiz/news reels' PUBLISH being on
   * — or off. Omit to keep the default behaviour. */
  gate: boolean = PUBLISH,
  format: 'reel' | 'landscape' = 'reel',
  instaFilePath?: string,
  /** Per-platform switches; both default on. Marketing reels pass
   * { youtube: false } — app-promo Shorts earned ~0 views and dragged the
   * channel down, so they go to Instagram only. */
  platforms: PublishPlatforms = {},
): Promise<PublishResult> {
  if (!gate) {
    console.log(`[video] PUBLISH not set — leaving ${path.basename(filePath)} as a local/artifact file only.`);
    return {};
  }

  const links: PublishResult = {};
  const toYouTube = platforms.youtube !== false;
  const toInstagram = platforms.instagram !== false;

  if (!toYouTube) console.log(`[video] YouTube disabled for ${path.basename(filePath)} — skipping upload.`);
  if (toYouTube) try {
    const id = await uploadYouTubeShort(filePath, meta.youtube);
    if (format === 'landscape') {
      links.youtubeUrl = `https://youtube.com/watch?v=${id}`;
      links.youtubeLongFormUrl = links.youtubeUrl;
      console.log(`[video] ✓ YouTube Long-Form Video: ${links.youtubeUrl}`);
    } else {
      links.youtubeUrl = `https://youtube.com/shorts/${id}`;
      links.youtubeShortUrl = links.youtubeUrl;
      console.log(`[video] ✓ YouTube Shorts: ${links.youtubeUrl}`);
    }
    if (coverPath) {
      // Separate try/catch inside setYouTubeThumbnail — a thumbnail rejection
      // (e.g. channel not phone-verified for custom thumbnails) must not mark
      // the whole upload failed; the video is already live at this point.
      await setYouTubeThumbnail(id, coverPath);
    }
  } catch (e) {
    console.error(`[video] ✗ YouTube upload failed for ${path.basename(filePath)}:`, e);
  }

  // Instagram Reels: Path 2 (Staged on Cloudinary for 1-tap mobile share with real trending song)
  // or Path 1 (Auto-published via API with embedded audio unless explicitly disabled with IG_AUTO_PUBLISH=false)
  if (format === 'reel' && toInstagram) {
    const uploadPath = (instaFilePath && existsSync(instaFilePath)) ? instaFilePath : filePath;
    const shouldAutoPublish = process.env.IG_AUTO_PUBLISH !== 'false';

    if (shouldAutoPublish) {
      try {
        const url = await uploadInstagramReel(uploadPath, meta.instagram.caption, coverPath);
        links.instagramUrl = url;
        console.log(`[video] ✓ Instagram Reel auto-published: ${url}`);
      } catch (e) {
        console.error(`[video] ✗ Instagram auto-publish failed for ${path.basename(uploadPath)}:`, e);
      }
    } else {
      // Path 2: Stage to Cloudinary so admin can download and post directly with Instagram's #1 trending audio
      try {
        console.log(`[video] Staging Instagram Single-Frame Reel to Cloudinary (Path 2: ready for trending audio selection)...`);
        const staged = await stageToCloudinary(uploadPath, 'video');
        links.instagramStagedVideoUrl = staged.url;
        console.log(`[video] ✓ Instagram Reel staged on Cloudinary: ${staged.url}`);
        console.log(`[video] 📱 Action: Open video on phone -> Share to Reels -> Audio -> Select #1 Trending Song -> Paste caption -> Share!`);
      } catch (e) {
        console.warn(`[video] Cloudinary staging for Instagram reel failed:`, e);
      }
    }
  } else {
    console.log(`[video] Skipping Instagram upload for landscape (16:9) format.`);
  }

  return links;
}

/**
 * Lets blog-bot.yml / video-bot.yml skip their "upload rendered video as
 * workflow artifact" step when every requested platform actually succeeded —
 * the artifact is only meant as a recovery copy for a failed upload, not a
 * permanent backup of every successful post.
 *
 * Only ever appends "true", never "false": a single job step can render+
 * publish multiple videos (blog-bot.yml spawns one renderNewsRecap.ts child
 * per article), each writing to the same $GITHUB_OUTPUT file independently.
 * GitHub Actions resolves an output to whichever matching line appears last,
 * so if a later, fully-successful video wrote "false" it would silently mask
 * an earlier sibling's real failure. Writing only "true" on failure — and
 * leaving the output unset otherwise — means any failure anywhere in the job
 * step wins, regardless of write order.
 */
export type PublishPlatforms = { youtube?: boolean; instagram?: boolean };

export function flagUploadFailureForCI(
  links: PublishResult,
  gate: boolean = PUBLISH,
  platforms: PublishPlatforms = {},
): void {
  const youtubeOk = platforms.youtube === false || !!links.youtubeUrl;
  const instagramOk = platforms.instagram === false || !!links.instagramUrl || !!links.instagramStagedVideoUrl;
  if (gate && youtubeOk && instagramOk) return; // every enabled platform succeeded — nothing to flag
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) appendFileSync(outputFile, 'upload_failed=true\n');
}
