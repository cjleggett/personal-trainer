"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { ModelMessage } from "ai";
import { createClient } from "@/lib/supabase/server";
import {
  intakeTurnSchema,
  trainingPlanSchema,
  planEnrichmentSchema,
  type IntakeTurn,
  type GoalProfile,
  type TrainingPlan,
} from "@/lib/ai/schemas";
import { generateValidated } from "@/lib/ai/generate";
import {
  intakeSystemPrompt,
  buildIntakeOpener,
} from "@/lib/ai/prompts/intake";
import {
  PLAN_SYSTEM_PROMPT,
  buildPlanRequest,
  buildSkeletonAdjustmentRequest,
  PLAN_ENRICHMENT_SYSTEM_PROMPT,
  buildWeekEnrichmentRequest,
} from "@/lib/ai/prompts/plan";
import {
  profileSummary,
  historySummary,
  recentDetailedWorkouts,
  exerciseCatalogSummary,
} from "@/lib/logging/aggregates";
import { nextMonday, weeksUntil } from "@/lib/logging/plan-dates";

/**
 * The intake conversation is stateless on the server: the client holds the
 * running `messages` transcript and sends it back each turn. We append the
 * new turn and return both the parsed turn (for rendering) and the updated
 * transcript (to send back next time). Every model turn is validated against
 * `intakeTurnSchema`, so the client always receives a well-formed union.
 */

export type IntakeResult =
  | { ok: true; turn: IntakeTurn; messages: ModelMessage[] }
  | { ok: false; error: string };

/**
 * Persist durable, goal-independent facts the model surfaced on the ready turn
 * so we never re-ask them. Only non-null fields are written; RLS scopes the
 * update to the owner. Best-effort: a failure here doesn't block intake.
 */
async function persistCoachContext(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  turn: IntakeTurn,
): Promise<void> {
  if (turn.kind !== "ready") return;
  const patch: { constraints?: string; coach_notes?: string } = {};
  if (turn.updatedConstraints != null)
    patch.constraints = turn.updatedConstraints.trim();
  if (turn.updatedCoachNotes != null)
    patch.coach_notes = turn.updatedCoachNotes.trim();
  if (Object.keys(patch).length === 0) return;

  await supabase.from("profiles").update(patch).eq("id", userId);
}

/** Run one intake turn given the transcript so far and the newest user message. */
async function runIntakeTurn(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  history: ModelMessage[],
  nextUserMessage: string,
): Promise<IntakeResult> {
  const messages: ModelMessage[] = [
    ...history,
    { role: "user", content: nextUserMessage },
  ];

  const result = await generateValidated({
    feature: "intake",
    schema: intakeTurnSchema,
    system: intakeSystemPrompt,
    messages,
  });
  if (!result.ok) return result;
  const object = result.object;

  // On completion, persist any durable facts learned so future intakes and
  // generations start with them (and don't re-ask).
  await persistCoachContext(supabase, userId, object);

  // Persist the model's structured turn back into the transcript as an
  // assistant message so the next turn has full context.
  const updated: ModelMessage[] = [
    ...messages,
    { role: "assistant", content: JSON.stringify(object) },
  ];
  return { ok: true, turn: object, messages: updated };
}

/** Kick off intake from the user's free-text goal. Builds the opener with
 * profile + history context, then runs the first turn. */
export async function startIntake(goalText: string): Promise<IntakeResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  if (!goalText.trim()) {
    return { ok: false, error: "Describe your goal to get started." };
  }

  const now = new Date().toISOString();
  const today = now.slice(0, 10); // YYYY-MM-DD
  const [profile, history] = await Promise.all([
    profileSummary(supabase, user.id),
    historySummary(supabase, user.id, now),
  ]);

  const opener = buildIntakeOpener({
    goalText,
    today,
    profileSummary: profile,
    historySummary: history,
  });

  return runIntakeTurn(supabase, user.id, [], opener);
}

/** Continue intake with the user's free-text reply. */
export async function answerIntake(
  history: ModelMessage[],
  userMessage: string,
): Promise<IntakeResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  if (!userMessage.trim()) {
    return { ok: false, error: "Type a message to continue." };
  }

  return runIntakeTurn(supabase, user.id, history, userMessage);
}

// ── Plan generation ──────────────────────────────────────────────────────────

/** Horizon for open-ended goals (no target date), in weeks. */
const DEFAULT_HORIZON_WEEKS = 8;
/** Guardrail so a far-off date can't request an enormous plan in one call. */
const MAX_HORIZON_WEEKS = 26;

export type GeneratePlanResult =
  | { ok: true; planId: string }
  | { ok: false; error: string };

// ── Skeleton generation (step 1 of 3) ───────────────────────────────────────

export type GenerateSkeletonResult =
  | { ok: true; plan: TrainingPlan; startDate: string }
  | { ok: false; error: string };

/**
 * Step 1: generate the high-level plan skeleton (name, summary, weekly
 * focuses/targets — no concrete exercises). This is one LLM call that stays
 * well under any timeout. Returns the skeleton + computed start date so the
 * client can orchestrate the per-week enrichment calls.
 */
export async function generatePlanSkeleton(
  goalProfile: GoalProfile,
): Promise<GenerateSkeletonResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const startDate = nextMonday(today);

  let numberOfWeeks = DEFAULT_HORIZON_WEEKS;
  if (goalProfile.targetDate) {
    numberOfWeeks = Math.min(
      MAX_HORIZON_WEEKS,
      weeksUntil(startDate, goalProfile.targetDate),
    );
  }

  const [profile, history90, history30, recentDetail] = await Promise.all([
    profileSummary(supabase, user.id),
    historySummary(supabase, user.id, now, 90),
    historySummary(supabase, user.id, now, 30),
    recentDetailedWorkouts(supabase, user.id, now, 10),
  ]);

  const generated = await generateValidated({
    feature: "plan",
    schema: trainingPlanSchema,
    system: PLAN_SYSTEM_PROMPT,
    prompt: buildPlanRequest({
      today,
      startDate,
      numberOfWeeks,
      goalProfileJson: JSON.stringify(goalProfile, null, 2),
      profileSummary: profile,
      history90Summary: history90,
      history30Summary: history30,
      recentDetail,
    }),
  });
  if (!generated.ok) return generated;
  return { ok: true, plan: generated.object, startDate };
}

// ── Skeleton adjustment (optional, between step 1 and 2) ────────────────────

/**
 * Revise the skeleton based on user feedback ("move the long run to Saturday",
 * "make week 3 lighter"). Uses the same system prompt as initial generation so
 * the model stays in the same coaching voice.
 */
export async function adjustPlanSkeleton(
  goalProfile: GoalProfile,
  currentPlan: TrainingPlan,
  feedback: string,
): Promise<GenerateSkeletonResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const startDate = nextMonday(today);

  let numberOfWeeks = DEFAULT_HORIZON_WEEKS;
  if (goalProfile.targetDate) {
    numberOfWeeks = Math.min(
      MAX_HORIZON_WEEKS,
      weeksUntil(startDate, goalProfile.targetDate),
    );
  }

  const adjusted = await generateValidated({
    feature: "plan-adjust",
    schema: trainingPlanSchema,
    system: PLAN_SYSTEM_PROMPT,
    prompt: buildSkeletonAdjustmentRequest({
      planJson: JSON.stringify(currentPlan, null, 2),
      feedback,
      goalProfileJson: JSON.stringify(goalProfile, null, 2),
      numberOfWeeks,
    }),
  });
  if (!adjusted.ok) return adjusted;
  return { ok: true, plan: adjusted.object, startDate };
}

// ── Per-week enrichment (step 2 of 3) ───────────────────────────────────────

export type EnrichWeekResult =
  | { ok: true; week: TrainingPlan["weeks"][number] }
  | { ok: false; error: string };

/**
 * Step 2 (called once per week): enrich a single week with concrete exercises.
 * The model sees the full skeleton for cross-week context but only outputs
 * exercises for the requested week. Best-effort: on failure, the caller keeps
 * the un-enriched skeleton week.
 */
export async function enrichPlanWeek(
  plan: TrainingPlan,
  weekNumber: number,
): Promise<EnrichWeekResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const week = plan.weeks.find((w) => w.weekNumber === weekNumber);
  if (!week) return { ok: false, error: `Week ${weekNumber} not found in plan.` };

  const now = new Date().toISOString();
  const [profile, recentDetail, catalog] = await Promise.all([
    profileSummary(supabase, user.id),
    recentDetailedWorkouts(supabase, user.id, now, 10),
    exerciseCatalogSummary(supabase),
  ]);

  const enriched = await generateValidated({
    feature: "plan-enrich",
    schema: planEnrichmentSchema,
    system: PLAN_ENRICHMENT_SYSTEM_PROMPT,
    prompt: buildWeekEnrichmentRequest({
      planJson: JSON.stringify(plan, null, 2),
      weekNumber,
      profileSummary: profile,
      recentDetail,
      exerciseCatalog: catalog,
    }),
  });

  if (!enriched.ok || enriched.object.days.length === 0) {
    return { ok: true, week };
  }

  const bySlot = new Map(
    enriched.object.days.map((d) => [`${d.dayOfWeek}`, d.exercises]),
  );

  return {
    ok: true,
    week: {
      ...week,
      days: week.days.map((day) => {
        const exercises = bySlot.get(day.dayOfWeek);
        return exercises && !day.isRestDay ? { ...day, exercises } : day;
      }),
    },
  };
}

// ── Save plan (step 3 of 3) ─────────────────────────────────────────────────

/**
 * Step 3: archive any active plan and save the finished plan. Called once after
 * the client has collected the enriched weeks back into the full plan.
 */
export async function savePlan(
  goalProfile: GoalProfile,
  plan: TrainingPlan,
  startDate: string,
): Promise<GeneratePlanResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  await supabase
    .from("training_plans")
    .update({ status: "archived" })
    .eq("user_id", user.id)
    .eq("status", "active");

  const { data: row, error } = await supabase
    .from("training_plans")
    .insert({
      user_id: user.id,
      name: plan.name,
      start_date: startDate,
      target_date: goalProfile.targetDate,
      goal_profile: goalProfile,
      plan,
    })
    .select("id")
    .single();

  if (error || !row) {
    return { ok: false, error: error?.message ?? "Could not save the plan." };
  }

  revalidatePath("/dashboard");
  return { ok: true, planId: row.id };
}

/**
 * Delete a training plan. RLS scopes the delete to the owner, so a bad/foreign
 * id simply matches nothing. Workouts logged against the plan are preserved —
 * `workouts.plan_id` is `on delete set null`, so the history stays, just
 * unlinked. Redirects to the dashboard on success.
 */
export async function deletePlan(planId: string): Promise<{ error: string } | void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { error } = await supabase
    .from("training_plans")
    .delete()
    .eq("id", planId); // RLS ensures only the owner's row matches
  if (error) return { error: error.message };

  revalidatePath("/dashboard");
  revalidatePath("/plan");
  redirect("/dashboard");
}
