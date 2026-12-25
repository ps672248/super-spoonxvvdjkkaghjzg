import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { fontFamily } from './Brand';
import { AnimatedCharacter, type CharacterId } from './AnimatedCharacter';
import { BORDER, GOLD, INK, MUTED, PANEL, WHITE } from './theme';

/**
 * "Selection ka Formula" — the prep-stack frame that plays right before the
 * CTA outro on govt / engineering YouTube news reels.
 *
 * Partners come pre-matched from the article doc (`videoPartners`, written by
 * the private repo's Blog Bot from website/lib/partners.ts). Aspirant Arcade is
 * always the last, highlighted row: the frame positions it next to the big
 * platforms as the free daily-practice layer, not as a competitor to them.
 *
 * Shorts links aren't clickable, so each partner row shows its referral CODE.
 * The footer is the on-screen disclosure; the YouTube description repeats the
 * links + full disclosure line.
 */
export type PrepPartner = {
  id?: string;
  name: string;
  code: string;
  frameLine: string;
};

const ICON: Record<string, string> = { testbook: '📝', knowledgegate: '📚' };

export const PREP_STACK_SECONDS_2 = 3;
export const PREP_STACK_SECONDS_3 = 3.5;

const Row: React.FC<{
  icon: string;
  name: string;
  line: string;
  sub?: string;
  /** Referral code — rendered as the row's hero coupon chip. */
  code?: string;
  delay: number;
  highlight?: boolean;
}> = ({ icon, name, line, sub, code, delay, highlight }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame: frame - delay, fps, config: { damping: 14, mass: 0.7 } });
  // Coupon pops in just after its row lands, overshooting slightly, then
  // breathes so the eye keeps returning to it for the rest of the frame.
  const chipPop = spring({ frame: frame - delay - 8, fps, config: { damping: 9, mass: 0.6 } });
  const chipPulse = 1 + 0.035 * Math.sin(Math.max(0, frame - delay - 20) / 5);
  return (
    <div
      style={{
        opacity: enter,
        transform: `translateX(${interpolate(enter, [0, 1], [80, 0])}px)`,
        display: 'flex',
        alignItems: 'center',
        gap: 28,
        background: highlight ? GOLD : PANEL,
        border: `3px solid ${highlight ? GOLD : BORDER}`,
        borderRadius: 32,
        padding: '38px 40px',
        boxShadow: highlight ? `0 0 60px ${GOLD}55` : 'none',
      }}
    >
      <div style={{ fontSize: 84, lineHeight: 1 }}>{icon}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
        <div style={{ fontFamily, fontSize: 44, fontWeight: 900, letterSpacing: 1, color: highlight ? INK : GOLD }}>
          {name.toUpperCase()}
          {highlight ? ' ★' : ''}
        </div>
        <div style={{ fontFamily, fontSize: code ? 36 : 44, fontWeight: 800, color: highlight ? INK : WHITE, lineHeight: 1.2 }}>{line}</div>
        {code ? (
          <div
            style={{
              alignSelf: 'flex-start',
              marginTop: 10,
              display: 'flex',
              alignItems: 'center',
              gap: 18,
              background: `${GOLD}1F`,
              border: `4px dashed ${GOLD}`,
              borderRadius: 18,
              padding: '10px 26px',
              transform: `scale(${chipPop * chipPulse})`,
              transformOrigin: 'left center',
              boxShadow: `0 0 36px ${GOLD}44`,
            }}
          >
            <span style={{ fontFamily, fontSize: 28, fontWeight: 900, letterSpacing: 2, color: GOLD }}>REFERRAL CODE</span>
            <span style={{ fontFamily, fontSize: 58, fontWeight: 900, letterSpacing: 4, color: WHITE }}>{code}</span>
          </div>
        ) : sub ? (
          <div style={{ fontFamily, fontSize: 34, fontWeight: 700, color: highlight ? INK : MUTED, opacity: highlight ? 0.85 : 1 }}>
            {sub}
          </div>
        ) : null}
      </div>
    </div>
  );
};

export const PrepStackFrame: React.FC<{
  partners: PrepPartner[];
  character?: CharacterId | 'none';
  speaking?: boolean;
  cadence?: number[] | null;
}> = ({ partners, character = 'arjun', speaking = false, cadence }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const titleIn = spring({ frame, fps, config: { damping: 12 } });
  const footerOpacity = interpolate(frame, [18, 28], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const fadeOut = interpolate(frame, [durationInFrames - 5, durationInFrames - 1], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const STAGGER = 9; // ~0.3s between rows
  return (
    <AbsoluteFill style={{ background: INK, opacity: fadeOut }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(circle at 50% 30%, ${GOLD}22 0%, transparent 60%)`,
        }}
      />
      <div
        style={{
          position: 'absolute',
          top: 110,
          bottom: 520,
          left: 56,
          right: 56,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 34,
        }}
      >
        <div
          style={{
            fontFamily,
            fontSize: 78,
            fontWeight: 900,
            color: WHITE,
            textAlign: 'center',
            marginBottom: 18,
            transform: `scale(${0.8 + titleIn * 0.2})`,
            opacity: titleIn,
          }}
        >
          🎯 Selection ka <span style={{ color: GOLD }}>Formula</span>
        </div>
        {partners.length ? (
          <div
            style={{
              fontFamily,
              fontSize: 36,
              fontWeight: 800,
              color: GOLD,
              textAlign: 'center',
              marginTop: -22,
              marginBottom: 6,
              opacity: titleIn,
            }}
          >
            💸 Max discount ke liye ye referral codes use karo 👇
          </div>
        ) : null}

        {partners.map((p, i) => (
          <Row
            key={p.id || p.name}
            icon={ICON[p.id || ''] || '📘'}
            name={p.name}
            line={p.frameLine}
            code={p.code}
            delay={6 + i * STAGGER}
          />
        ))}
        <Row
          icon="🎮"
          name="Aspirant Arcade"
          line="Roz practice, bilkul free"
          sub="Games, battles & interview simulator"
          delay={6 + partners.length * STAGGER}
          highlight
        />

        <div
          style={{
            fontFamily,
            fontSize: 30,
            fontWeight: 600,
            color: MUTED,
            textAlign: 'center',
            marginTop: 8,
            opacity: footerOpacity,
          }}
        >
          Code lagao sign-up pe · links description mein · Partner
        </div>
      </div>

      {character !== 'none' ? (
        <div style={{ position: 'absolute', bottom: 40, left: 0, right: 0, display: 'flex', justifyContent: 'center' }}>
          <AnimatedCharacter
            character={character}
            mood="explaining"
            speaking={speaking}
            cadence={cadence ?? undefined}
            size={440}
          />
        </div>
      ) : null}
    </AbsoluteFill>
  );
};
