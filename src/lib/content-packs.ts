/**
 * Content packs (Jon, Oct 2 2026): a quiz shipped in the repo under
 * content/packs/<name>/ (pack.json + questions.csv, pictures under
 * public/quiz-images/<name>/) that Bloom applies itself on deploy, right after
 * migrations. Each pack applies once: its name is recorded in content_packs.
 *
 * Applying a pack: find the teacher by email and their course by name, create
 * the bank if missing, import the CSV through the same importer the Import page
 * uses, build a published assessment from the imported questions in CSV order
 * (a summative gets one section per learning target), and assign it to the named classes with the given attempt policy.
 *
 * A pack can also ship a relearning activity (Jon, Oct 6 2026: "you can just do
 * the adding for me"): `activity` names an interactive page Bloom hosts under
 * public/activities/ (or a video / link), the learning targets it satisfies by
 * code, and whether it is published. Such a pack needs no bank or CSV.
 *
 * Practice packs (Jon, Oct 13 2026: a bank of about 50 per learning target):
 * `practiceSet` publishes a set that deals from the pack's bank, and the
 * activity can be a reading or guided notes written right in the pack.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { parseCsvRecords } from "@/lib/csv";
import { parseQuestionRecords } from "@/lib/import/question-csv";
import { finalizeAttempt } from "@/lib/attempts";
import { commitImport } from "@/lib/import/question-import";
import { insertTargetSections, insertTargetSectionsWrittenLast } from "@/lib/target-sections";
import { relearningIssues, type PackRelearning } from "@/lib/relearning-pack";
import { writeRelearningOption } from "@/lib/relearning-write";

export type { PackRelearning } from "@/lib/relearning-pack";

export type PackDefinition = {
  name: string;
  /**
   * Bump to ship corrections to a pack that already applied (Jon, Oct 13 2026).
   * Each revision applies once: questions update in place by external_id (new
   * versions), and the set and activity are found by title and updated.
   */
  revision?: number;
  /**
   * With a later `revision`: the external_ids that revision changes (Jon, Nov 19 2026: one
   * question on the Unit 3 Test reworded). A question already in the bank and not listed is left
   * as it is, so it keeps its version and its results stay on one row. A database that never had
   * the pack still imports every row.
   */
  revisionOnly?: string[];
  teacherEmail: string;
  course: string;
  /**
   * The course unit (by name, e.g. "Unit 2 · Biochemistry") the bank and the
   * assessment shelve under on the Banks and Assessments pages. The CSV's unit
   * column creates it when the course does not have it yet.
   */
  unit?: string;
  /** The bank the CSV imports into; absent for an activity-only pack. */
  bank?: string;
  /**
   * Build the assessment from questions already in `bank`, by external_id, in this order, and
   * import nothing (the pack has no questions.csv). Jon, Dec 8 2026: Lab Practical II split into
   * 2.1 before Christmas break and 2.2 after, on the same questions as the complete practical, so
   * every result stays on one question row. Applied only once every listed question is live in the
   * bank; otherwise the pack is skipped and tried again next deploy.
   */
  fromBank?: string[];
  /** Earlier names this pack's bank went by; a bank still using one is renamed to `bank` on deploy. */
  formerBankNames?: string[];
  /**
   * The CSV is the whole bank (Jon, Nov 11 2026: new Unit 3 learning targets). After the import,
   * a live question in the bank that came from a CSV (it has an external_id) and is not in this
   * one is archived, the way an old version is. Questions the teacher wrote by hand are left alone.
   */
  replaceBank?: boolean;
  assessment?: {
    title: string;
    /** Earlier titles; an assessment still using one is renamed to `title` on deploy. */
    formerTitles?: string[];
    type: "practice" | "formative" | "summative";
    /**
     * The type the pack first built it as (Jon, Dec 8 2026: the lab practicals belong under Tests,
     * not Quizzes). An assessment still this type is changed to `type` on deploy; a summative made
     * this way is split into target sections by the deploy's next step (scripts/summative-targets.ts).
     */
    formerType?: "practice" | "formative" | "summative";
    instructions?: string;
    /** Attempts the assign dialog starts from; default 3 on a formative, none otherwise. */
    attemptLimit?: number;
    /**
     * Summative only (Jon, Dec 2 2026): the extended responses come after every auto-graded
     * question, in their own target sections at the end, instead of inside each target's section.
     */
    writtenLast?: boolean;
    /**
     * Summative only (Jon, Oct 30 2026): target code → the pool a targeted retake of that
     * target's section draws fresh questions from. Set on every deploy for a section that has
     * no retake pool yet, so a choice made in the builder is never overwritten.
     */
    retakePools?: Record<string, string>;
    /** Questions a retake draws per target from its retake pool; default 10. */
    retakeDrawCount?: number;
    /**
     * Formative or practice only (Jon, Dec 8 2026: three picture questions added to the live Unit 5
     * mitosis quiz). When the assessment already exists, questions this apply imported that are not
     * on it yet go at the end of its last section, and its instructions are reset to the pack's.
     * Questions already on it, and any the teacher removed in the builder that this apply did not
     * import, are left as they are. Pair it with a revision and revisionOnly listing the new rows.
     */
    addNewQuestions?: boolean;
  };
  assign?: {
    class: string;
    attemptsAllowed?: number | null;
    retakeWaitHours?: number;
    retakesNeedUnlock?: boolean;
  }[];
  /**
   * Open the bank for "Build my practice" (Jon, Oct 13 2026): students may be
   * dealt its questions on their own. Leave unset for test and retake banks.
   */
  openPractice?: boolean;
  /**
   * Learning targets to create or update in the course before the CSV imports,
   * matched by code (Anatomy practice packs, Oct 13 2026). The unit is created
   * when the course does not have it yet.
   */
  targets?: { unit: string; code: string; title: string; description?: string }[];
  /** A practice set that deals a fresh hand from the pack's bank each attempt. */
  practiceSet?: {
    title: string;
    /** Earlier titles; a set still using one is found and renamed instead of a second set made. */
    formerTitles?: string[];
    description?: string;
    /** Questions per attempt; the deal balances easy, medium, and hard. */
    drawCount: number;
    /** Learning-target codes in this course; unknown codes are reported, not created. */
    targets: string[];
    /** Default true; a published set shows in the student Practice tab. */
    published?: boolean;
  };
  /** A relearning activity to create for the teacher in this course. */
  activity?: {
    /**
     * Defaults to "interactive": a page under public/activities/ or a full
     * https link. "reading" and "guided_notes" carry their text in `content`.
     */
    kind?: "interactive" | "video" | "link" | "reading" | "guided_notes";
    title: string;
    /** Earlier titles; an activity still using one is found and renamed instead of a second one made. */
    formerTitles?: string[];
    /** Required for interactive, video, and link. */
    url?: string;
    /** Shown to students before they start (the editor's "Instructions for students"). */
    instructions?: string;
    /** The reading itself (Bloom rich text; blank lines split paragraphs). Wins over `instructions`. */
    content?: string;
    /** Guided notes only: 2–5 prompts the student answers. */
    prompts?: string[];
    /** Learning-target codes in this course, e.g. ["U2"]; unknown codes are reported, not created. */
    targets: string[];
    /** Default true; a published activity shows in the student Practice tab. */
    published?: boolean;
  };
  /** Read · Watch · Do options (relearning revamp R4): one per target and mode. */
  relearning?: PackRelearning[];
  /**
   * Answer-key fixes for tests already taken (Jon, Nov 19 2026: a confusing fill-in on the Unit 3
   * Test). Editing a question makes a new version, and finished attempts stay on the version they
   * were served, so a key edit never reaches them. A key fix instead widens the key **in place**
   * on every version of the question (found by external_id in the pack's bank) and re-scores every
   * finished attempt that was served one. Each fix applies once, recorded as `<pack>#<id>`;
   * manual scores are kept, as with Regrade.
   */
  keyFixes?: PackKeyFix[];
};

export type PackKeyFix = {
  /** Names the fix in content_packs; never reuse one. */
  id: string;
  externalId: string;
  /** Fill-in only: more answers to accept, as the editor lists them. */
  alsoAccept?: string[];
  /**
   * Fill-in only: regular expressions; a cleaned answer (trimmed, spaces collapsed, lower case)
   * that matches one in full is accepted.
   */
  alsoAcceptPatterns?: string[];
};

export type PackOutcome =
  | { name: string; status: "applied"; summary: Record<string, unknown> }
  | { name: string; status: "already_applied"; renamed: string[] }
  | { name: string; status: "skipped"; reason: string };

const key = (s: string) => s.trim().toLowerCase();

/** The name a pack's application is recorded under: revision 1 keeps the bare name. */
export function appliedName(def: Pick<PackDefinition, "name" | "revision">): string {
  return def.revision && def.revision > 1 ? `${def.name}@r${def.revision}` : def.name;
}

/** Every pack folder under content/packs, in name order. */
export function listPacks(root = join(process.cwd(), "content", "packs")): PackDefinition[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "pack.json")))
    .map((d) => {
      const def = JSON.parse(
        readFileSync(join(root, d.name, "pack.json"), "utf8")
      ) as PackDefinition;
      return { ...def, name: def.name || d.name };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The pack file is the source of truth for names. If the teacher's bank (or
 * assessment) still carries one of the former names listed in the pack, rename
 * it to the current one. Runs on every deploy, applied pack or not, and does
 * nothing once the names match (or if the teacher already has one by the new name).
 */
async function syncNames(def: PackDefinition, teacherId: string): Promise<string[]> {
  const renamed: string[] = [];
  const bankName = def.bank;
  const former = (def.formerBankNames ?? []).map(key).filter((n) => n !== key(bankName ?? ""));
  if (bankName && former.length) {
    const current = await db.query.questionBanks.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.questionBanks.ownerId, teacherId),
        sql`lower(${schema.questionBanks.name}) = ${key(bankName)}`
      ),
    });
    const old = current
      ? null
      : await db.query.questionBanks.findFirst({
          columns: { id: true, name: true },
          where: and(
            eq(schema.questionBanks.ownerId, teacherId),
            sql`lower(${schema.questionBanks.name}) in ${former}`
          ),
        });
    if (old) {
      await db
        .update(schema.questionBanks)
        .set({ name: bankName })
        .where(eq(schema.questionBanks.id, old.id));
      renamed.push(`bank "${old.name}" → "${bankName}"`);
    }
  }
  const a = def.assessment;
  const formerTitles = (a?.formerTitles ?? []).map(key).filter((t) => a && t !== key(a.title));
  if (a && formerTitles.length) {
    const current = await db.query.assessments.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.assessments.ownerId, teacherId),
        sql`lower(${schema.assessments.title}) = ${key(a.title)}`
      ),
    });
    const old = current
      ? null
      : await db.query.assessments.findFirst({
          columns: { id: true, title: true },
          where: and(
            eq(schema.assessments.ownerId, teacherId),
            sql`lower(${schema.assessments.title}) in ${formerTitles}`
          ),
        });
    if (old) {
      await db
        .update(schema.assessments)
        .set({ title: a.title })
        .where(eq(schema.assessments.id, old.id));
      renamed.push(`assessment "${old.title}" → "${a.title}"`);
    }
  }
  if (a?.formerType && a.formerType !== a.type) {
    const changed = await db
      .update(schema.assessments)
      .set({ type: a.type })
      .where(
        and(
          eq(schema.assessments.ownerId, teacherId),
          sql`lower(${schema.assessments.title}) = ${key(a.title)}`,
          eq(schema.assessments.type, a.formerType)
        )
      )
      .returning({ id: schema.assessments.id });
    if (changed.length) renamed.push(`assessment "${a.title}" ${a.formerType} → ${a.type}`);
  }
  return renamed;
}

export async function applyPack(
  def: PackDefinition,
  root = join(process.cwd(), "content", "packs")
): Promise<PackOutcome> {
  const teacher = await db.query.users.findFirst({
    columns: { id: true },
    where: sql`lower(${schema.users.email}) = ${key(def.teacherEmail)}`,
  });
  if (!teacher)
    return { name: def.name, status: "skipped", reason: `no teacher ${def.teacherEmail}` };

  const renamed = await syncNames(def, teacher.id);
  const done = await db.query.contentPacks.findFirst({
    where: eq(schema.contentPacks.name, appliedName(def)),
  });
  if (done) {
    renamed.push(...(await syncRetakePools(def, teacher.id)));
    renamed.push(...(await applyKeyFixes(def, teacher.id)));
    return { name: def.name, status: "already_applied", renamed };
  }
  const course = await db.query.courses.findFirst({
    columns: { id: true, name: true },
    where: and(
      eq(schema.courses.ownerId, teacher.id),
      sql`lower(${schema.courses.name}) = ${key(def.course)}`
    ),
  });
  if (!course) return { name: def.name, status: "skipped", reason: `no course "${def.course}"` };

  const summary: Record<string, unknown> = {};
  const errors: string[] = [];
  if (def.targets?.length) summary.targets = await upsertTargets(def.targets, course.id);
  if (def.bank)
    Object.assign(summary, await applyQuiz(def, def.bank, teacher.id, course.id, root, errors));
  if (def.practiceSet) {
    const bankId = summary.bankId as string | undefined;
    if (bankId)
      summary.practiceSet = await applyPracticeSet(
        def.practiceSet,
        bankId,
        teacher.id,
        course.id,
        errors
      );
    else errors.push("practiceSet needs the pack's bank; no set made");
  }
  if (def.activity)
    summary.activity = await applyActivity(def.activity, teacher.id, course.id, errors);
  if (def.relearning?.length)
    summary.relearning = await applyRelearning(def.relearning, teacher.id, course.id, errors);
  const retakePools = await syncRetakePools(def, teacher.id);
  if (retakePools.length) summary.retakePools = retakePools;
  const keyFixes = await applyKeyFixes(def, teacher.id);
  if (keyFixes.length) summary.keyFixes = keyFixes;
  summary.errors = errors;
  await db.insert(schema.contentPacks).values({ name: appliedName(def), summary });
  return { name: def.name, status: "applied", summary };
}

/**
 * The pack's `keyFixes`, each once: widen a fill-in's key in place on every version of the
 * question, then re-score the finished attempts that were served one (`finalizeAttempt`, the same
 * path as Regrade, so manual scores stand and final scores are recomputed). A fix whose question
 * is not found, or is not a fill-in, is reported and tried again next deploy.
 */
async function applyKeyFixes(def: PackDefinition, teacherId: string): Promise<string[]> {
  if (!def.keyFixes?.length || !def.bank) return [];
  const out: string[] = [];
  for (const fix of def.keyFixes) {
    const name = `${def.name}#${fix.id}`;
    const done = await db.query.contentPacks.findFirst({
      columns: { name: true },
      where: eq(schema.contentPacks.name, name),
    });
    if (done) continue;
    const bank = await db.query.questionBanks.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.questionBanks.ownerId, teacherId),
        sql`lower(${schema.questionBanks.name}) = ${key(def.bank)}`
      ),
    });
    const current = bank
      ? await db.query.questions.findFirst({
          columns: { id: true, previousVersionId: true },
          where: and(
            eq(schema.questions.bankId, bank.id),
            sql`lower(${schema.questions.externalId}) = ${key(fix.externalId)}`
          ),
        })
      : undefined;
    if (!current) {
      out.push(`key fix ${fix.id}: question ${fix.externalId} not found`);
      continue;
    }
    // Every version: the one students were served may be an earlier one.
    const ids = [current.id];
    for (let prev = current.previousVersionId; prev && !ids.includes(prev);) {
      ids.push(prev);
      const row = await db.query.questions.findFirst({
        columns: { previousVersionId: true },
        where: eq(schema.questions.id, prev),
      });
      prev = row?.previousVersionId ?? null;
    }
    const versions = await db
      .select({
        id: schema.questions.id,
        type: schema.questions.type,
        gradingConfig: schema.questions.gradingConfig,
      })
      .from(schema.questions)
      .where(inArray(schema.questions.id, ids));
    if (versions.some((v) => v.type !== "fill_blank")) {
      out.push(`key fix ${fix.id}: ${fix.externalId} is not a fill-in`);
      continue;
    }
    const merge = (a: string[] | undefined, b: string[] | undefined) => [
      ...new Set([...(a ?? []), ...(b ?? [])]),
    ];
    for (const v of versions) {
      const cfg = (v.gradingConfig ?? { acceptedAnswers: [] }) as {
        acceptedAnswers: string[];
        acceptedPatterns?: string[];
        caseSensitive?: boolean;
      };
      const acceptedPatterns = merge(cfg.acceptedPatterns, fix.alsoAcceptPatterns);
      await db
        .update(schema.questions)
        .set({
          gradingConfig: {
            ...cfg,
            acceptedAnswers: merge(cfg.acceptedAnswers, fix.alsoAccept),
            ...(acceptedPatterns.length ? { acceptedPatterns } : {}),
          },
        })
        .where(eq(schema.questions.id, v.id));
    }
    const attempts = await db
      .selectDistinct({ id: schema.attempts.id, submittedAt: schema.attempts.submittedAt })
      .from(schema.attempts)
      .innerJoin(schema.responses, eq(schema.responses.attemptId, schema.attempts.id))
      .where(
        and(inArray(schema.responses.questionId, ids), ne(schema.attempts.status, "in_progress"))
      );
    let failed = 0;
    for (const a of attempts) {
      try {
        await finalizeAttempt(a.id, a.submittedAt ?? new Date());
      } catch (e) {
        failed++;
        console.error(`[packs] ${name}: attempt ${a.id} not re-scored:`, e);
      }
    }
    const summary = { versions: ids.length, attempts: attempts.length, failed };
    // Recorded only when every attempt was re-scored, so a partial run repeats next deploy
    // (the key merge and the re-score are both safe to repeat).
    if (!failed) await db.insert(schema.contentPacks).values({ name, summary });
    out.push(
      `key fix ${fix.id}: re-scored ${attempts.length - failed} of ${attempts.length} attempts on ${fix.externalId}`
    );
  }
  return out;
}

/**
 * Point the pack's summative sections at their retake pools (`assessment.retakePools`): a section
 * whose target code is listed and that has no retake pool yet gets the named pool (a pool on the
 * assessment's course) and the draw count. Runs on every deploy; returns what it set.
 */
async function syncRetakePools(def: PackDefinition, teacherId: string): Promise<string[]> {
  const a = def.assessment;
  if (!a?.retakePools || a.type !== "summative") return [];
  const assessment = await db.query.assessments.findFirst({
    columns: { id: true, courseId: true },
    where: and(
      eq(schema.assessments.ownerId, teacherId),
      sql`lower(${schema.assessments.title}) = ${key(a.title)}`
    ),
  });
  if (!assessment?.courseId) return [];
  const sections = await db
    .select({ id: schema.assessmentSections.id, code: schema.learningTargets.code })
    .from(schema.assessmentSections)
    .innerJoin(
      schema.learningTargets,
      eq(schema.learningTargets.id, schema.assessmentSections.learningTargetId)
    )
    .where(
      and(
        eq(schema.assessmentSections.assessmentId, assessment.id),
        isNull(schema.assessmentSections.retakePoolId)
      )
    );
  const set: string[] = [];
  for (const s of sections) {
    const poolName = a.retakePools[s.code];
    if (!poolName) continue;
    const pool = await db.query.questionPools.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.questionPools.courseId, assessment.courseId),
        sql`lower(${schema.questionPools.name}) = ${key(poolName)}`
      ),
    });
    if (!pool) continue;
    await db
      .update(schema.assessmentSections)
      .set({ retakePoolId: pool.id, retakeDrawCount: a.retakeDrawCount ?? 10 })
      .where(eq(schema.assessmentSections.id, s.id));
    set.push(`${s.code} retake → "${poolName}"`);
  }
  return set;
}

/**
 * Put the imported questions that are not on the assessment yet at the end of its last section
 * (`addNewQuestions`), and reset its instructions to the pack's.
 */
async function addNewQuestions(
  assessmentId: string,
  questionIds: string[],
  instructions: string | undefined
): Promise<void> {
  const sections = await db
    .select({ id: schema.assessmentSections.id })
    .from(schema.assessmentSections)
    .where(eq(schema.assessmentSections.assessmentId, assessmentId))
    .orderBy(asc(schema.assessmentSections.sortOrder));
  const last = sections.at(-1);
  if (!last) return;
  const on = await db
    .select({
      questionId: schema.assessmentQuestions.questionId,
      sortOrder: schema.assessmentQuestions.sortOrder,
      sectionId: schema.assessmentQuestions.sectionId,
    })
    .from(schema.assessmentQuestions)
    .where(
      inArray(
        schema.assessmentQuestions.sectionId,
        sections.map((x) => x.id)
      )
    );
  const have = new Set(on.map((q) => q.questionId));
  const fresh = questionIds.filter((id) => !have.has(id));
  if (fresh.length) {
    const next =
      Math.max(-1, ...on.filter((q) => q.sectionId === last.id).map((q) => q.sortOrder)) + 1;
    await db
      .insert(schema.assessmentQuestions)
      .values(
        fresh.map((questionId, i) => ({ sectionId: last.id, questionId, sortOrder: next + i }))
      );
  }
  if (instructions !== undefined)
    await db
      .update(schema.assessments)
      .set({ instructions })
      .where(eq(schema.assessments.id, assessmentId));
}

/** Create or update the pack's learning targets (by code) and their units (by name). */
async function upsertTargets(
  targets: NonNullable<PackDefinition["targets"]>,
  courseId: string
): Promise<{ created: number; updated: number }> {
  const units = await db.query.units.findMany({
    columns: { id: true, name: true },
    where: eq(schema.units.courseId, courseId),
  });
  const existing = await db.query.learningTargets.findMany({
    columns: { id: true, code: true },
    where: eq(schema.learningTargets.courseId, courseId),
  });
  let created = 0;
  let updated = 0;
  for (const [i, t] of targets.entries()) {
    let unit = units.find((u) => key(u.name) === key(t.unit));
    if (!unit) {
      [unit] = await db
        .insert(schema.units)
        .values({ courseId, name: t.unit.trim(), sortOrder: units.length })
        .returning({ id: schema.units.id, name: schema.units.name });
      units.push(unit);
    }
    const values = {
      title: t.title,
      description: t.description ?? null,
      unitId: unit.id,
    };
    const found = existing.find((e) => key(e.code) === key(t.code));
    if (found) {
      // A target that already exists keeps its place in the course's list; only its wording changes.
      await db
        .update(schema.learningTargets)
        .set(values)
        .where(eq(schema.learningTargets.id, found.id));
      updated++;
    } else {
      const [row] = await db
        .insert(schema.learningTargets)
        .values({ courseId, code: t.code.trim(), ...values, sortOrder: 100 + i })
        .returning({ id: schema.learningTargets.id, code: schema.learningTargets.code });
      existing.push(row);
      created++;
    }
  }
  return { created, updated };
}

/** The quiz half of a pack: bank, CSV import, published assessment, assignments. */
async function applyQuiz(
  def: PackDefinition,
  bankName: string,
  teacherId: string,
  courseId: string,
  root: string,
  errors: string[]
): Promise<Record<string, unknown>> {
  let bank = await db.query.questionBanks.findFirst({
    columns: { id: true },
    where: and(
      eq(schema.questionBanks.ownerId, teacherId),
      sql`lower(${schema.questionBanks.name}) = ${key(bankName)}`
    ),
  });
  if (!bank && def.fromBank) throw new Error(`no bank "${bankName}" to build from`);
  if (!bank) {
    [bank] = await db
      .insert(schema.questionBanks)
      .values({ ownerId: teacherId, courseId, name: bankName, openPractice: !!def.openPractice })
      .returning({ id: schema.questionBanks.id });
  } else if (def.openPractice) {
    await db
      .update(schema.questionBanks)
      .set({ openPractice: true })
      .where(eq(schema.questionBanks.id, bank.id));
  }

  if (def.fromBank) {
    const live = await liveByExternalId(bank.id, def.fromBank);
    const missing = def.fromBank.filter((e) => !live.has(key(e)));
    if (missing.length) throw new Error(`not in bank "${bankName}": ${missing.join(", ")}`);
    const questionIds = def.fromBank.map((e) => live.get(key(e))!);
    return {
      bankId: bank.id,
      questions: questionIds.length,
      ...(await buildAssessment(def, bank.id, teacherId, courseId, questionIds, errors)),
    };
  }

  const csvText = readFileSync(join(root, def.name, "questions.csv"), "utf8");
  const { records } = parseCsvRecords(csvText);
  let rows = parseQuestionRecords(records);
  if (def.revisionOnly) {
    const only = new Set(def.revisionOnly.map(key));
    const live = await db
      .select({ externalId: schema.questions.externalId })
      .from(schema.questions)
      .where(
        and(
          eq(schema.questions.bankId, bank.id),
          eq(schema.questions.isArchived, false),
          isNotNull(schema.questions.externalId)
        )
      );
    const have = new Set(live.map((q) => key(q.externalId!)));
    rows = rows.filter(
      (r) => !r.externalId || only.has(key(r.externalId)) || !have.has(key(r.externalId))
    );
  }
  const result = await commitImport(bank.id, rows);
  const questionIds = result.rows.flatMap((r) => (r.questionId ? [r.questionId] : []));
  errors.push(...result.rows.filter((r) => r.error).map((r) => `line ${r.line}: ${r.error}`));

  // The CSV is the whole bank: retire what it no longer lists. Skipped when a row failed, so a
  // bad import never empties a bank.
  let retired = 0;
  if (def.replaceBank && questionIds.length && !result.rows.some((r) => r.error)) {
    const keep = new Set(rows.flatMap((r) => (r.externalId ? [key(r.externalId)] : [])));
    const live = await db
      .select({ id: schema.questions.id, externalId: schema.questions.externalId })
      .from(schema.questions)
      .where(
        and(
          eq(schema.questions.bankId, bank.id),
          eq(schema.questions.isArchived, false),
          isNotNull(schema.questions.externalId)
        )
      );
    const gone = live.filter((q) => !keep.has(key(q.externalId!))).map((q) => q.id);
    if (gone.length)
      await db
        .update(schema.questions)
        .set({ isArchived: true, externalId: null })
        .where(inArray(schema.questions.id, gone));
    retired = gone.length;
  }

  return {
    bankId: bank.id,
    imported: result.counts,
    questions: questionIds.length,
    ...(def.replaceBank ? { retired } : {}),
    ...(await buildAssessment(def, bank.id, teacherId, courseId, questionIds, errors)),
  };
}

/** The live question for each external_id in the bank (an old version has lost its external_id). */
async function liveByExternalId(bankId: string, externalIds: string[]) {
  const rows = externalIds.length
    ? await db
        .select({ id: schema.questions.id, externalId: schema.questions.externalId })
        .from(schema.questions)
        .where(
          and(
            eq(schema.questions.bankId, bankId),
            eq(schema.questions.isArchived, false),
            inArray(sql`lower(${schema.questions.externalId})`, externalIds.map(key))
          )
        )
    : [];
  return new Map(rows.map((r) => [key(r.externalId!), r.id]));
}

/**
 * Shelve the bank and the assessment under the pack's unit, make or update the assessment from
 * `questionIds` in order, and assign it to the pack's classes.
 */
async function buildAssessment(
  def: PackDefinition,
  bankId: string,
  teacherId: string,
  courseId: string,
  questionIds: string[],
  errors: string[]
): Promise<{ unitId: string | null; assessmentId: string | null; assignedTo: string[] }> {
  // The shelf: resolved after the import so a unit the CSV just created counts.
  let unitId: string | null = null;
  if (def.unit) {
    const unit = await db.query.units.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.units.courseId, courseId),
        sql`lower(${schema.units.name}) = ${key(def.unit)}`
      ),
    });
    if (unit) unitId = unit.id;
    else
      errors.push(`unit "${def.unit}" not found in the course; bank and assessment left unshelved`);
  }
  if (unitId)
    await db
      .update(schema.questionBanks)
      .set({ unitId })
      .where(and(eq(schema.questionBanks.id, bankId), isNull(schema.questionBanks.unitId)));

  let assessmentId: string | null = null;
  const assignments: string[] = [];
  if (def.assessment && questionIds.length) {
    const existing = await db.query.assessments.findFirst({
      columns: { id: true },
      where: and(
        eq(schema.assessments.ownerId, teacherId),
        sql`lower(${schema.assessments.title}) = ${key(def.assessment.title)}`
      ),
    });
    if (existing) {
      assessmentId = existing.id;
      // A revision made new versions: the pack's assessment follows its questions to them, so
      // the next student is served the corrected question. Attempts already taken keep the
      // version they were served.
      const updated = await db
        .select({ id: schema.questions.id, previous: schema.questions.previousVersionId })
        .from(schema.questions)
        .where(
          and(
            inArray(schema.questions.id, questionIds),
            isNotNull(schema.questions.previousVersionId)
          )
        );
      if (updated.length) {
        const sections = await db
          .select({ id: schema.assessmentSections.id })
          .from(schema.assessmentSections)
          .where(eq(schema.assessmentSections.assessmentId, existing.id));
        for (const q of updated)
          if (sections.length)
            await db
              .update(schema.assessmentQuestions)
              .set({ questionId: q.id })
              .where(
                and(
                  eq(schema.assessmentQuestions.questionId, q.previous!),
                  inArray(
                    schema.assessmentQuestions.sectionId,
                    sections.map((x) => x.id)
                  )
                )
              );
      }
      if (def.assessment.addNewQuestions) {
        if (def.assessment.type === "summative")
          errors.push("addNewQuestions works on a formative or practice assessment; nothing added");
        else await addNewQuestions(existing.id, questionIds, def.assessment.instructions);
      }
      if (unitId)
        await db
          .update(schema.assessments)
          .set({ unitId })
          .where(and(eq(schema.assessments.id, existing.id), isNull(schema.assessments.unitId)));
    } else {
      const [a] = await db
        .insert(schema.assessments)
        .values({
          ownerId: teacherId,
          courseId,
          unitId,
          type: def.assessment.type,
          title: def.assessment.title,
          instructions: def.assessment.instructions ?? null,
          attemptLimit:
            def.assessment.attemptLimit ?? (def.assessment.type === "formative" ? 3 : null),
          isPublished: true,
        })
        .returning({ id: schema.assessments.id });
      assessmentId = a.id;
      // A summative is one section per learning target (PLAN.md §3.4): its targets score it,
      // decide its corrections, and scope its retake (Jon, Oct 20 2026).
      if (def.assessment.type === "summative") {
        if (def.assessment.writtenLast) await insertTargetSectionsWrittenLast(a.id, questionIds);
        else await insertTargetSections(a.id, questionIds);
      } else {
        const [sec] = await db
          .insert(schema.assessmentSections)
          .values({ assessmentId: a.id, title: "Questions", sortOrder: 0 })
          .returning({ id: schema.assessmentSections.id });
        await db
          .insert(schema.assessmentQuestions)
          .values(
            questionIds.map((questionId, i) => ({ sectionId: sec.id, questionId, sortOrder: i }))
          );
      }
    }
    for (const target of def.assign ?? []) {
      const cls = await db.query.classes.findFirst({
        columns: { id: true, name: true },
        where: and(
          eq(schema.classes.ownerId, teacherId),
          sql`lower(${schema.classes.name}) = ${key(target.class)}`
        ),
      });
      if (!cls) {
        errors.push(`class "${target.class}" not found; not assigned`);
        continue;
      }
      const already = await db.query.assignments.findFirst({
        columns: { id: true },
        where: and(
          eq(schema.assignments.assessmentId, assessmentId),
          eq(schema.assignments.classId, cls.id)
        ),
      });
      if (already) continue;
      await db.insert(schema.assignments).values({
        ownerId: teacherId,
        assessmentId,
        classId: cls.id,
        attemptsAllowed: target.attemptsAllowed === undefined ? 3 : target.attemptsAllowed,
        retakeWaitHours: target.retakeWaitHours ?? 0,
        retakesNeedUnlock: target.retakesNeedUnlock ?? false,
      });
      assignments.push(cls.name);
    }
  }

  return { unitId, assessmentId, assignedTo: assignments };
}

/** A set's or an activity's title and its former ones, for finding the row a pack made earlier. */
const titlesOf = (x: { title: string; formerTitles?: string[] }) => [
  ...new Set([x.title, ...(x.formerTitles ?? [])].map(key)),
];

/** Course targets matching the listed codes; unknown codes are reported. */
async function resolveTargets(
  codes: string[],
  courseId: string,
  errors: string[]
): Promise<string[]> {
  const targets = await db.query.learningTargets.findMany({
    columns: { id: true, code: true },
    where: eq(schema.learningTargets.courseId, courseId),
  });
  const wanted = codes.map(key);
  for (const code of codes)
    if (!targets.some((t) => key(t.code) === key(code)))
      errors.push(`learning target "${code}" not found in the course; not tagged`);
  return targets.filter((t) => wanted.includes(key(t.code))).map((t) => t.id);
}

/**
 * The practice half of a pack: a set that deals `drawCount` from the bank.
 * Reuses the teacher's set in this course with the same title, pointing it at
 * the bank; publishes only when a target is tagged, so the set lands where
 * the retake gates look for it.
 */
async function applyPracticeSet(
  ps: NonNullable<PackDefinition["practiceSet"]>,
  bankId: string,
  teacherId: string,
  courseId: string,
  errors: string[]
): Promise<Record<string, unknown>> {
  const targetIds = await resolveTargets(ps.targets, courseId, errors);
  const published = ps.published ?? true;
  if (published && !targetIds.length)
    errors.push("no learning target matched, so the practice set stays a draft");
  const canPublish = published && targetIds.length > 0;
  const existing = await db.query.practiceSets.findFirst({
    columns: { id: true },
    where: and(
      eq(schema.practiceSets.ownerId, teacherId),
      eq(schema.practiceSets.courseId, courseId),
      sql`lower(${schema.practiceSets.title}) in ${titlesOf(ps)}`
    ),
    // The current title wins over a former one when the teacher has both.
    orderBy: sql`(lower(${schema.practiceSets.title}) = ${key(ps.title)}) desc`,
  });
  const values = {
    title: ps.title,
    description: ps.description ?? null,
    bankId,
    poolId: null,
    worksheetId: null,
    drawCount: ps.drawCount,
    ...(canPublish ? { isPublished: true } : {}),
  };
  let practiceSetId: string;
  if (existing) {
    practiceSetId = existing.id;
    await db
      .update(schema.practiceSets)
      .set(values)
      .where(eq(schema.practiceSets.id, practiceSetId));
  } else {
    const [row] = await db
      .insert(schema.practiceSets)
      .values({ ...values, ownerId: teacherId, courseId, isPublished: canPublish })
      .returning({ id: schema.practiceSets.id });
    practiceSetId = row.id;
  }
  if (targetIds.length)
    await db
      .insert(schema.practiceSetTargets)
      .values(targetIds.map((learningTargetId) => ({ practiceSetId, learningTargetId })))
      .onConflictDoNothing();
  return { practiceSetId, reused: Boolean(existing), published: canPublish };
}

/**
 * The activity half of a pack. Reuses the teacher's activity in this course
 * that already carries the title or (for a page) the same address, so a draft
 * made by hand is completed rather than duplicated; otherwise creates it. Tags
 * every listed target code that exists in the course and publishes when asked.
 */
async function applyActivity(
  act: NonNullable<PackDefinition["activity"]>,
  teacherId: string,
  courseId: string,
  errors: string[]
): Promise<Record<string, unknown>> {
  const kind = act.kind ?? "interactive";
  const published = act.published ?? true;
  const targetIds = await resolveTargets(act.targets, courseId, errors);
  if (published && !targetIds.length) {
    errors.push("no learning target matched, so the activity stays a draft");
  }
  const canPublish = published && targetIds.length > 0;
  const url = act.url ?? null;
  const content = act.content ?? act.instructions ?? null;
  const prompts =
    kind === "guided_notes"
      ? (act.prompts ?? []).map((prompt, i) => ({ id: `p${i + 1}`, prompt }))
      : null;

  const existing = await db.query.relearningActivities.findFirst({
    columns: { id: true },
    where: and(
      eq(schema.relearningActivities.ownerId, teacherId),
      eq(schema.relearningActivities.courseId, courseId),
      url
        ? or(
            sql`lower(${schema.relearningActivities.title}) in ${titlesOf(act)}`,
            and(
              eq(schema.relearningActivities.kind, kind),
              eq(schema.relearningActivities.url, url)
            )
          )
        : sql`lower(${schema.relearningActivities.title}) in ${titlesOf(act)}`
    ),
    orderBy: sql`(lower(${schema.relearningActivities.title}) = ${key(act.title)}) desc`,
  });
  let activityId: string;
  if (existing) {
    activityId = existing.id;
    await db
      .update(schema.relearningActivities)
      .set({
        title: act.title,
        kind,
        url,
        content,
        prompts,
        ...(canPublish ? { isPublished: true } : {}),
      })
      .where(eq(schema.relearningActivities.id, activityId));
  } else {
    const [a] = await db
      .insert(schema.relearningActivities)
      .values({
        ownerId: teacherId,
        courseId,
        kind,
        title: act.title,
        url,
        content,
        prompts,
        isPublished: canPublish,
      })
      .returning({ id: schema.relearningActivities.id });
    activityId = a.id;
  }
  if (targetIds.length)
    await db
      .insert(schema.activityTargets)
      .values(targetIds.map((learningTargetId) => ({ activityId, learningTargetId })))
      .onConflictDoNothing();
  return {
    activityId,
    reused: Boolean(existing),
    targets: targetIds.length,
    published: canPublish,
  };
}

/**
 * The Read · Watch · Do half of a pack: each option found by (teacher, target, mode) and updated,
 * or created; its sections updated in place by part and order, extras removed.
 */
/**
 * A pack's Read · Watch · Do options, written through `writeRelearningOption` (sections update in
 * place by part + order). An option the teacher has saved in Bloom's editor (`edited_at` set) is
 * left alone, so a later revision of the pack never overwrites their edits: it is listed under
 * `kept` ("kept teacher edits") in the pack's summary instead.
 */
async function applyRelearning(
  list: PackRelearning[],
  teacherId: string,
  courseId: string,
  errors: string[]
): Promise<{ options: number; sections: number; kept?: string[] }> {
  let options = 0;
  let sections = 0;
  const kept: string[] = [];
  for (const r of list) {
    const issues = relearningIssues(r);
    if (issues.length) {
      errors.push(...issues);
      continue;
    }
    const [targetId] = await resolveTargets([r.target], courseId, errors);
    if (!targetId) continue;
    const existing = await db.query.relearningOptions.findFirst({
      columns: { id: true, editedAt: true },
      where: and(
        eq(schema.relearningOptions.ownerId, teacherId),
        eq(schema.relearningOptions.learningTargetId, targetId),
        eq(schema.relearningOptions.mode, r.mode)
      ),
    });
    if (existing?.editedAt) {
      kept.push(`${r.target} ${r.mode}: kept teacher edits`);
      continue;
    }
    const wrote = await writeRelearningOption({ ownerId: teacherId, targetId, option: r });
    options++;
    sections += wrote.sections;
  }
  return kept.length ? { options, sections, kept } : { options, sections };
}

/** Apply every pack that has not been applied yet; never throws for one bad pack. */
export async function applyAllPacks(root?: string): Promise<PackOutcome[]> {
  const out: PackOutcome[] = [];
  for (const def of listPacks(root)) {
    try {
      out.push(await applyPack(def, root));
    } catch (err) {
      out.push({
        name: def.name,
        status: "skipped",
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
