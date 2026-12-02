"use client";

import { createContext, useContext } from "react";

/**
 * The video tells the lesson page "this lesson is now complete" the moment it
 * ticks it off (90% watched, or the end), so Mark complete flips to Completed
 * at once — optimistically — instead of after the server write and refresh.
 * Without it the end-of-video panel's Next button and a still-filled Mark
 * complete were both on screen for a moment. Provided by LessonPlayerShell,
 * used by LessonVideo; outside a shell it is a no-op.
 */
export const LessonWatchedContext = createContext<() => void>(() => {});

export function useMarkWatched(): () => void {
  return useContext(LessonWatchedContext);
}
