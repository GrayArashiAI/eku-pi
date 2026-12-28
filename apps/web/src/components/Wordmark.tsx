/**
 * The app's name in coloured pixels, after the logo and the icons of pi, which the app is built
 * on. It is five pixels high, with strokes and gaps of one: give it a height that is a multiple of
 * 5px, so that every edge falls on a pixel of the screen.
 */
export function Wordmark({ className }: { className: string }) {
  return (
    <svg
      viewBox="0 0 16 5"
      className={className}
      shapeRendering="crispEdges"
      role="img"
      aria-label="Eku π"
    >
      <path fill="#4d9abf" d="M0 0h1v5h-1zM12 1h1v4h-1zM6 4h1v1h-1z" />
      <path fill="#f08f88" d="M1 0h2v1h-2zM11 0h5v1h-5zM6 2h1v1h-1zM5 3h1v1h-1zM8 4h3v1h-3z" />
      <path fill="#f1be58" d="M4 0h1v5h-1zM14 1h1v3h-1zM1 2h1v1h-1zM10 2h1v2h-1z" />
      <path fill="#83ccd2" d="M8 2h1v2h-1zM1 4h2v1h-2zM14 4h2v1h-2z" />
    </svg>
  );
}
