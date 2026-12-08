/**
 * Loading skeletons: what each page shows while its data loads (Jon, Dec 8 2026, "load with a
 * template like… Facebook"). Each template is the page's own layout drawn in grey shapes, with
 * one shimmer that sweeps across them all (`.bloom-bone` in globals.css). They replace the plain
 * grey bars of hardening plan H6.5 and keep its spoken "Loading" for screen readers.
 *
 * Every `loading.tsx` under `src/app` picks one of these. Widths are the page's own `max-w-*`, so
 * the real page fills in where the skeleton stood instead of jumping.
 */
import type { ReactNode } from "react";
import { cn } from "cn";

/** One grey shape. Size it with `className` (h-*, w-*, rounded-*). */
export function Bone({ className, dark = false }: { className?: string; dark?: boolean }) {
  return (
    <div
      aria-hidden
      className={cn("rounded-md", dark ? "bloom-bone-dark" : "bloom-bone", className)}
    />
  );
}

/** Lines of text: full lines, then a shorter last one. */
export function BoneText({ lines = 2, className }: { lines?: number; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-2", className)} aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <Bone key={i} className={cn("h-3", i === lines - 1 && lines > 1 ? "w-3/5" : "w-full")} />
      ))}
    </div>
  );
}

/** A white card like the page's cards, holding shapes. */
export function BoneCard({ children, className }: { children?: ReactNode; className?: string }) {
  return (
    <div
      aria-hidden
      className={cn("rounded-lg border border-border bg-card p-4 shadow-xs", className)}
    >
      {children}
    </div>
  );
}

const WIDTH = {
  md: "max-w-md",
  "2xl": "max-w-2xl",
  "3xl": "max-w-3xl",
  "4xl": "max-w-4xl",
  "5xl": "max-w-5xl",
  "6xl": "max-w-6xl",
  "7xl": "max-w-7xl",
} as const;
export type SkeletonWidth = keyof typeof WIDTH;

/** The page frame every template sits in: width, spacing, and the screen-reader "Loading". */
export function SkeletonPage({
  width = "6xl",
  children,
  className,
}: {
  width?: SkeletonWidth;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-skeleton
      className={cn("mx-auto flex w-full flex-col gap-5", WIDTH[width], className)}
    >
      <span className="sr-only">Loading…</span>
      {children}
    </div>
  );
}

/** Title, one line under it, and the page's main button on the right. */
export function HeaderBones({ back = false, action = true }: { back?: boolean; action?: boolean }) {
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      {back ? <Bone className="h-3.5 w-20" /> : null}
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-1 flex-col gap-2.5">
          <Bone className="h-7 w-64 max-w-[70%]" />
          <Bone className="h-3.5 w-96 max-w-[90%]" />
        </div>
        {action ? <Bone className="h-9 w-32 shrink-0 rounded-md" /> : null}
      </div>
    </div>
  );
}

/** A row in a list: a round badge, two lines of text, and a small button. */
function RowBones({ avatar = true }: { avatar?: boolean }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3.5" aria-hidden>
      {avatar ? <Bone className="size-9 shrink-0 rounded-full" /> : null}
      <div className="flex flex-1 flex-col gap-2">
        <Bone className="h-3.5 w-2/5" />
        <Bone className="h-3 w-1/4" />
      </div>
      <Bone className="hidden h-8 w-20 rounded-md sm:block" />
    </div>
  );
}

/** A page that is a list of rows in a card (results, grading, corrections, shared, settings). */
export function ListPageSkeleton({
  width = "6xl",
  rows = 6,
  back = false,
  action = true,
  avatars = true,
}: {
  width?: SkeletonWidth;
  rows?: number;
  back?: boolean;
  action?: boolean;
  avatars?: boolean;
}) {
  return (
    <SkeletonPage width={width}>
      <HeaderBones back={back} action={action} />
      <div className="flex gap-2" aria-hidden>
        <Bone className="h-9 w-56 rounded-md" />
        <Bone className="h-9 w-24 rounded-md" />
      </div>
      <BoneCard className="divide-y divide-border p-0">
        {Array.from({ length: rows }, (_, i) => (
          <RowBones key={i} avatar={avatars} />
        ))}
      </BoneCard>
    </SkeletonPage>
  );
}

/** Columns of cards by unit (Question banks, Assessments, Practice sets). */
export function BoardSkeleton({ columns = 4 }: { columns?: number }) {
  const cards = [2, 1, 3, 1];
  return (
    <SkeletonPage width="6xl">
      <HeaderBones />
      <Bone className="h-3.5 w-3/4" />
      <Bone className="h-3.5 w-48" />
      <div
        className="grid gap-3"
        style={{ gridTemplateColumns: `repeat(auto-fill, minmax(14rem, 1fr))` }}
        aria-hidden
      >
        {Array.from({ length: columns }, (_, c) => (
          <div key={c} className="flex flex-col gap-2 rounded-lg bg-muted/60 p-2">
            <Bone className="m-1 h-3 w-20" />
            {Array.from({ length: cards[c % cards.length] }, (_, i) => (
              <BoneCard key={i} className="flex flex-col gap-2 p-3">
                <Bone className="h-3.5 w-4/5" />
                <Bone className="h-3 w-2/5" />
              </BoneCard>
            ))}
          </div>
        ))}
      </div>
    </SkeletonPage>
  );
}

/** Cards in a grid (Courses, Classes, Skyward exports). */
export function CardGridSkeleton({
  width = "6xl",
  cards = 6,
}: {
  width?: SkeletonWidth;
  cards?: number;
}) {
  return (
    <SkeletonPage width={width}>
      <HeaderBones />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-hidden>
        {Array.from({ length: cards }, (_, i) => (
          <BoneCard key={i} className="flex flex-col gap-3">
            <div className="flex items-center gap-3">
              <Bone className="size-10 shrink-0 rounded-full" />
              <div className="flex flex-1 flex-col gap-2">
                <Bone className="h-4 w-3/5" />
                <Bone className="h-3 w-2/5" />
              </div>
            </div>
            <BoneText lines={2} />
          </BoneCard>
        ))}
      </div>
    </SkeletonPage>
  );
}

/** A table: header row and rows of cells (a class roster, an assignment's results, a gradebook). */
export function TableSkeleton({
  width = "6xl",
  rows = 8,
  columns = 5,
  back = true,
  panels = false,
}: {
  width?: SkeletonWidth;
  rows?: number;
  columns?: number;
  back?: boolean;
  /** Two cards above the table, as on a class page. */
  panels?: boolean;
}) {
  return (
    <SkeletonPage width={width}>
      <HeaderBones back={back} />
      {panels ? (
        <div className="grid gap-4 md:grid-cols-[3fr_2fr]" aria-hidden>
          <BoneCard className="flex flex-col gap-3">
            <Bone className="h-4 w-28" />
            <BoneText lines={2} />
            <Bone className="h-7 w-32" />
          </BoneCard>
          <BoneCard className="flex flex-col gap-3">
            <Bone className="h-4 w-32" />
            <BoneText lines={2} />
          </BoneCard>
        </div>
      ) : null}
      <BoneCard className="p-0" aria-hidden>
        <div
          className="grid gap-4 border-b border-border px-4 py-3"
          style={{ gridTemplateColumns: `2fr repeat(${columns - 1}, 1fr)` }}
        >
          {Array.from({ length: columns }, (_, i) => (
            <Bone key={i} className="h-3 w-16" />
          ))}
        </div>
        {Array.from({ length: rows }, (_, r) => (
          <div
            key={r}
            className="grid items-center gap-4 border-b border-border px-4 py-3 last:border-0"
            style={{ gridTemplateColumns: `2fr repeat(${columns - 1}, 1fr)` }}
          >
            <Bone className="h-3.5 w-3/4" />
            {Array.from({ length: columns - 1 }, (_, i) => (
              <Bone key={i} className="h-3.5 w-1/2" />
            ))}
          </div>
        ))}
      </BoneCard>
    </SkeletonPage>
  );
}

/** A page of stacked sections: a course, a bank, an assignment, a relearning page. */
export function DetailSkeleton({
  width = "6xl",
  sections = 3,
  tabs = false,
  back = true,
}: {
  width?: SkeletonWidth;
  sections?: number;
  tabs?: boolean;
  back?: boolean;
}) {
  return (
    <SkeletonPage width={width}>
      <HeaderBones back={back} />
      {tabs ? (
        <div className="flex gap-2" aria-hidden>
          {["w-20", "w-24", "w-16", "w-20"].map((w, i) => (
            <Bone key={i} className={cn("h-8 rounded-md", w)} />
          ))}
        </div>
      ) : null}
      {Array.from({ length: sections }, (_, i) => (
        <BoneCard key={i} className="flex flex-col gap-4">
          <Bone className="h-4 w-40" />
          <BoneText lines={i === 0 ? 3 : 2} />
          <div className="flex gap-2">
            <Bone className="h-8 w-28" />
            <Bone className="h-8 w-20" />
          </div>
        </BoneCard>
      ))}
    </SkeletonPage>
  );
}

/** A form or editor: fields on the left, a side panel on wide screens. */
export function EditorSkeleton({
  width = "6xl",
  side = true,
}: {
  width?: SkeletonWidth;
  side?: boolean;
}) {
  return (
    <SkeletonPage width={width}>
      <HeaderBones back />
      <div className={cn("grid gap-5", side && "lg:grid-cols-[1fr_20rem]")} aria-hidden>
        <BoneCard className="flex flex-col gap-5">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex flex-col gap-2">
              <Bone className="h-3 w-24" />
              <Bone className={cn("w-full rounded-md", i === 1 ? "h-24" : "h-9")} />
            </div>
          ))}
          <div className="flex justify-end gap-2">
            <Bone className="h-9 w-20" />
            <Bone className="h-9 w-28" />
          </div>
        </BoneCard>
        {side ? (
          <BoneCard className="flex flex-col gap-3 self-start">
            <Bone className="h-4 w-32" />
            <BoneText lines={3} />
            <Bone className="h-9 w-full" />
          </BoneCard>
        ) : null}
      </div>
    </SkeletonPage>
  );
}

/** A small centered form (password, join a class). */
export function FormSkeleton() {
  return (
    <SkeletonPage width="md">
      <Bone className="h-7 w-48" />
      <BoneCard className="flex flex-col gap-4">
        {[0, 1].map((i) => (
          <div key={i} className="flex flex-col gap-2">
            <Bone className="h-3 w-24" />
            <Bone className="h-9 w-full" />
          </div>
        ))}
        <Bone className="h-9 w-full" />
      </BoneCard>
    </SkeletonPage>
  );
}

/** One question at a time: the bar, "Question n of m", the question card, its choices. */
export function QuestionSkeleton({ bar = true }: { bar?: boolean }) {
  return (
    <SkeletonPage width="3xl" className="gap-4">
      {bar ? (
        <div
          className="flex h-11 items-center justify-between border-b border-border bg-card px-4"
          aria-hidden
        >
          <Bone className="h-4 w-56" />
          <div className="flex gap-3">
            <Bone className="h-4 w-12" />
            <Bone className="h-4 w-20" />
          </div>
        </div>
      ) : null}
      <div className="flex items-center gap-2" aria-hidden>
        <Bone className="h-3 w-24" />
        <Bone className="h-5 w-16 rounded-md" />
        <Bone className="ml-auto h-3 w-12" />
      </div>
      <BoneCard className="flex flex-col gap-4 px-5 py-5">
        <BoneText lines={2} />
        <div className="mt-1 flex flex-col gap-2">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="flex items-center gap-3 rounded-lg border border-border px-4 py-3"
            >
              <Bone className="size-8 shrink-0 rounded-full" />
              <Bone className={cn("h-3.5", ["w-2/5", "w-1/3", "w-1/2", "w-1/4"][i])} />
            </div>
          ))}
        </div>
      </BoneCard>
      <div className="flex items-center justify-between" aria-hidden>
        <Bone className="h-9 w-32" />
        <div className="flex gap-2">
          <Bone className="h-10 w-28" />
          <Bone className="h-10 w-24" />
        </div>
      </div>
    </SkeletonPage>
  );
}

/** The teacher home: greeting, the dark live panel, the to-do strip, the gradebook. */
export function TeacherHomeSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      data-skeleton
      className="mx-auto flex w-full max-w-[1400px] flex-col gap-6 md:px-4 md:pt-2 md:pb-8"
    >
      <span className="sr-only">Loading…</span>
      <div className="flex flex-wrap items-start justify-between gap-4" aria-hidden>
        <div className="flex flex-col gap-3">
          <Bone className="h-9 w-80 max-w-[80vw]" />
          <div className="flex gap-2">
            <Bone className="h-8 w-24 rounded-full" />
            <Bone className="h-8 w-32 rounded-full" />
          </div>
        </div>
        <BoneCard className="flex w-48 flex-col gap-3 rounded-2xl">
          <Bone className="h-3 w-full" />
          <Bone className="h-10 w-full rounded-lg" />
        </BoneCard>
      </div>
      <div className="flex flex-col gap-6 rounded-3xl bg-ink p-8" aria-hidden>
        <Bone dark className="h-4 w-44" />
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="flex flex-col gap-3">
            <Bone dark className="h-10 w-[28rem] max-w-[70vw]" />
            <Bone dark className="h-10 w-80 max-w-[60vw]" />
          </div>
          <div className="flex gap-8">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex flex-col gap-2">
                <Bone dark className="h-8 w-12" />
                <Bone dark className="h-3 w-14" />
              </div>
            ))}
          </div>
        </div>
        <Bone dark className="h-16 w-full rounded-xl" />
      </div>
      <BoneCard className="flex items-center gap-3 rounded-2xl px-6 py-5">
        <Bone className="size-5 rounded-full" />
        <Bone className="h-3.5 w-96 max-w-[50%]" />
        <div className="ml-auto hidden gap-2 md:flex">
          <Bone className="h-9 w-28 rounded-full" />
          <Bone className="h-9 w-36 rounded-full" />
          <Bone className="h-9 w-24 rounded-full" />
        </div>
      </BoneCard>
      <BoneCard className="flex flex-col gap-4 rounded-2xl px-7 py-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Bone className="h-7 w-36" />
          <div className="flex gap-2">
            <Bone className="h-10 w-44" />
            <Bone className="h-10 w-48 rounded-full" />
          </div>
        </div>
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Bone className="h-4 w-40" />
            <div className="flex flex-1 gap-1.5">
              {Array.from({ length: 8 }, (_, j) => (
                <Bone key={j} className="h-7 flex-1 rounded" />
              ))}
            </div>
          </div>
        ))}
      </BoneCard>
    </div>
  );
}

/** The student home: greeting, class chips, the dark "one thing first" panel, the list under it. */
export function StudentHomeSkeleton() {
  return (
    <div role="status" aria-live="polite" data-skeleton className="flex flex-col gap-7">
      <span className="sr-only">Loading…</span>
      <div className="flex flex-col gap-4" aria-hidden>
        <Bone className="h-10 w-96 max-w-[85vw]" />
        <div className="flex flex-wrap gap-2">
          <Bone className="h-11 w-60 rounded-full" />
          <Bone className="h-11 w-60 rounded-full" />
          <Bone className="h-11 w-28 rounded-full" />
        </div>
      </div>
      <div className="flex flex-col gap-6 rounded-3xl bg-ink p-6 sm:p-9" aria-hidden>
        <Bone dark className="h-7 w-48 rounded-full" />
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="flex flex-col gap-3">
            <Bone dark className="h-11 w-[30rem] max-w-[70vw]" />
            <Bone dark className="h-11 w-80 max-w-[60vw]" />
            <Bone dark className="mt-1 h-4 w-64" />
          </div>
          <Bone dark className="h-14 w-52 rounded-xl" />
        </div>
        {[0, 1].map((i) => (
          <div
            key={i}
            className="flex items-center justify-between rounded-xl bg-ink-raised px-5 py-5"
          >
            <div className="flex flex-col gap-2">
              <Bone dark className="h-3 w-36" />
              <Bone dark className="h-4 w-64 max-w-[50vw]" />
            </div>
            <Bone dark className="h-10 w-16 rounded-lg" />
          </div>
        ))}
      </div>
    </div>
  );
}
