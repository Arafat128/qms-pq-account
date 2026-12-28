export function Logo({ size = 36 }: { size?: number }) {
  const height = Math.round(size * 356 / 425);
  return (
    <img
      className="logo"
      src="/logo.png"
      width={size}
      height={height}
      alt="PQ Wallet"
    />
  );
}
