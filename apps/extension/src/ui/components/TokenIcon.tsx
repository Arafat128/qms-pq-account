import { useId } from "react";

export type KnownTokenSymbol = "QMS" | "WQMS" | "USDC" | "USDT" | "ETH" | "WETH" | "BTC" | "WBTC" | "DAI";

const KNOWN_MAP: Record<string, KnownTokenSymbol> = {
  QMS: "QMS",
  WQMS: "WQMS",
  USDC: "USDC",
  USDT: "USDT",
  ETH: "ETH",
  WETH: "WETH",
  BTC: "BTC",
  WBTC: "WBTC",
  DAI: "DAI",
};

export function resolveKnownToken(symbol: string): KnownTokenSymbol | null {
  const key = symbol.trim().toUpperCase();
  return KNOWN_MAP[key] ?? null;
}

function hashHue(symbol: string): number {
  let h = 0;
  for (let i = 0; i < symbol.length; i++) h = (h * 31 + symbol.charCodeAt(i)) % 360;
  return h;
}

export function TokenIcon({
  symbol,
  size = 36,
  className,
}: {
  symbol: string;
  size?: number;
  className?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const known = resolveKnownToken(symbol);
  const label = `${symbol} icon`;

  if (known === "USDC") {
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon="USDC"
      >
        <circle cx="16" cy="16" r="16" fill="#2775CA" />
        {/* Official USD Coin outer curved arcs */}
        <path
          d="M12.75 7.45a9.15 9.15 0 0 0 0 17.1M19.25 7.45a9.15 9.15 0 0 1 0 17.1"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        {/* Official USD Coin center $ glyph */}
        <path
          d="M16 8.3v15.4M18.9 12.6c0-1.45-1.2-2.3-2.9-2.3-1.65 0-2.8.85-2.8 2.15 0 1.25.95 1.85 2.75 2.2l.95.2c1.65.32 2.45 1.05 2.45 2.35 0 1.45-1.25 2.45-3.25 2.45-1.85 0-3.1-.9-3.2-2.45"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2.05"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (known === "USDT") {
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon="USDT"
      >
        <circle cx="16" cy="16" r="16" fill="#26A17B" />
        {/* Official Tether T crossbar + upper stem */}
        <path
          d="M9.4 9.5h13.2v3.1h-4.9v2.35c3.45.18 6.05.92 6.05 1.82 0 .9-2.6 1.64-6.05 1.82v5.91h-3.4v-5.91c-3.45-.18-6.05-.92-6.05-1.82 0-.9 2.6-1.64 6.05-1.82V12.6H9.4V9.5z"
          fill="#FFFFFF"
        />
        {/* Inner cutout of the Tether elliptical ring */}
        <ellipse cx="16" cy="16.45" rx="4.7" ry="0.92" fill="#26A17B" />
        <rect x="14.3" y="14.7" width="3.4" height="2.4" fill="#FFFFFF" />
      </svg>
    );
  }

  if (known === "QMS" || known === "WQMS") {
    const wrapped = known === "WQMS";
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon={known}
      >
        <defs>
          <linearGradient id={`qms-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#38F2E6" />
            <stop offset="55%" stopColor="#26B8FF" />
            <stop offset="100%" stopColor="#3B82F6" />
          </linearGradient>
        </defs>
        <circle cx="16" cy="16" r="16" fill="#080E24" />
        {wrapped && (
          <circle
            cx="16"
            cy="16"
            r="14.6"
            fill="none"
            stroke="#00D4D8"
            strokeWidth="1.4"
            strokeDasharray="3 2"
            opacity="0.85"
          />
        )}
        {/* Official PQ / QMS quantum orbit Q mark */}
        <ellipse
          cx="16"
          cy="16"
          rx="10.2"
          ry="4.3"
          fill="none"
          stroke={`url(#qms-${uid})`}
          strokeWidth="1.5"
          transform="rotate(-28 16 16)"
          opacity="0.95"
        />
        <ellipse
          cx="16"
          cy="16"
          rx="10.2"
          ry="4.3"
          fill="none"
          stroke={`url(#qms-${uid})`}
          strokeWidth="1.35"
          transform="rotate(30 16 16)"
          opacity="0.55"
        />
        <circle cx="24.5" cy="11.4" r="1.65" fill="#47D7FF" />
        <circle cx="16" cy="16" r="4.3" fill="none" stroke={`url(#qms-${uid})`} strokeWidth="2.35" />
        <path d="M18.6 18.6l3.2 3.2" stroke={`url(#qms-${uid})`} strokeWidth="2.4" strokeLinecap="round" />
        {wrapped && (
          <g>
            <circle cx="25.5" cy="25.5" r="5.5" fill="#00D4D8" stroke="#080E24" strokeWidth="1.4" />
            <text
              x="25.5"
              y="27.8"
              textAnchor="middle"
              fontSize="6.4"
              fontWeight="800"
              fill="#051318"
              fontFamily="Inter, system-ui, sans-serif"
            >
              W
            </text>
          </g>
        )}
      </svg>
    );
  }

  if (known === "ETH" || known === "WETH") {
    const wrapped = known === "WETH";
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon={known}
      >
        <circle cx="16" cy="16" r="16" fill={wrapped ? "#EC1C79" : "#627EEA"} />
        {/* Official multi-faceted Ethereum diamond */}
        <polygon points="16,5.5 16,13.4 22.6,16.35" fill="#FFFFFF" fillOpacity="0.65" />
        <polygon points="16,5.5 9.4,16.35 16,13.4" fill="#FFFFFF" />
        <polygon points="16,21.1 16,26.5 22.6,17.55" fill="#FFFFFF" fillOpacity="0.65" />
        <polygon points="16,26.5 16,21.1 9.4,17.55" fill="#FFFFFF" />
        <polygon points="16,19.9 22.6,16.35 16,13.4" fill="#FFFFFF" fillOpacity="0.25" />
        <polygon points="9.4,16.35 16,19.9 16,13.4" fill="#FFFFFF" fillOpacity="0.6" />
      </svg>
    );
  }

  if (known === "BTC" || known === "WBTC") {
    const wrapped = known === "WBTC";
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon={known}
      >
        <circle cx="16" cy="16" r="16" fill={wrapped ? "#282138" : "#F7931A"} />
        {wrapped && <circle cx="16" cy="16" r="13.5" fill="none" stroke="#F7931A" strokeWidth="1.6" strokeDasharray="3.2 2" />}
        {/* Official tilted Bitcoin B */}
        <g transform="rotate(14 16 16)">
          <path
            d="M14.3 7.5v2.2m3.1-2.2v2.2m-3.1 12.6v2.2m3.1-2.2v2.2"
            stroke="#FFFFFF"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <path
            d="M11.6 10h6.1c2 0 3.3 1.05 3.3 2.7 0 1.3-.85 2.2-2.1 2.55 1.65.3 2.7 1.35 2.7 2.95 0 2-1.5 3.3-3.9 3.3h-6.1V10z"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
          <line x1="12.2" y1="15.4" x2="18.3" y2="15.4" stroke="#FFFFFF" strokeWidth="1.9" />
        </g>
      </svg>
    );
  }

  if (known === "DAI") {
    return (
      <svg
        className={className ? `token-icon ${className}` : "token-icon"}
        width={size}
        height={size}
        viewBox="0 0 32 32"
        role="img"
        aria-label={label}
        data-token-icon="DAI"
      >
        <circle cx="16" cy="16" r="16" fill="#F5AC37" />
        {/* Official Dai D with double horizontal bars */}
        <path
          d="M11 9.5h5.3c3.9 0 6.7 2.65 6.7 6.5s-2.8 6.5-6.7 6.5H11V9.5z"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
        <line x1="8.8" y1="14.2" x2="24.2" y2="14.2" stroke="#FFFFFF" strokeWidth="1.85" strokeLinecap="round" />
        <line x1="8.8" y1="17.8" x2="24.2" y2="17.8" stroke="#FFFFFF" strokeWidth="1.85" strokeLinecap="round" />
      </svg>
    );
  }

  // Clean deterministic monochrome/tinted circular badge for unknown custom ERC-20 tokens
  const hue = hashHue(symbol.toUpperCase());
  const mono = symbol.trim().toUpperCase().slice(0, 2) || "?";
  return (
    <svg
      className={className ? `token-icon ${className}` : "token-icon"}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label={label}
      data-token-icon="FALLBACK"
    >
      <circle cx="16" cy="16" r="15.25" fill={`hsl(${hue}, 28%, 18%)`} stroke={`hsl(${hue}, 55%, 52%)`} strokeWidth="1.5" />
      <text
        x="16"
        y="20.2"
        textAnchor="middle"
        fontSize="11.5"
        fontWeight="700"
        fill="#EEF2FF"
        fontFamily="Inter, system-ui, sans-serif"
      >
        {mono}
      </text>
    </svg>
  );
}
