"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * A face photo that falls back when it cannot load.
 *
 * A stored photo URL can die — a renamed file, an expired signed URL, a seed
 * fixture pointing at an image that was never shipped — and a dead <img>
 * renders the browser's broken-image glyph where the horse's face should be.
 * On error this swaps in the fallback (the initials on a tint), so a missing
 * photo reads as "no photo", never as "broken".
 *
 * The image is in the server-rendered HTML, so it can fail BEFORE React
 * hydrates and attaches onError; that error event is gone, and the glyph
 * stayed (seen 2026-12-06). So on mount it also asks the element itself:
 * a finished load with no pixels is a failure.
 */
export function FaceImage({
  src,
  className,
  fallback,
}: {
  src: string;
  className: string;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const img = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const el = img.current;
    if (el && el.complete && el.naturalWidth === 0) setFailed(true);
  }, [src]);

  if (failed) return <>{fallback}</>;

  return (
    /* Signed per request and per viewer, so next/image cannot cache it. */
    /* eslint-disable-next-line @next/next/no-img-element */
    <img ref={img} src={src} alt="" className={className} onError={() => setFailed(true)} />
  );
}
