/**
 * Illustration des pages d'accès : papier découpé en couches violettes, traversé de plumes
 * (le motif du logo STELLA). Purement décorative.
 */
export default function AuthArt({ compact = false }: { compact?: boolean }) {
  return (
    <svg
      className="stella-auth-art"
      viewBox="0 0 620 720"
      preserveAspectRatio={compact ? 'xMidYMid slice' : 'xMinYMid slice'}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="sa-fond" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3b0a8f" />
          <stop offset="1" stopColor="#1c0b3d" />
        </linearGradient>
        <linearGradient id="sa-plume-a" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="#21006d" />
          <stop offset="0.55" stopColor="#6d28d9" />
          <stop offset="1" stopColor="#a978ff" />
        </linearGradient>
        <linearGradient id="sa-plume-b" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="#3b0a8f" />
          <stop offset="1" stopColor="#c9b2f5" />
        </linearGradient>
        <linearGradient id="sa-plume-c" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="#5b21b6" />
          <stop offset="1" stopColor="#e6dcfb" />
        </linearGradient>
        <filter id="sa-ombre" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="-10" dy="8" stdDeviation="10" floodColor="#1c0b3d" floodOpacity="0.35" />
        </filter>
        <filter id="sa-ombre-legere" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="-4" dy="5" stdDeviation="6" floodColor="#1c0b3d" floodOpacity="0.28" />
        </filter>
        {/* Plume : lame effilée, rachis central et barbes. Origine au pied de la plume. */}
        <g id="sa-plume">
          <path d="M0 0 C 34 -70 46 -190 6 -318 C -40 -200 -40 -80 0 0 Z" />
          <path d="M0 -4 C 6 -110 8 -210 5 -312" fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="2.2" strokeLinecap="round" />
          <g fill="none" stroke="rgba(255,255,255,0.22)" strokeWidth="1.4" strokeLinecap="round">
            <path d="M2 -60 C 16 -72 24 -78 30 -92" />
            <path d="M3 -100 C 18 -114 26 -122 32 -140" />
            <path d="M4 -145 C 18 -160 26 -170 30 -190" />
            <path d="M5 -195 C 16 -210 22 -222 24 -242" />
            <path d="M1 -80 C -12 -92 -20 -100 -26 -118" />
            <path d="M2 -125 C -12 -140 -20 -150 -26 -170" />
            <path d="M4 -175 C -8 -190 -16 -202 -20 -222" />
          </g>
        </g>
      </defs>

      <rect width="620" height="720" fill="url(#sa-fond)" />

      {/* Plumes du fond, sous les couches de papier */}
      <use href="#sa-plume" transform="translate(600 770) rotate(-34) scale(2)" fill="url(#sa-plume-a)" opacity="0.95" />
      <use href="#sa-plume" transform="translate(660 560) rotate(-66) scale(1.45)" fill="url(#sa-plume-b)" opacity="0.6" />

      {/* Couches de papier découpé, du plus sombre (fond) au plus clair (bord de la carte) */}
      <path filter="url(#sa-ombre)" fill="#5b21b6" d="M150 0 C 70 110 210 170 140 280 C 80 370 220 440 150 540 C 100 620 170 670 150 720 L 0 720 L 0 0 Z" />
      <use href="#sa-plume" transform="translate(300 760) rotate(-6) scale(1.35)" fill="url(#sa-plume-a)" filter="url(#sa-ombre-legere)" />
      <path filter="url(#sa-ombre)" fill="#7c3aed" d="M110 0 C 40 100 170 170 100 270 C 40 360 170 430 110 520 C 60 600 130 660 110 720 L 0 720 L 0 0 Z" />
      <use href="#sa-plume" transform="translate(190 640) rotate(22) scale(0.9)" fill="url(#sa-plume-b)" filter="url(#sa-ombre-legere)" />
      <path filter="url(#sa-ombre)" fill="#a78bfa" d="M78 0 C 20 90 130 160 70 255 C 20 340 130 410 80 500 C 40 580 100 650 80 720 L 0 720 L 0 0 Z" />
      <path filter="url(#sa-ombre)" fill="#ddd0fb" d="M48 0 C 0 80 90 150 40 240 C 0 320 90 390 50 480 C 20 560 70 640 50 720 L 0 720 L 0 0 Z" />
      <path filter="url(#sa-ombre-legere)" style={{ fill: 'var(--sa-carte, #ffffff)' }} d="M22 0 C -6 70 50 140 20 230 C -4 310 50 380 24 470 C 6 550 40 630 24 720 L 0 720 L 0 0 Z" />

      {/* Plumes au premier plan */}
      <use href="#sa-plume" transform="translate(470 735) rotate(-24) scale(1.6)" fill="url(#sa-plume-c)" filter="url(#sa-ombre)" />
      <use href="#sa-plume" transform="translate(680 150) rotate(-122) scale(1.25)" fill="url(#sa-plume-a)" filter="url(#sa-ombre)" />
      <use href="#sa-plume" transform="translate(560 430) rotate(-48) scale(0.85)" fill="url(#sa-plume-b)" filter="url(#sa-ombre-legere)" />
    </svg>
  );
}
