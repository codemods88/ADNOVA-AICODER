export function Logo({ size = 32 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      role="img"
      aria-label="AD NOVA AI CODER"
      style={{ borderRadius: size * 0.22 }}
    >
      <defs>
        <linearGradient id="adnova-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5ce1ff" />
          <stop offset="0.55" stopColor="#7b8cff" />
          <stop offset="1" stopColor="#c084fc" />
        </linearGradient>
      </defs>
      <rect width="128" height="128" rx="28" fill="#080d1b" />
      <path
        d="M64 18 L104 44 L104 84 L64 110 L24 84 L24 44 Z"
        fill="none"
        stroke="url(#adnova-logo)"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <path
        d="M44 88 L64 38 L84 88"
        fill="none"
        stroke="url(#adnova-logo)"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M52 72 H76" stroke="#0a1020" strokeWidth="9" strokeLinecap="round" />
      <circle cx="97" cy="34" r="5" fill="#5ce1ff" />
      <circle cx="31" cy="94" r="4" fill="#c084fc" />
    </svg>
  )
}
