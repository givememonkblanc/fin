import { useId } from "react";

import { FIN_THEMES, type FinThemeId } from "../theme";

export type FinMood = "happy" | "working" | "approval" | "takeover" | "celebrate";

interface FinMascotProps {
  mood?: FinMood;
  theme?: FinThemeId;
  size?: number;
  animate?: boolean;
  className?: string;
}

/**
 * Fin's redesigned soft-3D aurora baby manta ray mascot.
 * Combines Pickle & Naver Bird's refined mouthless jelly-eye minimalism
 * with a luminous translucent aurora glassmorphic manta silhouette.
 */
export function FinMascot({
  mood = "happy",
  theme = "ocean",
  size = 56,
  animate = true,
  className = "",
}: FinMascotProps) {
  const uid = useId().replace(/:/g, "");
  const t = FIN_THEMES[theme];

  const mainGrad = `fin-aurora-${uid}`;
  const coreRadial = `fin-core-${uid}`;
  const sheenGrad = `fin-sheen-${uid}`;
  const blurFilter = `fin-blur-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`fin-mascot ${animate ? `fin-anim-${mood}` : ""} ${className}`}
      role="img"
      aria-label={`Fin (${theme}, ${mood})`}
    >
      <defs>
        <linearGradient id={mainGrad} x1="16" y1="22" x2="106" y2="96" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={t.gradStart} />
          <stop offset="52%" stopColor={t.gradMid} />
          <stop offset="100%" stopColor={t.gradEnd} />
        </linearGradient>
        <radialGradient id={coreRadial} cx="50%" cy="56%" r="48%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.92" />
          <stop offset="55%" stopColor={t.gradStart} stopOpacity="0.42" />
          <stop offset="100%" stopColor={t.coreGlow} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={sheenGrad} x1="60" y1="24" x2="60" y2="66" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
        <filter id={blurFilter} x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="4.5" />
        </filter>
      </defs>

      {/* Soft ambient aura beneath mascot */}
      <ellipse
        cx="60"
        cy="104"
        rx="24"
        ry="5.5"
        fill={t.coreGlow}
        opacity="0.18"
        filter={`url(#${blurFilter})`}
      />

      <g className="fin-mascot-body">
        {/* Soft curved baby manta tail */}
        <path
          d="M65 86 C76 92, 89 95, 95 87 C98 83, 93 80, 89 83 C84 87, 77 85, 69 80 Z"
          fill={t.gradEnd}
          opacity="0.88"
        />

        {/* Chubby, ultra-smooth organic baby manta silhouette (soft plush/glass contour) */}
        <path
          d="M60 26
             C74 26, 84 35, 95 40
             C108 46, 114 54, 110 64
             C106 73, 94 74, 84 80
             C76 85, 71 94, 60 94
             C49 94, 44 85, 36 80
             C26 74, 14 73, 10 64
             C6 54, 12 46, 25 40
             C36 35, 46 26, 60 26 Z"
          fill={`url(#${mainGrad})`}
        />

        {/* Cute rounded cephalic ears/fins */}
        <path
          d="M40 31 C35 20, 42 15, 49 21 C51 23, 52 27, 50 30 Z"
          fill={t.gradStart}
        />
        <path
          d="M80 31 C85 20, 78 15, 71 21 C69 23, 68 27, 70 30 Z"
          fill={t.gradMid}
        />

        {/* Luminous soft-3D translucent aurora inner glow (Naver Bird / Glass feel) */}
        <ellipse cx="60" cy="61" rx="34" ry="26" fill={`url(#${coreRadial})`} />

        {/* Glossy 3D top rim highlight */}
        <path
          d="M27 46 C38 39, 48 32, 60 32 C72 32, 82 39, 93 46 C82 43, 72 40, 60 40 C48 40, 38 43, 27 46 Z"
          fill={`url(#${sheenGrad})`}
        />

        {/* Crisp glass outer rim stroke */}
        <path
          d="M60 26.8
             C74 26.8, 84 35.5, 95 40.5
             C107.2 46.2, 113 54, 109.2 63.6
             C105.5 72.2, 93.8 73.4, 83.8 79.4
             C76 84.3, 70.8 93.2, 60 93.2
             C49.2 93.2, 44 84.3, 36.2 79.4
             C26.2 73.4, 14.5 72.2, 10.8 63.6
             C7 54, 12.8 46.2, 25 40.5
             C36 35.5, 46 26.8, 60 26.8 Z"
          stroke={t.rimHighlight}
          strokeWidth="1.6"
          opacity="0.7"
        />

        {/* Signature mouthless vertical jelly eyes (Pickle & Naver Bird aesthetic!) */}
        {mood === "celebrate" ? (
          <>
            <path
              d="M44 61 Q49 53 54 61"
              stroke="#0F172A"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
            <path
              d="M66 61 Q71 53 76 61"
              stroke="#0F172A"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
          </>
        ) : mood === "takeover" ? (
          <>
            <g className="fin-eye">
              <ellipse cx="49" cy="59" rx="5.2" ry="8.4" fill="#111827" />
              <circle cx="51" cy="54.2" r="2.2" fill="#FFFFFF" />
            </g>
            <path
              d="M66 59 Q71 52.5 76 59"
              stroke="#111827"
              strokeWidth="4"
              strokeLinecap="round"
            />
          </>
        ) : mood === "working" ? (
          <>
            <g className="fin-eye">
              <ellipse cx="51" cy="57.5" rx="4.9" ry="7.8" fill="#111827" />
              <circle cx="52.8" cy="53.2" r="2" fill="#FFFFFF" />
            </g>
            <g className="fin-eye">
              <ellipse cx="73" cy="57.5" rx="4.9" ry="7.8" fill="#111827" />
              <circle cx="74.8" cy="53.2" r="2" fill="#FFFFFF" />
            </g>
          </>
        ) : mood === "approval" ? (
          <>
            <g className="fin-eye">
              <ellipse cx="49" cy="59" rx="5.5" ry="9" fill="#111827" />
              <circle cx="51.2" cy="53.8" r="2.4" fill="#FFFFFF" />
            </g>
            <g className="fin-eye">
              <ellipse cx="71" cy="59" rx="5.5" ry="9" fill="#111827" />
              <circle cx="73.2" cy="53.8" r="2.4" fill="#FFFFFF" />
            </g>
          </>
        ) : (
          <>
            <g className="fin-eye">
              <ellipse cx="49" cy="59" rx="5.2" ry="8.6" fill="#111827" />
              <circle cx="51" cy="54" r="2.2" fill="#FFFFFF" />
            </g>
            <g className="fin-eye">
              <ellipse cx="71" cy="59" rx="5.2" ry="8.6" fill="#111827" />
              <circle cx="73" cy="54" r="2.2" fill="#FFFFFF" />
            </g>
          </>
        )}

        {/* Minimal status indicator dot (only when actively needed) */}
        {mood === "approval" && (
          <circle cx="96" cy="28" r="7.5" fill="#F59E0B" stroke="#FFFFFF" strokeWidth="2.4" />
        )}
        {mood === "working" && (
          <g opacity="0.9">
            <circle cx="94" cy="27" r="3" fill={t.gradStart} />
            <circle cx="102" cy="21" r="4.4" fill={t.accent} />
          </g>
        )}
        {mood === "takeover" && (
          <circle cx="96" cy="28" r="7.5" fill="#10B981" stroke="#FFFFFF" strokeWidth="2.4" />
        )}
      </g>
    </svg>
  );
}
