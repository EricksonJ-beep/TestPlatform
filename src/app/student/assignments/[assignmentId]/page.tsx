import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, Clock, Lock } from "lucide-react";
import { isAuthzError, requireAssignmentAccess, studentCourseIds } from "@/lib/authz";
import { listCustomPracticeOptions } from "@/lib/custom-practice";
import { listStudentAssignments } from "@/lib/queries/assignments";
import {
  PRACTICE_PASS_PERCENT,
  practiceOwed,
  practiceSizeText,
  targetList,
} from "@/lib/quiz-practice";
import { getStudentPractice } from "@/lib/queries/practice";
import { listStudentAttempts } from "@/lib/queries/attempts";
import { buildStepPath } from "@/lib/step-path";
import {
  correctionsActionLabel,
  correctionsProgress,
  correctionsWhy,
  retakeGoal,
} from "@/lib/student-home";
import { LocalTime } from "@/components/local-time";
import { TargetChip } from "@/components/targets/target-chip";
import { Button } from "@/components/ui/button";
import { PracticeSetCard } from "../../practice-cards";
import { PathPanel } from "../../path/path-panel";
import { RetakePicker } from "../../retake-picker";
import { RequestRetakeButton } from "./request-retake-button";
import { StartForm } from "./start-form";

export const metadata: Metadata = { title: "Assignment" };

/** The launch pad for one assignment: rules, the access code prompt, retake choices, and past attempts. */
export default async function StudentAssignmentPage({
  params,
}: PageProps<"/student/assignments/[assignmentId]">) {
  const { assignmentId } = await params;
  let access;
  try {
    access = await requireAssignmentAccess(assignmentId);
  } catch (err) {
    if (isAuthzError(err)) notFound();
    throw err;
  }
  if (access.as !== "student") notFound();
  const a = (await listStudentAssignments(access.userId)).find((x) => x.id === assignmentId);
  if (!a) notFound();
  const attempts = await listStudentAttempts(assignmentId, access.userId);
  const attemptsLeft =
    a.attemptsAllowed === null ? null : Math.max(0, a.attemptsAllowed - a.attemptsUsed);
  const c = a.corrections;
  // Corrections hold the page where the rule says they come first: never in a CVTC course (Oct 13
  // 2026), and with "Retakes need my OK" too (Oct 14 2026); the same rule as the card.
  const correctionsBlock =
    (a.correctionsRule === "gate" || a.correctionsRule === "to_full") &&
    !!c &&
    c.state !== "approved" &&
    c.state !== "none";
  const retaking = a.state === "retake_required" || a.state === "retake_available";
  // On a closed test the cycle goes on toward asking to retake (Jon, Oct 14 2026, R4).
  const closed = a.status === "closed";
  // Quiz relearning (Jon, Oct 14 2026): the missed targets still to practise before a retake.
  const owedPractice = practiceOwed(a.quizPractice);
  // "Practice" opens Build my practice on the first target it can deal; otherwise the Practice tab.
  const buildable = owedPractice.length
    ? new Set(
        (await listCustomPracticeOptions(await studentCourseIds(access.userId))).flatMap((co) =>
          co.units.flatMap((u) => u.targets.map((t) => t.id))
        )
      )
    : new Set<string>();
  const practiceTarget = owedPractice.find((t) => buildable.has(t.targetId));
  // A target only a teacher's set covers: its sets are listed here, open or closed (review, Oct 14
  // 2026: the Practice tab lists open tests only).
  const setOnly = owedPractice.filter((t) => !buildable.has(t.targetId)).map((t) => t.targetId);
  // A test's checklist links each open step to what finishes it (Jon, Nov 9 2026), closed or not.
  const checklist = (a.cycle === "relearning" || retaking) && !a.path;
  const practice =
    setOnly.length || (checklist && a.retake)
      ? await getStudentPractice(access.userId, [a], { closedToo: true })
      : null;
  const practiceSets = practice
    ? practice.sets.filter((s) => s.targets.some((x) => setOnly.includes(x.id)))
    : [];
  const steps = practice?.needed.find((g) => g.assignmentId === a.id)?.targets ?? [];
  const practiceHref = practiceTarget
    ? `/student/practice/build?target=${practiceTarget.targetId}`
    : "#practice-sets";
  const attemptsLeftNow = attemptsLeft === null || attemptsLeft > 0;
  // A paused or unfinished test stays reachable after the window closes (Finish later, Oct 13 2026).
  const canStart =
    (a.state === "in_progress" ||
      (a.status === "open" && (a.state === "not_started" || retaking))) &&
    !correctionsBlock;

  // The step path (R5): on the relearning path it takes the place of the corrections, relearning
  // and practice boxes, from attempt 1's results until the retake starts.
  const pathView =
    a.path && a.state !== "in_progress" && a.state !== "awaiting_grade" && a.state !== "upcoming"
      ? buildStepPath({
          path: a.path,
          assignmentId: a.id,
          type: a.type === "summative" ? "summative" : "formative",
          correctionsAttemptId: a.pathFirstAttemptId ?? a.corrections?.attemptId ?? null,
          cycle: a.cycle,
          attemptsUsed: a.attemptsUsed,
          attemptsAllowed: a.attemptsAllowed,
          mustAsk: a.state === "ask_to_retake" || a.state === "awaiting_unlock",
          nextAttemptAt: a.nextAttemptAt,
          kept: !!a.kept,
        })
      : null;
  // The page's own retake control, inside the Next step box: start, ask, or waiting on the teacher.
  const retakeControl =
    a.state === "ask_to_retake" ? (
      <RequestRetakeButton
        assignmentId={a.id}
        attemptNumber={a.attemptsUsed + 1}
        label="Ask to retake"
        primary={a.askCounts}
      />
    ) : a.state === "awaiting_unlock" ? (
      a.retakeRequested ? (
        <p className="text-sm text-muted-foreground" data-retake-asked>
          You asked for attempt {a.attemptsUsed + 1}. Waiting on your teacher.
        </p>
      ) : (
        <RequestRetakeButton assignmentId={a.id} attemptNumber={a.attemptsUsed + 1} primary />
      )
    ) : canStart ? (
      <StartForm
        bare
        assignmentId={a.id}
        needsCode={a.needsCode}
        resume={false}
        timeLimitMinutes={a.timeLimitMinutes}
        label={a.type === "formative" ? "Take the retake" : "Start retake"}
      />
    ) : null;

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      <Link
        href="/student"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="size-4" aria-hidden /> Home
      </Link>
      <div>
        <h1 className="text-2xl">{a.title}</h1>
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <span>
            {a.className} · {a.teacherLastName}
          </span>
          {a.reopenedUntil ? (
            <span data-reopened>
              Reopened for you until <LocalTime date={a.reopenedUntil} />
            </span>
          ) : a.closesAt ? (
            <span>
              Due <LocalTime date={a.closesAt} />
            </span>
          ) : null}
          {a.timeLimitMinutes ? (
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3.5" aria-hidden />
              {a.timeLimitMinutes} min once you start
            </span>
          ) : null}
          {a.needsCode ? (
            <span className="inline-flex items-center gap-1">
              <Lock className="size-3.5" aria-hidden />
              Code required
            </span>
          ) : null}
          {a.attemptsAllowed !== null ? (
            <span className="tabular">
              {a.attemptsUsed} of {a.attemptsAllowed}{" "}
              {a.attemptsAllowed === 1 ? "attempt" : "attempts"} used
            </span>
          ) : null}
          {a.relearnBy ? (
            <span data-relearn-goal={a.relearnGoalPassed ? "passed" : "open"}>
              {a.relearnGoalPassed ? "Relearning goal was " : "Goal: finish relearning by "}
              <LocalTime date={a.relearnBy} />
            </span>
          ) : null}
          {a.retakeBy && a.attemptsUsed > 0 ? (
            <span data-retake-window={a.retakeWindowClosed ? "closed" : "open"}>
              {/* Past it the student asks for the retake (Jon, Oct 14 2026), so not "closed". */}
              {a.retakeWindowClosed ? "Retake window ended " : "Retake by "}
              <LocalTime date={a.retakeBy} />
            </span>
          ) : a.retakeOpenUntil && a.state !== "in_progress" ? (
            <span data-retake-window="approved">
              Retake by <LocalTime date={a.retakeOpenUntil} />
            </span>
          ) : null}
        </p>
      </div>

      {a.retake &&
      a.attemptsUsed > 0 &&
      a.state !== "in_progress" &&
      a.state !== "awaiting_grade" ? (
        <section className="rounded-lg border border-border bg-card px-4 py-3" data-retake-panel>
          <h2 className="mb-2 text-sm font-medium">Retake by learning target</h2>
          <RetakePicker
            assignmentId={a.id}
            retake={a.retake}
            // On the path the step path below shows each target's steps (R5).
            checklist={checklist}
            steps={steps}
            onPath={!!a.path}
          />
        </section>
      ) : null}

      {pathView && a.path ? (
        <PathPanel
          assignmentId={a.id}
          view={pathView}
          retakeControl={retakeControl}
          relearningStarted={a.path.targets.some((t) => !!t.bundleId)}
          showOptional={a.type === "formative" && a.path.raises && a.path.required.length > 0}
        />
      ) : a.state === "upcoming" ? (
        <p className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          This opens <LocalTime date={a.opensAt} />. Check back then.
        </p>
      ) : a.state === "awaiting_grade" ? (
        <p
          className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-awaiting-grade
        >
          <Clock className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          Waiting for your grade. Your teacher is grading your written answers; your score and
          what&apos;s next show up here once they&apos;re done.
        </p>
      ) : c && correctionsBlock && a.state !== "in_progress" ? (
        <div
          className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-corrections-gate
        >
          <span className="mr-auto inline-flex items-center gap-2">
            <Lock className="size-4 text-muted-foreground" aria-hidden />
            {c.state === "submitted"
              ? "Your corrections are in. Your teacher will approve them or send them back."
              : c.state === "returned"
                ? a.correctionsRule === "to_full"
                  ? "Your teacher sent your corrections back. Revise and resubmit to raise this quiz to 100%."
                  : (closed || a.retakeWindowClosed) && attemptsLeftNow
                    ? "Your teacher sent your corrections back. Revise and resubmit before you can ask to retake."
                    : "Your teacher sent your corrections back. Revise and resubmit to unlock your next attempt."
                : // The to-do list's words (Jon, Oct 14 2026); a retake to go higher only while it's open.
                  `${correctionsWhy(a)}${
                    a.type === "formative" &&
                    a.correctionsCap &&
                    c.attemptNumber === 1 &&
                    a.correctionsRule !== "to_full" &&
                    !closed &&
                    !a.retakeWindowClosed &&
                    attemptsLeftNow
                      ? " Then retake it to go higher."
                      : ""
                  }${c.started > 0 ? ` ${correctionsProgress(c).label}.` : ""}`}
          </span>
          <Button
            size="lg"
            variant={c.state === "submitted" ? "outline" : "default"}
            nativeButton={false}
            render={<Link href={`/student/corrections/${c.attemptId}`} />}
          >
            {c.state === "submitted"
              ? "View corrections"
              : c.state === "returned"
                ? "Revise corrections"
                : correctionsActionLabel(c)}
          </Button>
        </div>
      ) : a.cycle === "relearning" && !a.retake && owedPractice.length ? (
        <div
          id="practice"
          className="flex scroll-mt-16 flex-col gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-practice-gate
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="mr-auto inline-flex items-start gap-2">
              <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span>
                Practice {targetList(owedPractice.map((t) => t.code))} {retakeGoal(a)}. You can try
                as many times as you like.
                {/* What counts, per target (Build my practice: 5 questions, or all it has). */}
                <span className="mt-1 flex flex-col text-muted-foreground">
                  {owedPractice.map((t) => (
                    <span key={t.targetId} data-practice-target={t.code}>
                      {t.code}: score {PRACTICE_PASS_PERCENT}% or better{" "}
                      {practiceSizeText(t.minQuestions)}
                      {t.best !== null ? ` · best so far ${Math.round(t.best)}%` : ""}
                    </span>
                  ))}
                </span>
              </span>
            </span>
            <Button size="lg" nativeButton={false} render={<Link href={practiceHref} />}>
              Practice
            </Button>
          </div>
          {practiceSets.length ? (
            <ul
              id="practice-sets"
              className="flex flex-col gap-2"
              aria-label="Your teacher's practice"
            >
              {practiceSets.map((s) => (
                <PracticeSetCard key={s.id} s={s} compact />
              ))}
            </ul>
          ) : null}
        </div>
      ) : a.cycle === "relearning" && (a.state === "relearning" || closed) ? (
        <p
          className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-relearning-gate
        >
          <Lock className="size-4 text-muted-foreground" aria-hidden />
          {closed
            ? "This test is closed. Finish the relearning checklist above for every target you're retaking, then you can ask your teacher to retake it."
            : "Finish the relearning checklist above for every target you're retaking. The retake unlocks on its own."}
        </p>
      ) : a.nextAttemptAt && a.state !== "in_progress" ? (
        <p className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          Your next attempt opens <LocalTime date={a.nextAttemptAt} />. Your teacher set a{" "}
          {a.retakeWaitHours}-hour wait between attempts.
          {a.state === "awaiting_unlock" ? " Your teacher also has to unlock it." : ""}
        </p>
      ) : a.state === "ask_to_retake" ? (
        // Jon, Oct 14 2026 (decisions 1–2): a closed test can still be retaken if the teacher says yes.
        <div
          className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-ask-to-retake={a.askCounts ? "counted" : "optional"}
        >
          <span className="mr-auto inline-flex items-start gap-2">
            <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              {closed
                ? `${
                    a.askCounts
                      ? "This test is closed, and you still need a retake on some targets. Ask your teacher to let you retake it."
                      : "This test is closed. Want a higher score? Ask your teacher to let you retake it."
                  } If they say yes, it opens just for you until the end of the next school day.`
                : // Past the cap's window on an open quiz (Jon, Oct 14 2026).
                  "The retake window for this quiz has ended. Want a higher score? Ask your teacher to let you retake it. If they say yes, you can retake it until the end of the next school day."}
            </span>
          </span>
          <RequestRetakeButton
            assignmentId={a.id}
            attemptNumber={a.attemptsUsed + 1}
            label="Ask to retake"
            primary={a.askCounts}
          />
        </div>
      ) : a.state === "awaiting_unlock" ? (
        <div
          className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm"
          data-unlock-gate
        >
          <span className="mr-auto inline-flex items-center gap-2">
            <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              {a.retakeRequested && a.status === "closed"
                ? "You asked to retake this test. Waiting on your teacher: if they say yes, it opens just for you until the end of the next school day."
                : a.retakeRequested && a.retakeWindowClosed
                  ? "You asked to retake this quiz. Waiting on your teacher: if they say yes, you can retake it until the end of the next school day."
                  : a.retakeRequested
                    ? `Your request for attempt ${a.attemptsUsed + 1} is in. Your teacher will approve it, usually in class.`
                    : `Your teacher opens each retake. Ask for attempt ${a.attemptsUsed + 1} here, or in class.`}
            </span>
          </span>
          {a.retakeRequested ? null : (
            <RequestRetakeButton assignmentId={a.id} attemptNumber={a.attemptsUsed + 1} />
          )}
        </div>
      ) : canStart ? (
        <StartForm
          assignmentId={a.id}
          needsCode={a.needsCode}
          resume={a.state === "in_progress"}
          paused={a.state === "in_progress" && a.paused}
          timeLimitMinutes={a.timeLimitMinutes}
          label={retaking ? "Start retake" : "Start"}
          intro={
            retaking && a.retake ? (
              a.retake.plan.selected.length ? (
                <p>
                  Your retake covers{" "}
                  {a.retake.targets
                    .filter((t) => a.retake!.plan.selected.includes(t.id))
                    .map((t) => t.code)
                    .join(", ")}{" "}
                  with new questions. Your highest score on each target counts.
                  {a.timeLimitMinutes
                    ? ` The clock runs for ${a.timeLimitMinutes} minutes once you start.`
                    : ""}
                </p>
              ) : (
                <p>Choose at least one target above to retake it.</p>
              )
            ) : a.type === "formative" && a.attemptsUsed > 0 ? (
              <p>
                Same quiz, new attempt. Your highest score counts.
                {a.timeLimitMinutes
                  ? ` The clock runs for ${a.timeLimitMinutes} minutes once you start.`
                  : ""}
              </p>
            ) : undefined
          }
        />
      ) : (
        <p className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          {a.status === "closed"
            ? "This assignment has closed."
            : a.state === "done" && a.retake && a.retake.plan.required.length === 0
              ? "All targets proficient. Nothing more to do here."
              : attemptsLeft === 0
                ? "You've used every attempt."
                : a.retakeWindowClosed
                  ? "Retakes on this quiz have closed."
                  : a.final?.basis === "corrections_to_full"
                    ? "Your corrections raised this quiz to 100%. Nothing more to do here."
                    : "Nothing more to do here."}
        </p>
      )}

      {attempts.length > 0 ? (
        <section className="rounded-lg border border-border bg-card">
          <h2 className="border-b border-border px-4 py-2 text-sm font-medium">Your attempts</h2>
          <ul className="divide-y divide-border">
            {attempts.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                <span className="font-medium">
                  Attempt {t.number}
                  {t.scope && a.retake
                    ? ` · retake ${a.retake.targets
                        .filter((x) => t.scope!.includes(x.id))
                        .map((x) => x.code)
                        .join(", ")}`
                    : ""}
                </span>
                <span className="text-muted-foreground">
                  {t.submittedAt ? <LocalTime date={t.submittedAt} /> : null}
                </span>
                <span className="ml-auto tabular">
                  {a.resultsReleased && t.score !== null && t.maxScore !== null
                    ? `${t.score} / ${t.maxScore} · ${Math.round(t.percent ?? 0)}%${t.status === "submitted" ? " so far" : ""}`
                    : "Submitted"}
                </span>
                {c && c.attemptId === t.id ? (
                  <Link
                    href={`/student/corrections/${t.id}`}
                    className="text-xs font-medium text-brand-deep hover:underline"
                  >
                    {c.state === "approved"
                      ? "Corrections approved"
                      : c.state === "submitted"
                        ? "Corrections submitted"
                        : c.state === "returned"
                          ? "Corrections returned"
                          : `Corrections · ${correctionsProgress(c).label}`}
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
          {a.resultsReleased && a.retake ? (
            <p className="flex flex-wrap items-center gap-1.5 border-t border-border px-4 py-2 text-xs text-muted-foreground">
              <span>Best per target:</span>
              {a.retake.targets.map((t) => (
                <TargetChip
                  key={t.id}
                  code={t.code}
                  percent={t.percent}
                  tone={t.required ? "required" : "default"}
                />
              ))}
            </p>
          ) : null}
          {a.resultsReleased && attempts.some((t) => t.status === "submitted") ? (
            <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
              Some answers are waiting for your teacher to grade them; the score will update.
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
