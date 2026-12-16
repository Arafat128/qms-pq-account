import { useId } from "react";

export function Logo({ size = 36, spin = false }: { size?: number; spin?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg className={spin ? "logo spin" : "logo"} width={size} height={size} viewBox="0 0 48 48" aria-label="QMS Quantum Wallet">
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5eead4" />
          <stop offset=".5" stopColor="#38bdf8" />
          <stop offset="1" stopColor="#a78bfa" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="46" height="46" rx="14" fill="#0b1124" stroke={`url(#g${id})`} strokeOpacity=".55" />
      <g className="orbit" style={{ transformOrigin: "24px 24px" }}>
        <ellipse cx="24" cy="24" rx="15" ry="6.5" fill="none" stroke={`url(#g${id})`} strokeWidth="1.6" transform="rotate(-28 24 24)" opacity=".9" />
        <ellipse cx="24" cy="24" rx="15" ry="6.5" fill="none" stroke={`url(#g${id})`} strokeWidth="1.6" transform="rotate(32 24 24)" opacity=".55" />
        <circle cx="37.2" cy="17" r="2.2" fill="#5eead4" />
      </g>
      <circle cx="24" cy="24" r="6.2" fill="none" stroke={`url(#g${id})`} strokeWidth="2.6" />
      <path d="M27.6 27.6l4.4 4.4" stroke={`url(#g${id})`} strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}
