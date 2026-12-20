export function Emblem({ size = 40 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="text-brass"
    >
      <circle
        cx="32"
        cy="32"
        r="22"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeDasharray="110 14"
        strokeDashoffset="7"
      />
      <line x1="32" y1="4" x2="32" y2="60" stroke="currentColor" strokeWidth="1.4" />
      <line x1="27" y1="8" x2="37" y2="8" stroke="currentColor" strokeWidth="1.2" />
      <line x1="27" y1="56" x2="37" y2="56" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="32" cy="32" r="2.2" fill="currentColor" />
    </svg>
  );
}
