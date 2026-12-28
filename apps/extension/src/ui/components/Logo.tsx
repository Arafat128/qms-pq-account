export function Logo({ size = 36, spin = false }: { size?: number; spin?: boolean }) {
  const height = Math.round(size * 356 / 425);
  return (
    <img
      className={spin ? "logo spin" : "logo"}
      src="/logo.png"
      width={size}
      height={height}
      alt="PQ Wallet"
    />
  );
}
