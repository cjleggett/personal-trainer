"use client";

import { useState, useTransition, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import type { ModelMessage } from "ai";
import {
  startIntake,
  answerIntake,
  generatePlanSkeleton,
  adjustPlanSkeleton,
  enrichPlanWeek,
  savePlan,
  type IntakeResult,
  type GenerateSkeletonResult,
} from "./actions";
import type { GoalProfile, TrainingPlan, PlanWeek } from "@/lib/ai/schemas";
import { Markdown } from "@/components/Markdown";

/**
 * Drives the goal-intake conversation as a free-flowing chat. Two transcripts
 * are kept in step: `messages` (the ModelMessage[] round-tripped through the
 * server each turn, including the context-laden opener) and `chat` (the
 * user-facing bubbles). The server stays stateless. Once the model returns
 * `ready`, we show the extracted goal profile + a Generate button.
 */

type Bubble = { role: "user" | "assistant"; text: string };

type Ready = { profile: GoalProfile; message: string };

export function IntakeChat() {
  const [messages, setMessages] = useState<ModelMessage[]>([]);
  const [chat, setChat] = useState<Bubble[]>([]);
  const [ready, setReady] = useState<Ready | null>(null);
  const [input, setInput] = useState("");
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const bottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat, ready, isPending]);

  function apply(result: IntakeResult) {
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    setMessages(result.messages);
    setChat((prev) => [
      ...prev,
      { role: "assistant", text: result.turn.message },
    ]);
    if (result.turn.kind === "ready") {
      setReady({ profile: result.turn.goalProfile, message: result.turn.message });
    }
  }

  function send() {
    const text = input.trim();
    if (!text || isPending) return;
    setInput("");
    setChat((prev) => [...prev, { role: "user", text }]);

    if (!started) {
      setStarted(true);
      startTransition(async () => apply(await startIntake(text)));
    } else {
      startTransition(async () => apply(await answerIntake(messages, text)));
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter inserts a newline.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {chat.length === 0 && (
        <p className="text-sm text-muted">
          Start by telling me what you want to train for — a race, a lift, a
          general goal. We&apos;ll refine it together.
        </p>
      )}

      <div className="flex flex-col gap-3">
        {chat.map((b, i) => (
          <ChatBubble key={i} bubble={b} />
        ))}
        {isPending && (
          <ChatBubble bubble={{ role: "assistant", text: "…" }} />
        )}
      </div>

      {ready && <GoalProfileCard ready={ready} />}

      {error && <p className="text-sm text-rust">{error}</p>}

      {!ready && (
        <div className="flex min-h-[120px] flex-1 flex-col gap-2 rounded-2xl border border-line bg-surface p-3">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            autoFocus
            placeholder={
              started
                ? "Reply… (Enter to send, Shift+Enter for a new line)"
                : "e.g. I want to run a half marathon at a 2-hour pace on November 1st"
            }
            className="flex-1 resize-none rounded-[14px] border border-line-strong bg-surface px-3 py-2 text-base text-ink placeholder:text-faint focus:border-rust focus:outline-none"
          />
          <div className="flex justify-end">
            <button
              onClick={send}
              disabled={isPending || !input.trim()}
              className="rounded-[14px] bg-ink px-5 py-2.5 text-sm font-medium text-paper disabled:opacity-50"
            >
              Send
            </button>
          </div>
        </div>
      )}

      <div ref={bottomRef} />
    </div>
  );
}

function ChatBubble({ bubble }: { bubble: Bubble }) {
  const isUser = bubble.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] px-4 py-2.5 text-sm ${
          isUser
            ? "whitespace-pre-wrap rounded-[18px] rounded-br-md bg-ink text-paper"
            : "rounded-[18px] rounded-bl-md bg-rust-soft text-ink"
        }`}
      >
        {isUser ? bubble.text : <Markdown>{bubble.text}</Markdown>}
      </div>
    </div>
  );
}

/** Shows the finished goal profile — the durable north star for planning.
 * After the user clicks Generate, the flow is:
 *   1. Generate skeleton → preview
 *   2. User approves or adjusts (loop)
 *   3. Enrich week-by-week → save → redirect
 */
function GoalProfileCard({ ready }: { ready: Ready }) {
  const { profile } = ready;
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState("");

  // Skeleton preview state — null until the first skeleton is generated.
  const [skeleton, setSkeleton] = useState<{
    plan: TrainingPlan;
    startDate: string;
  } | null>(null);
  const [adjustInput, setAdjustInput] = useState("");

  function applySkeleton(result: GenerateSkeletonResult) {
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    setSkeleton({ plan: result.plan, startDate: result.startDate });
  }

  function generateSkeleton() {
    setError(null);
    startTransition(async () => {
      setProgress("Designing plan structure…");
      applySkeleton(await generatePlanSkeleton(profile));
      setProgress("");
    });
  }

  function adjust() {
    const text = adjustInput.trim();
    if (!text || !skeleton || isPending) return;
    setAdjustInput("");
    setError(null);
    startTransition(async () => {
      setProgress("Revising plan…");
      applySkeleton(
        await adjustPlanSkeleton(profile, skeleton.plan, text),
      );
      setProgress("");
    });
  }

  function finalize() {
    if (!skeleton || isPending) return;
    setError(null);
    startTransition(async () => {
      const plan: TrainingPlan = {
        ...skeleton.plan,
        weeks: [...skeleton.plan.weeks],
      };
      const totalWeeks = plan.weeks.length;

      for (let i = 0; i < totalWeeks; i++) {
        const week = plan.weeks[i];
        setProgress(`Adding detail — week ${i + 1} of ${totalWeeks}…`);
        const enriched = await enrichPlanWeek(skeleton.plan, week.weekNumber);
        if (enriched.ok) {
          plan.weeks[i] = enriched.week;
        }
      }

      setProgress("Saving plan…");
      const saved = await savePlan(profile, plan, skeleton.startDate);
      if (saved.ok) {
        router.push(`/plan/${saved.planId}`);
      } else {
        setError(saved.error);
      }
    });
  }

  function onAdjustKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      adjust();
    }
  }

  // ── Before skeleton: show goal profile + "Generate" ───────────────────────
  if (!skeleton) {
    return (
      <div className="space-y-4">
        <GoalProfileSummary profile={profile} />
        <button
          onClick={generateSkeleton}
          disabled={isPending}
          className="w-full rounded-full bg-rust px-4 py-3 text-base font-medium text-on-rust disabled:opacity-50"
        >
          {isPending ? progress || "Building your plan…" : "Generate plan"}
        </button>
        {error && <p className="text-sm text-rust">{error}</p>}
      </div>
    );
  }

  // ── After skeleton: show preview + approve / adjust ───────────────────────
  return (
    <div className="space-y-4">
      <GoalProfileSummary profile={profile} />

      <div className="space-y-3 rounded-2xl border border-line bg-surface p-5">
        <h2 className="font-serif text-xl font-semibold">{skeleton.plan.name}</h2>
        <p className="text-sm text-muted">{skeleton.plan.summary}</p>
        <SkeletonOverview weeks={skeleton.plan.weeks} />
        <SkeletonWeeks weeks={skeleton.plan.weeks} />
      </div>

      {!isPending && (
        <div className="space-y-3">
          <button
            onClick={finalize}
            className="w-full rounded-full bg-rust px-4 py-3 text-base font-medium text-on-rust"
          >
            Looks good — add detail and save
          </button>
          <div className="flex items-end gap-2">
            <textarea
              value={adjustInput}
              onChange={(e) => setAdjustInput(e.target.value)}
              onKeyDown={onAdjustKeyDown}
              rows={4}
              placeholder="Request changes… (e.g. move long run to Saturday)"
              className="flex-1 resize-none rounded-[14px] border border-line-strong bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-rust focus:outline-none"
            />
            <button
              onClick={adjust}
              disabled={!adjustInput.trim()}
              className="rounded-[14px] bg-ink px-4 py-2.5 text-sm font-medium text-paper disabled:opacity-50"
            >
              Adjust
            </button>
          </div>
        </div>
      )}

      {isPending && (
        <p className="text-center text-sm text-muted">
          {progress || "Working…"}
        </p>
      )}
      {error && <p className="text-sm text-rust">{error}</p>}
    </div>
  );
}

function GoalProfileSummary({ profile }: { profile: GoalProfile }) {
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-[0_2px_10px_rgba(43,38,32,0.04)]">
      <div>
        <h2 className="font-serif text-xl font-semibold">{profile.goal}</h2>
        <p className="text-sm text-muted">
          {profile.discipline}
          {profile.targetDate ? ` · target ${profile.targetDate}` : ""}
        </p>
      </div>

      {profile.targetMetrics.length > 0 && (
        <Detail label="Targets">
          {profile.targetMetrics.map((m) => `${m.name}: ${m.target}`).join(" · ")}
        </Detail>
      )}
      {(profile.daysPerWeek || profile.sessionMinutes) && (
        <Detail label="Availability">
          {[
            profile.daysPerWeek ? `${profile.daysPerWeek} days/week` : null,
            profile.sessionMinutes ? `~${profile.sessionMinutes} min/session` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Detail>
      )}
      {profile.fixedDays.length > 0 && (
        <Detail label="Fixed days">{profile.fixedDays.join("; ")}</Detail>
      )}
      {profile.constraints.length > 0 && (
        <Detail label="Constraints">{profile.constraints.join("; ")}</Detail>
      )}
      {profile.baselineNotes && (
        <Detail label="Baseline">{profile.baselineNotes}</Detail>
      )}
    </div>
  );
}

/** Metrics table for the skeleton preview (same as PlanOverview on the detail page). */
function SkeletonOverview({ weeks }: { weeks: PlanWeek[] }) {
  const columns: string[] = [];
  for (const week of weeks) {
    for (const metric of week.metrics) {
      if (!columns.includes(metric.label)) columns.push(metric.label);
    }
  }
  if (columns.length === 0) return null;

  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-faint">
            <th className="px-3 py-2 font-medium">Week</th>
            {columns.map((label) => (
              <th key={label} className="px-3 py-2 font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {weeks.map((week) => {
            const byLabel = new Map(
              week.metrics.map((m) => [m.label, m.value]),
            );
            return (
              <tr key={week.weekNumber}>
                <th
                  scope="row"
                  className="whitespace-nowrap px-3 py-2 text-left font-medium"
                >
                  {week.weekNumber}
                  <span className="ml-1.5 font-serif font-normal italic text-faint">
                    {week.phase}
                  </span>
                </th>
                {columns.map((label) => (
                  <td key={label} className="px-3 py-2 text-muted">
                    {byLabel.get(label) ?? "—"}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Collapsible week-by-week day list for skeleton preview. */
function SkeletonWeeks({ weeks }: { weeks: PlanWeek[] }) {
  return (
    <div className="space-y-2">
      {weeks.map((week) => (
        <details key={week.weekNumber} className="group">
          <summary className="cursor-pointer text-sm font-medium text-ink hover:text-rust">
            Week {week.weekNumber}{" "}
            <span className="font-serif font-normal italic text-faint">
              · {week.phase}
            </span>
            <span className="ml-1 text-faint">— {week.emphasis}</span>
          </summary>
          <ul className="mt-1.5 space-y-0.5 pl-4 text-sm">
            {week.days.map((day, i) => (
              <li
                key={i}
                className={`flex gap-2 ${day.isRestDay ? "text-faint" : "text-muted"}`}
              >
                <span className="w-10 shrink-0 font-medium">
                  {day.dayOfWeek.slice(0, 3)}
                </span>
                <span>
                  {day.focus}
                  {day.target && !day.isRestDay ? ` — ${day.target}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

function Detail({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="text-sm">
      <span className="font-medium">{label}: </span>
      <span className="text-muted">{children}</span>
    </div>
  );
}
