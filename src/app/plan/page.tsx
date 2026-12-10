import { redirect } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { Header } from "@/app/Header";
import { IntakeChat } from "./IntakeChat";

export default async function PlanPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // The "Plan" tab opens straight into the current active plan when one exists.
  // "Start a new plan" on the plan detail page deep-links here with ?new=1 to
  // force the intake flow; generating a new plan will archive the active one.
  const forceNew = (await searchParams).new === "1";
  const { data: activePlan } = await supabase
    .from("training_plans")
    .select("id")
    .eq("status", "active")
    .order("start_date", { ascending: false })
    .limit(1)
    .maybeSingle(); // RLS scopes to the owner
  if (activePlan && !forceNew) redirect(`/plan/${activePlan.id}`);

  return (
    <>
      <Header email={user.email} />
      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 p-5 sm:p-8">
        <div>
          <Link
            href={activePlan ? `/plan/${activePlan.id}` : "/dashboard"}
            className="text-sm text-muted hover:text-ink"
          >
            ← Back to {activePlan ? "current plan" : "dashboard"}
          </Link>
          <p className="mt-4 text-sm font-semibold uppercase tracking-[0.12em] text-rust">
            New plan
          </p>
          <h1 className="mt-2 font-serif text-4xl font-semibold tracking-tight">
            New training plan
          </h1>
          <p className="mt-2 text-muted">
            Tell me what you&apos;re training for. I&apos;ll look at your recent
            history and ask a few questions before building a plan.
          </p>
          {activePlan && (
            <p className="mt-3 rounded-2xl border border-line bg-surface px-4 py-3 text-sm text-muted">
              Generating a new plan will archive your current one. Workouts
              you&apos;ve logged against it are kept.
            </p>
          )}
        </div>
        <IntakeChat />
      </main>
    </>
  );
}
