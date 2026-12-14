import { Pencil } from "lucide-react";

interface MuseAvatarProps {
  size?: number;
  preset?: string;
  onEditClick?: () => void;
  className?: string;
}

const PRESET_COLORS: Record<
  string,
  { sweater: string; sweaterShade: string; hair: string; bgLight: string }
> = {
  "muse-default": {
    sweater: "#4A7499",
    sweaterShade: "#355878",
    hair: "#5C2E1A",
    bgLight: "#EEF0F3",
  },
  "muse-terracotta": {
    sweater: "#9C5B49",
    sweaterShade: "#7A4334",
    hair: "#4A2518",
    bgLight: "#F4ECE9",
  },
  "muse-sage": {
    sweater: "#3E7B62",
    sweaterShade: "#2B5B47",
    hair: "#3B2820",
    bgLight: "#EAF2EE",
  },
  "muse-cobalt": {
    sweater: "#2935A8",
    sweaterShade: "#1C257D",
    hair: "#2E221D",
    bgLight: "#ECEEF8",
  },
};

export function MuseAvatar({
  size = 92,
  preset = "muse-default",
  onEditClick,
  className = "",
}: MuseAvatarProps) {
  const palette = PRESET_COLORS[preset] ?? PRESET_COLORS["muse-default"];

  return (
    <div
      className={`relative inline-flex items-center justify-center select-none shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      <div
        className="w-full h-full rounded-full overflow-hidden border border-black/[0.06] dark:border-white/[0.1] shadow-sm flex items-center justify-center bg-[#F1F2F4] dark:bg-[#2B2C30]"
      >
        <svg
          viewBox="0 0 120 120"
          width={size}
          height={size}
          aria-label="Muse Agent Avatar"
        >
          <defs>
            <radialGradient id={`bg-${preset}`} cx="50%" cy="38%" r="65%">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
              <stop offset="100%" stopColor={palette.bgLight} stopOpacity="1" />
            </radialGradient>
            <radialGradient id="skinGrad" cx="45%" cy="38%" r="58%">
              <stop offset="0%" stopColor="#FFE1CC" />
              <stop offset="70%" stopColor="#F5C3A6" />
              <stop offset="100%" stopColor="#E3A483" />
            </radialGradient>
            <linearGradient id={`sweater-${preset}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={palette.sweater} />
              <stop offset="100%" stopColor={palette.sweaterShade} />
            </linearGradient>
          </defs>

          {/* Soft Studio Backdrop */}
          <circle cx="60" cy="60" r="60" fill={`url(#bg-${preset})`} />

          {/* Shoulders / Sweater */}
          <path
            d="M24 120 C26 92, 42 84, 60 84 C78 84, 94 92, 96 120 Z"
            fill={`url(#sweater-${preset})`}
          />
          {/* Collar */}
          <path
            d="M46 86 Q60 95 74 86"
            fill="none"
            stroke="#FFFFFF"
            strokeOpacity="0.35"
            strokeWidth="3"
            strokeLinecap="round"
          />

          {/* Neck */}
          <rect x="52" y="74" width="16" height="14" rx="7" fill="#E9B090" />

          {/* Ears */}
          <circle cx="33" cy="56" r="6.5" fill="#EEB697" />
          <circle cx="87" cy="56" r="6.5" fill="#EEB697" />

          {/* Head (3D soft rounded character) */}
          <rect
            x="33"
            y="27"
            width="54"
            height="54"
            rx="26"
            fill="url(#skinGrad)"
          />

          {/* Subtle rosy cheeks */}
          <ellipse
            cx="43"
            cy="62"
            rx="6"
            ry="3.5"
            fill="#EE8B78"
            opacity="0.35"
          />
          <ellipse
            cx="77"
            cy="62"
            rx="6"
            ry="3.5"
            fill="#EE8B78"
            opacity="0.35"
          />

          {/* Tousled Hair */}
          <path
            d="M31 50 C29 29, 44 17, 62 18 C79 18, 91 29, 89 50 C85 38, 76 33, 66 34 C58 35, 49 39, 43 35 C37 38, 33 43, 31 50 Z"
            fill={palette.hair}
          />
          <path
            d="M47 21 C54 14, 68 14, 74 22 C66 20, 56 21, 47 21 Z"
            fill={palette.hair}
          />

          {/* Expressive Brows */}
          <path
            d="M42 47 Q48 44.5 53 47"
            fill="none"
            stroke={palette.hair}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <path
            d="M67 47 Q72 44.5 78 47"
            fill="none"
            stroke={palette.hair}
            strokeWidth="2.6"
            strokeLinecap="round"
          />

          {/* Eyes */}
          <circle cx="48" cy="55" r="4.3" fill="#1F2024" />
          <circle cx="72" cy="55" r="4.3" fill="#1F2024" />
          <circle cx="49.5" cy="53.5" r="1.4" fill="#FFFFFF" />
          <circle cx="73.5" cy="53.5" r="1.4" fill="#FFFFFF" />

          {/* Nose */}
          <ellipse cx="60" cy="60.5" rx="2.6" ry="1.8" fill="#DF9C7B" />

          {/* Confident Gentle Smile */}
          <path
            d="M53.5 68.5 Q60 72.5 66.5 68.5"
            fill="none"
            stroke="#9C573D"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      </div>

      {onEditClick && (
        <button
          type="button"
          onClick={onEditClick}
          title="Edit agent name or avatar in chat"
          className="absolute bottom-0 right-0 w-7 h-7 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-md flex items-center justify-center text-[var(--text-primary)] hover:scale-105 active:scale-95 transition"
        >
          <Pencil className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}
