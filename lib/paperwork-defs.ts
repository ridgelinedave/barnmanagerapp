import { barn } from "@/config/barn";
import type { EmergencyContact, Family, FormField, FormSubmission, Rider } from "@/lib/types";

/**
 * New student paperwork — the fixed parts (migration 0033, flag
 * `studentPaperwork`). Pure: no database, so the rules here can be read and
 * tested on their own.
 *
 * THE INTAKE FIELD KEYS ARE A CONTRACT WITH THE DATABASE. apply_intake() in
 * 0033 reads exactly these keys out of the signed form's answers; rename one
 * here and that answer silently stops reaching the rider's record.
 *
 * No policy wording lives in this file. The acknowledgement's three
 * statements name the policy and point at the handbook, where the barn's own
 * words are; they do not restate a term, a price or a rule.
 */

/** There is no "age": age is derived from the date of birth, never stored. */
export const INTAKE_FIELDS: FormField[] = [
  { key: "student_name", label: "Student name", type: "text", required: true },
  { key: "dob", label: "Date of birth", type: "date", required: true },
  { key: "riding_level", label: "Riding level", type: "text" },
  { key: "pronouns", label: "Pronouns", type: "text" },
  { key: "guardian_name", label: "Parent or guardian, if the student is a minor", type: "text" },
  { key: "phone", label: "Phone", type: "text", required: true },
  { key: "email", label: "Email", type: "text", required: true },
  { key: "address", label: "Address", type: "textarea" },
  { key: "ec1_name", label: "Emergency contact 1: name", type: "text", required: true },
  { key: "ec1_phone", label: "Emergency contact 1: phone", type: "text", required: true },
  { key: "ec1_relationship", label: "Emergency contact 1: relationship", type: "text", required: true },
  { key: "ec2_name", label: "Emergency contact 2: name", type: "text", required: true },
  { key: "ec2_phone", label: "Emergency contact 2: phone", type: "text", required: true },
  { key: "ec2_relationship", label: "Emergency contact 2: relationship", type: "text", required: true },
  { key: "media_release", label: "Media release", type: "yesno", required: true },
];

/** Her three acknowledgements. Each is a required tick; the wording they refer to is the handbook's. */
export const ACKNOWLEDGEMENT_FIELDS: FormField[] = [
  {
    key: "ack_notice",
    // The number is the barn's (config/barn.ts), not this file's.
    label: `I have read and agree to the ${barn.lessonNoticeDays}-day notice policy`,
    type: "checkbox",
    required: true,
  },
  {
    key: "ack_lessons",
    label: "I have read and agree to the lesson and cancellation policy",
    type: "checkbox",
    required: true,
  },
  { key: "ack_rules", label: "I have read and agree to the barn rules", type: "checkbox", required: true },
];

export const PACKET_NAMES = {
  intake: "New student intake",
  acknowledgement: "Barn handbook agreement",
} as const;

/* -------------------------------------------------------------------------- */
/* The intake diff                                                             */
/* -------------------------------------------------------------------------- */

/** One answer that disagrees with what the barn already has on file. */
export type IntakeConflict = {
  /** The key apply_intake() accepts: a field key, or "ec1" / "ec2". */
  key: string;
  label: string;
  onFile: string;
  answered: string;
};

const clean = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function contactLine(name: string, phone: string, relationship: string): string {
  return [name, phone, relationship].filter(Boolean).join(" · ");
}

/**
 * Where a signed intake's answers DIFFER from a value already on file — the
 * list the admin accepts or keeps, one field at a time.
 *
 * It mirrors apply_intake()'s rule exactly: an answer for an empty field was
 * filled on submit and is not a conflict; an empty answer never is; media
 * release is the client's own consent and always applies, so it is never
 * offered here. Keys the admin already chose to keep (`intake_dismissed`) are
 * left out.
 */
export function intakeConflicts(
  submission: Pick<FormSubmission, "data" | "intake_dismissed">,
  rider: Pick<Rider, "name" | "dob" | "pronouns" | "stated_level" | "guardian_name">,
  family: Pick<Family, "phone" | "email" | "address">,
  contacts: Pick<EmergencyContact, "position" | "name" | "phone" | "relationship">[],
): IntakeConflict[] {
  const data = submission.data ?? {};
  const dismissed = new Set(submission.intake_dismissed ?? []);
  const out: IntakeConflict[] = [];

  const compare = (key: string, label: string, onFile: string | null | undefined) => {
    const answered = clean(data[key]);
    const current = clean(onFile ?? "");
    if (!answered || !current || answered === current || dismissed.has(key)) return;
    out.push({ key, label, onFile: current, answered });
  };

  compare("student_name", "Student name", rider.name);
  compare("dob", "Date of birth", rider.dob);
  compare("riding_level", "Riding level", rider.stated_level);
  compare("pronouns", "Pronouns", rider.pronouns);
  compare("guardian_name", "Parent or guardian", rider.guardian_name);
  compare("phone", "Phone", family.phone);
  compare("email", "Email", family.email);
  compare("address", "Address", family.address);

  for (const position of [1, 2] as const) {
    const key = `ec${position}`;
    const answered = contactLine(
      clean(data[`${key}_name`]),
      clean(data[`${key}_phone`]),
      clean(data[`${key}_relationship`]),
    );
    const existing = contacts.find((c) => c.position === position);
    if (!clean(data[`${key}_name`]) || !existing || dismissed.has(key)) continue;
    const onFile = contactLine(existing.name.trim(), existing.phone.trim(), existing.relationship.trim());
    if (answered !== onFile) out.push({ key, label: `Emergency contact ${position}`, onFile, answered });
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* Media release                                                               */
/* -------------------------------------------------------------------------- */

export type MediaRelease = { label: string; tone: "forest" | "danger" | "gold" };

/**
 * A rider's media release, in words. "Not answered" is its own state and is
 * NOT a yes: a rider nobody has asked may not be photographed for the barn's
 * use any more than one who said no.
 */
export function mediaReleaseOf(rider: Pick<Rider, "media_release">): MediaRelease {
  if (rider.media_release === true) return { label: "Media release: yes", tone: "forest" };
  if (rider.media_release === false) return { label: "Media release: no", tone: "danger" };
  return { label: "Media release: not answered", tone: "gold" };
}
