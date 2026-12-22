import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * "Add a student": the client and the rider in one step (Belle, 2026-12-22).
 *
 * NO SQL, so this is two inserts, not one database transaction. If the rider
 * insert fails, the client made a moment earlier is deleted again: neither is
 * kept. If even that delete fails, the caller is told the client was left
 * behind, by name, rather than being told nothing happened.
 *
 * Both writes run on the ADMIN'S OWN SESSION; RLS decides (0003).
 */
export const CLIENT_CHOICES = ["self", "guardian", "existing"] as const;
export type ClientChoice = (typeof CLIENT_CHOICES)[number];

export type StudentInput = {
  client: ClientChoice;
  /** `guardian`: the client's name. */
  guardianName: string;
  /** `existing`: the client's id. */
  familyId: string;
  name: string;
  levelId: string | null;
  dob: string | null;
};

export function isClientChoice(value: unknown): value is ClientChoice {
  return typeof value === "string" && (CLIENT_CHOICES as readonly string[]).includes(value);
}

/** What is missing, as a sentence, or null. */
export function studentProblem(input: StudentInput): string | null {
  if (!input.name) return "Give the rider a name.";
  if (input.client === "guardian" && !input.guardianName) return "Give the parent or guardian's name.";
  if (input.client === "existing" && !input.familyId) return "Pick the client.";
  return null;
}

export type StudentResult = { error: string; familyId: null } | { error: null; familyId: string };

export async function addStudent(supabase: SupabaseClient, input: StudentInput): Promise<StudentResult> {
  const problem = studentProblem(input);
  if (problem) return { error: problem, familyId: null };

  let familyId = input.familyId;
  let madeClient: string | null = null;

  if (input.client !== "existing") {
    const clientName = input.client === "self" ? input.name : input.guardianName;
    const { data, error } = await supabase.from("families").insert({ name: clientName }).select("id").single();
    if (error || !data) return { error: "The client could not be added. Nothing was saved.", familyId: null };
    familyId = data.id as string;
    madeClient = clientName;
  }

  const { error } = await supabase
    .from("riders")
    .insert({ family_id: familyId, name: input.name, level_id: input.levelId, dob: input.dob, active: true });
  if (!error) return { error: null, familyId };

  if (!madeClient) return { error: "The rider could not be added. Nothing was saved.", familyId: null };

  // `.select()` so a delete that RLS filtered to nothing is not read as done.
  const { data: removed, error: undoError } = await supabase.from("families").delete().eq("id", familyId).select("id");
  if (undoError || (removed ?? []).length !== 1) {
    return {
      error: `The rider could not be added, and the new client "${madeClient}" was left behind with no rider. Delete it, or add the rider to it.`,
      familyId: null,
    };
  }
  return { error: "The rider could not be added. Nothing was saved.", familyId: null };
}
