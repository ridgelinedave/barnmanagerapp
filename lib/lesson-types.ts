import { barn } from "@/config/barn";

/**
 * The barn's lesson types (`lessonTypes` in config/barn.ts), and the one place
 * that turns a type into words. A screen never writes `type === "group" ? …`:
 * that is how a third type came out as "Private" everywhere.
 */
export type LessonType = (typeof barn.lessonTypes)[number]["key"];

type LessonTypeDef = {
  key: LessonType;
  label: string;
  minutes: number;
  maxRiders: number;
  /** Always exactly one rider; the number is not asked for. */
  oneRider: boolean;
};

export const LESSON_TYPE_DEFS: readonly LessonTypeDef[] = barn.lessonTypes;

export function isLessonType(value: unknown): value is LessonType {
  return LESSON_TYPE_DEFS.some((t) => t.key === value);
}

export function lessonTypeDef(type: string): LessonTypeDef | undefined {
  return LESSON_TYPE_DEFS.find((t) => t.key === type);
}

/** "Pony program". A type dropped from config after lessons used it is "Lesson". */
export function lessonTypeLabel(type: string): string {
  return lessonTypeDef(type)?.label ?? "Lesson";
}

/** "Group lesson", "Pony program lesson". */
export function lessonKindLabel(type: string): string {
  const def = lessonTypeDef(type);
  return def ? `${def.label} lesson` : "Lesson";
}

/** "Pony program · 30 min" */
export function lessonSummary(lesson: { type: string; duration_min: number }): string {
  return `${lessonTypeLabel(lesson.type)} · ${lesson.duration_min} min`;
}

/** Every length some type uses, shortest first. */
export const LESSON_LENGTHS: readonly number[] = [...new Set(LESSON_TYPE_DEFS.map((t) => t.minutes))].sort(
  (a, b) => a - b,
);

export function isLessonLength(value: number): boolean {
  return LESSON_LENGTHS.includes(value);
}

/** The seats to store: a one-rider type is one, whatever was sent. */
export function lessonSeats(type: LessonType, asked: number): number {
  return lessonTypeDef(type)?.oneRider ? 1 : asked;
}
