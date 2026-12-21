/**
 * Content packs: the real packs under content/packs apply into a bank, an
 * assessment, and an assignment for the named teacher, once.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ getCurrentSession: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/db", async () => {
  const { createTestDb } = await import("@/test/db");
  const { db, schema } = await createTestDb();
  return { db, schema, dbDriver: "pg" };
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { parseCsvRecords } from "@/lib/csv";
import { gradeResponse } from "@/lib/grading";
import { createAttempt, finalizeAttempt } from "@/lib/attempts";
import { applyAllPacks, applyPack, listPacks } from "./content-packs";
import { loadBankHealth } from "@/lib/queries/bank-health";

const ids = { teacher: "", course: "", cls: "" };
let ps: { id: string };
let bio: { id: string };
let bioUnit2: { id: string };

beforeAll(async () => {
  const [t] = await db
    .insert(schema.users)
    .values({
      email: "EricksonJ@cadott.k12.wi.us",
      passwordHash: "x",
      role: "teacher",
      firstName: "Jon",
      lastName: "Erickson",
    })
    .returning();
  const [course] = await db
    .insert(schema.courses)
    .values({ ownerId: t.id, name: "Anatomy and Physiology" })
    .returning();
  // The seeded Anatomy course has one target per unit, coded U1, U2, … (scripts/courses/anatomy-physiology.ts).
  await db.insert(schema.learningTargets).values([
    { courseId: course.id, code: "U1", title: "Unit 1" },
    { courseId: course.id, code: "U2", title: "Unit 2" },
    { courseId: course.id, code: "U3", title: "Unit 3" },
  ]);
  // Jon's Physical Science A course has per-unit codes U1.LT1 … U1.LT4 (scripts/courses/physical-science.ts).
  [ps] = await db
    .insert(schema.courses)
    .values({ ownerId: t.id, name: "Physical Science A" })
    .returning();
  await db.insert(schema.units).values([
    { courseId: ps.id, name: "Unit 1 · Introduction to Physical Science", sortOrder: 0 },
    { courseId: ps.id, name: "Unit 2 · Atomic Structure", sortOrder: 1 },
    { courseId: ps.id, name: "Unit 3 · Bonding", sortOrder: 2 },
  ]);
  // Physical Science B carries Units 4–6 (scripts/courses/physical-science.ts).
  const [psB] = await db
    .insert(schema.courses)
    .values({ ownerId: t.id, name: "Physical Science B" })
    .returning();
  const psBUnits = await db
    .insert(schema.units)
    .values([
      { courseId: psB.id, name: "Unit 4 · Motion", sortOrder: 0 },
      { courseId: psB.id, name: "Unit 5 · Forces", sortOrder: 1 },
      { courseId: psB.id, name: "Unit 6 · Work and Efficiency", sortOrder: 2 },
    ])
    .returning();
  await db.insert(schema.learningTargets).values(
    psBUnits.flatMap((unit, i) =>
      (i === 2 ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map((n) => ({
        courseId: psB.id,
        unitId: unit.id,
        code: `U${i + 4}.LT${n}`,
        title: `Unit ${i + 4} target ${n}`,
      }))
    )
  );
  await db.insert(schema.learningTargets).values(
    [2, 3].flatMap((u) =>
      [1, 2, 3, 4].map((n) => ({
        courseId: ps.id,
        code: `U${u}.LT${n}`,
        title: `Unit ${u} target ${n}`,
      }))
    )
  );
  await db
    .insert(schema.learningTargets)
    .values(
      [1, 2, 3, 4].map((n) => ({ courseId: ps.id, code: `U1.LT${n}`, title: `Target ${n}` }))
    );
  // Jon's Biology A course is seeded with named units and per-unit codes (scripts/courses/biology.ts).
  [bio] = await db.insert(schema.courses).values({ ownerId: t.id, name: "Biology A" }).returning();
  // Biology B carries Units 5–8 (scripts/courses/biology.ts); its relearning packs land there.
  await db.insert(schema.courses).values({ ownerId: t.id, name: "Biology B" });
  [bioUnit2] = await db
    .insert(schema.units)
    .values({ courseId: bio.id, name: "Unit 2 · Biochemistry", sortOrder: 1 })
    .returning();
  await db.insert(schema.learningTargets).values(
    [
      ["U2.LT1", "Atoms, molecules, and bonds"],
      ["U2.LT2", "Water's structure and properties"],
      ["U2.LT3", "pH, acids, and bases"],
      ["U2.LT4", "The four macromolecules"],
      ["U2.LT5", "Enzymes"],
    ].map(([code, title]) => ({ courseId: bio.id, unitId: bioUnit2.id, code, title }))
  );
  const [bioUnit1] = await db
    .insert(schema.units)
    .values({ courseId: bio.id, name: "Unit 1 · The Science of Biology", sortOrder: 0 })
    .returning();
  await db.insert(schema.learningTargets).values(
    [1, 2, 3, 4].map((n) => ({
      courseId: bio.id,
      unitId: bioUnit1.id,
      code: `U1.LT${n}`,
      title: `Unit 1 target ${n}`,
    }))
  );
  const [bioUnit3] = await db
    .insert(schema.units)
    .values({ courseId: bio.id, name: "Unit 3 · Cell Structure and Function", sortOrder: 2 })
    .returning();
  await db.insert(schema.learningTargets).values(
    [1, 2, 3, 4].map((n) => ({
      courseId: bio.id,
      unitId: bioUnit3.id,
      code: `U3.LT${n}`,
      title: `Unit 3 target ${n}`,
    }))
  );
  const [cls] = await db
    .insert(schema.classes)
    .values({ ownerId: t.id, courseId: course.id, name: "Anatomy · 5th Hour" })
    .returning();
  // A draft Jon started by hand for the osteon page: the pack should finish it, not duplicate it.
  await db.insert(schema.relearningActivities).values({
    ownerId: t.id,
    courseId: course.id,
    kind: "interactive",
    title: "Osteon",
    url: "/activities/osteon-labeling.html",
  });
  Object.assign(ids, { teacher: t.id, course: course.id, cls: cls.id });
});

describe("content packs", () => {
  it("lists the packs shipped in the repo", () => {
    const names = listPacks().map((p) => p.name);
    expect(names).toContain("anatomy-u2-lab-quiz-integumentary");
    expect(names).toContain("anatomy-u1-quiz-intro-lab-mitosis");
    expect(names).toContain("ps-u1-test-form-b");
    expect(names).toContain("anatomy-u2-activity-osteon-labeling");
    expect(names).toContain("anatomy-u2-activity-review");
  });
  it("applies each pack once: bank, questions with repo-hosted pictures, published assessment, assignment", async () => {
    const first = await applyAllPacks();
    // Physical Science Units 1–6 practice packs (Oct 13 2026): a set and notes each; grown to 100
    // questions per target for the relearning path's practice check (Nov 4 2026, ticket C1),
    // U6.LT5 (Rube Goldberg) included.
    // Unit 3's new learning targets (Jon, Nov 11 2026): LT2–LT4's banks were rebuilt for them.
    const U3_REBUILT: Record<string, number> = {
      "ps-u3-lt2-practice": 206,
      "ps-u3-lt3-practice": 109,
      "ps-u3-lt4-practice": 102,
    };
    for (const name of [1, 2, 3, 4, 5, 6]
      .flatMap((u) => [1, 2, 3, 4].map((n) => `ps-u${u}-lt${n}-practice`))
      .concat("ps-u6-lt5-practice")) {
      const out = first.find((o) => o.name === name)!;
      expect(out.status).toBe("applied");
      if (out.status === "applied")
        expect(out.summary).toMatchObject({
          questions: U3_REBUILT[name] ?? 100,
          practiceSet: { published: true },
          activity: { published: true },
          errors: [],
        });
    }
    // Bank health reads a shipped Practice bank the way the practice-check dealer does.
    const lt2Bank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "PS · U3.LT2 · Practice"),
    }))!;
    const health = (await loadBankHealth([lt2Bank])).get(lt2Bank.id)!;
    expect(health.targets.map((t) => [t.code, t.bands, t.worst])).toEqual([
      ["U3.LT2", { easy: 94, medium: 60, hard: 52 }, "ok"],
    ]);
    expect(health).toMatchObject({ usable: 206, notAutoGraded: 0, untagged: 0, worst: "ok" });
    // The pack carries the target's new wording, and the target keeps its place in the list.
    const lt2 = (
      await db.query.learningTargets.findMany({
        where: eq(schema.learningTargets.code, "U3.LT2"),
      })
    ).find((t) => t.description?.includes("ionic bonds"))!;
    expect(lt2.title).toBe("Ionic bonds and naming");
    expect(lt2.sortOrder).toBeLessThan(100);

    const skin = first.find((o) => o.name === "anatomy-u2-lab-quiz-integumentary")!;
    expect(skin.status).toBe("applied");
    if (skin.status !== "applied") throw new Error("unreachable");
    expect(skin.summary).toMatchObject({
      questions: 10,
      assignedTo: ["Anatomy · 5th Hour"],
      errors: [],
    });
    const bank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "AP · Unit 2 Lab Quiz: Integumentary"),
    }))!;
    const qs = await db.select().from(schema.questions).where(eq(schema.questions.bankId, bank.id));
    expect(qs).toHaveLength(10);
    expect(
      qs.filter((q) => q.mediaUrl?.startsWith("/quiz-images/anatomy-u2-lab-quiz-integumentary/"))
    ).toHaveLength(4);
    const a = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Lab Quiz: Integumentary System"),
    }))!;
    expect(a).toMatchObject({ type: "formative", isPublished: true, courseId: ids.course });
    const asg = (await db.query.assignments.findFirst({
      where: eq(schema.assignments.assessmentId, a.id),
    }))!;
    expect(asg).toMatchObject({
      classId: ids.cls,
      attemptsAllowed: 3,
      retakeWaitHours: 24,
      retakesNeedUnlock: true,
    });
    // The mitosis pack creates its assessment but assigns nothing (assign: []) and lands on the existing U1 target.
    const mito = first.find((o) => o.name === "anatomy-u1-quiz-intro-lab-mitosis")!;
    expect(mito.status).toBe("applied");
    if (mito.status === "applied")
      expect(mito.summary).toMatchObject({ questions: 10, assignedTo: [] });
    const u1 = (await db.query.learningTargets.findFirst({
      where: eq(schema.learningTargets.code, "U1"),
    }))!;
    const mitoBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "AP · Unit 1 Quiz: Intro Lab Mitosis"),
    }))!;
    const mitoQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, mitoBank.id));
    const tagged = await db
      .select()
      .from(schema.questionTargets)
      .where(eq(schema.questionTargets.learningTargetId, u1.id));
    expect(mitoQs).toHaveLength(10);
    expect(tagged.filter((t) => mitoQs.some((q) => q.id === t.questionId))).toHaveLength(10);
    // The Physical Science Form B pack: 32 questions on the four U1 targets, a published summative, no assignment.
    const formB = first.find((o) => o.name === "ps-u1-test-form-b")!;
    expect(formB.status).toBe("applied");
    if (formB.status === "applied")
      expect(formB.summary).toMatchObject({ questions: 32, assignedTo: [], errors: [] });
    const psBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "PS · Unit 1 · Retake"),
    }))!;
    const psQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, psBank.id));
    expect(psQs).toHaveLength(32);
    const psTargets = await db
      .select()
      .from(schema.learningTargets)
      .where(eq(schema.learningTargets.courseId, ps.id));
    expect(psTargets).toHaveLength(12); // U1–U3 targets only: no stray targets created
    expect(
      psQs.filter((q) => q.mediaUrl === "/quiz-images/ps-u1-test-form-b/ruler_q12.png")
    ).toHaveLength(1);
    const psTagged = await db.select().from(schema.questionTargets);
    for (const target of psTargets) {
      const mine = psTagged.filter(
        (t) => t.learningTargetId === target.id && psQs.some((q) => q.id === t.questionId)
      );
      expect(mine).toHaveLength(
        // The Form B retake covers Unit 1 only.
        ({ "U1.LT1": 9, "U1.LT2": 7, "U1.LT3": 8, "U1.LT4": 8 } as Record<string, number>)[
          target.code
        ] ?? 0
      );
    }
    const formBAssessment = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Physical Science · Unit 1 Retake Test"),
    }))!;
    expect(formBAssessment).toMatchObject({
      type: "summative",
      isPublished: true,
      courseId: ps.id,
    });
    // The Biology carbohydrate quiz: 10 questions on U2.LT4, two molecule pictures, and both the
    // bank and the published assessment shelved under the pack's unit.
    const carbs = first.find((o) => o.name === "bio-u2-quiz-carbohydrates")!;
    expect(carbs.status).toBe("applied");
    if (carbs.status === "applied")
      expect(carbs.summary).toMatchObject({
        questions: 10,
        unitId: bioUnit2.id,
        assignedTo: [],
        errors: [],
      });
    const carbBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 2 Quiz: Carbohydrates"),
    }))!;
    expect(carbBank.unitId).toBe(bioUnit2.id);
    const carbQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, carbBank.id));
    expect(carbQs).toHaveLength(10);
    expect(carbQs.filter((q) => q.type === "multiple_select")).toHaveLength(1);
    expect(
      carbQs.filter((q) => q.mediaUrl?.startsWith("/quiz-images/bio-u2-quiz-carbohydrates/"))
    ).toHaveLength(2);
    const bioTargets = await db
      .select()
      .from(schema.learningTargets)
      .where(eq(schema.learningTargets.unitId, bioUnit2.id));
    expect(bioTargets).toHaveLength(5); // the seeded U2 targets only; no stray targets
    const carbAssessment = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 2 Quiz: Carbohydrates"),
    }))!;
    expect(carbAssessment).toMatchObject({
      type: "formative",
      isPublished: true,
      unitId: bioUnit2.id,
    });
    // The Biology biochemistry test: 30 multiple choice + 2 matching (one point per pair, 39 in all),
    // nine pictures, the enzyme graph shared by two questions as one stimulus, shelved under Unit 2.
    const bct = first.find((o) => o.name === "bio-u2-test-biochemistry")!;
    expect(bct.status).toBe("applied");
    if (bct.status === "applied")
      expect(bct.summary).toMatchObject({
        questions: 32,
        unitId: bioUnit2.id,
        assignedTo: [],
        errors: [],
      });
    const bctBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 2 Test: Biochemistry"),
    }))!;
    expect(bctBank.unitId).toBe(bioUnit2.id);
    const bctQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, bctBank.id));
    expect(bctQs).toHaveLength(32);
    expect(bctQs.filter((q) => q.type === "matching")).toHaveLength(2);
    expect(bctQs.reduce((sum, q) => sum + q.points, 0)).toBe(39);
    expect(
      bctQs.filter((q) => q.mediaUrl?.startsWith("/quiz-images/bio-u2-test-biochemistry/"))
    ).toHaveLength(9);
    const stimuli = await db
      .select()
      .from(schema.stimuli)
      .where(and(eq(schema.stimuli.courseId, bio.id), eq(schema.stimuli.ref, "enzyme-temp-graph")));
    expect(stimuli).toHaveLength(1);
    expect(bctQs.filter((q) => q.stimulusId === stimuli[0].id)).toHaveLength(2);
    const bctTagged = await db.select().from(schema.questionTargets);
    for (const target of bioTargets) {
      const mine = bctTagged.filter(
        (t) => t.learningTargetId === target.id && bctQs.some((q) => q.id === t.questionId)
      );
      expect(mine).toHaveLength(
        { "U2.LT1": 8, "U2.LT2": 0, "U2.LT3": 0, "U2.LT4": 20, "U2.LT5": 4 }[target.code]!
      );
    }
    // The Biology Unit 2 retake bank (Oct 20 2026): at least 20 one-point questions per target,
    // each target in its own pool for drawing a retake, shelved under Unit 2, no assessment.
    const retake = first.find((o) => o.name === "bio-u2-retake-bank")!;
    expect(retake.status).toBe("applied");
    if (retake.status === "applied")
      expect(retake.summary).toMatchObject({ questions: 121, unitId: bioUnit2.id, errors: [] });
    const retakeBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 2 · Retake Bank"),
    }))!;
    expect(retakeBank).toMatchObject({ unitId: bioUnit2.id, openPractice: false });
    const retakeQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, retakeBank.id));
    expect(retakeQs).toHaveLength(121);
    expect(retakeQs.every((q) => q.points === 1)).toBe(true);
    const retakePools = await db
      .select({
        name: schema.questionPools.name,
        code: schema.learningTargets.code,
        size: sql<number>`(select count(*)::int from ${schema.poolQuestions} pq where pq.pool_id = ${schema.questionPools.id})`,
      })
      .from(schema.questionPools)
      .innerJoin(schema.poolTargets, eq(schema.poolTargets.poolId, schema.questionPools.id))
      .innerJoin(
        schema.learningTargets,
        eq(schema.learningTargets.id, schema.poolTargets.learningTargetId)
      )
      .where(sql`${schema.questionPools.name} like 'Bio U2.LT% Retake Pool'`)
      .orderBy(schema.questionPools.name);
    expect(retakePools.map((p) => [p.name, p.code, p.size])).toEqual([
      ["Bio U2.LT1 Retake Pool", "U2.LT1", 24],
      ["Bio U2.LT2 Retake Pool", "U2.LT2", 24],
      ["Bio U2.LT3 Retake Pool", "U2.LT3", 24],
      ["Bio U2.LT4 Retake Pool", "U2.LT4", 25],
      ["Bio U2.LT5 Retake Pool", "U2.LT5", 24],
    ]);
    // Biology Unit 1 test and retake (Oct 29 2026, from Jon's Google Forms): 23 one-point
    // multiple choice each, summative, unassigned, the same microscope section in both, each
    // test's shared pictures and data tables as one stimulus per ref, and the two graph pictures
    // on the test's own questions.
    for (const [name, bank, title, questionPictures, refs] of [
      [
        "bio-u1-test-science-of-biology",
        "Bio · Unit 1 Test: The Science of Biology",
        "Unit 1 Test: The Science of Biology",
        2,
        { "bio-u1-test-microscope": 5, "bio-u1-test-tomato": 4, "bio-u1-test-sunfish": 3 },
      ],
      [
        "bio-u1-retake-science-of-biology",
        "Bio · Unit 1 · Retake",
        "Unit 1 Retake Test: The Science of Biology",
        0,
        { "bio-u1-retake-microscope": 5, "bio-u1-retake-bean": 4, "bio-u1-retake-goldfish": 3 },
      ],
    ] as const) {
      const out = first.find((o) => o.name === name)!;
      expect(out.status).toBe("applied");
      if (out.status === "applied")
        expect(out.summary).toMatchObject({ questions: 23, assignedTo: [], errors: [] });
      const u1Bank = (await db.query.questionBanks.findFirst({
        where: eq(schema.questionBanks.name, bank),
      }))!;
      const u1Qs = await db
        .select()
        .from(schema.questions)
        .where(eq(schema.questions.bankId, u1Bank.id));
      expect(u1Qs).toHaveLength(23);
      expect(u1Qs.every((q) => q.type === "multiple_choice" && q.points === 1)).toBe(true);
      expect(u1Qs.filter((q) => q.mediaUrl?.startsWith(`/quiz-images/${name}/`))).toHaveLength(
        questionPictures
      );
      for (const [ref, n] of Object.entries(refs)) {
        const [stim] = await db
          .select()
          .from(schema.stimuli)
          .where(and(eq(schema.stimuli.courseId, bio.id), eq(schema.stimuli.ref, ref)));
        expect(u1Qs.filter((q) => q.stimulusId === stim.id)).toHaveLength(n);
      }
      const u1Assessment = (await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, title),
      }))!;
      expect(u1Assessment).toMatchObject({ type: "summative", isPublished: true });
    }
    // Biology Unit 3 cells quiz (Oct 30 2026, from Jon's PDF): 15 one-point multiple choice,
    // five per target on U3.LT1–LT3, the labeled animal cell model shared by questions 11–13.
    const u3 = first.find((o) => o.name === "bio-u3-quiz-cells-lt1-3")!;
    expect(u3.status).toBe("applied");
    if (u3.status === "applied")
      expect(u3.summary).toMatchObject({ questions: 15, assignedTo: [], errors: [] });
    const u3Bank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 3 Quiz: LT1–LT3"),
    }))!;
    const u3Qs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, u3Bank.id));
    expect(u3Qs).toHaveLength(15);
    expect(u3Qs.every((q) => q.type === "multiple_choice" && q.points === 1)).toBe(true);
    const [cellModel] = await db
      .select()
      .from(schema.stimuli)
      .where(
        and(eq(schema.stimuli.courseId, bio.id), eq(schema.stimuli.ref, "bio-u3-quiz-cell-model"))
      );
    expect(cellModel.mediaUrl).toBe("/quiz-images/bio-u3-quiz-cells-lt1-3/animal_cell_model.jpg");
    expect(u3Qs.filter((q) => q.stimulusId === cellModel.id)).toHaveLength(3);
    expect(
      await db.query.assessments.findFirst({
        where: eq(
          schema.assessments.title,
          "Unit 3 Quiz LT1, LT2, LT3: Cell Theory & Cell Structure"
        ),
      })
    ).toMatchObject({ type: "formative", isPublished: true });
    // Biology Unit 3 LT4 quiz (Nov 12 2026, from Jon's cell transport key): 22 multiple choice and
    // one four-pair vocabulary matching (26 points), all on U3.LT4, with the membrane, bilayer,
    // beakers, and osmosis graph shared as stimuli and three single-question pictures.
    const lt4 = first.find((o) => o.name === "bio-u3-quiz-transport-lt4")!;
    expect(lt4.status).toBe("applied");
    if (lt4.status === "applied")
      expect(lt4.summary).toMatchObject({ questions: 23, assignedTo: [], errors: [] });
    const lt4Bank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 3 Quiz: LT4"),
    }))!;
    const lt4Qs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, lt4Bank.id));
    expect(lt4Qs).toHaveLength(23);
    expect(lt4Qs.filter((q) => q.type === "matching")).toHaveLength(1);
    expect(lt4Qs.reduce((sum, q) => sum + q.points, 0)).toBe(26);
    expect(
      lt4Qs.filter(
        (q) =>
          q.mediaUrl?.startsWith("/quiz-images/bio-u3-quiz-transport-lt4/") &&
          existsSync(join(process.cwd(), "public", q.mediaUrl))
      )
    ).toHaveLength(3);
    for (const [ref, n] of [
      ["bio-u3-quiz-lt4-membrane", 2],
      ["bio-u3-quiz-lt4-bilayer", 2],
      ["bio-u3-quiz-lt4-beakers", 2],
      ["bio-u3-quiz-lt4-osmosis-graph", 4],
    ] as const) {
      const [stim] = await db
        .select()
        .from(schema.stimuli)
        .where(and(eq(schema.stimuli.courseId, bio.id), eq(schema.stimuli.ref, ref)));
      expect(existsSync(join(process.cwd(), "public", stim.mediaUrl!))).toBe(true);
      expect(lt4Qs.filter((q) => q.stimulusId === stim.id)).toHaveLength(n);
    }
    expect(
      await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, "Unit 3 Quiz LT4: Cellular Transport"),
      })
    ).toMatchObject({ type: "formative", isPublished: true });
    // Anatomy Unit 2 (Oct 20 2026): the skeletal quiz (20 one-point questions on U2.LT7–LT13) and
    // the practice lab practical (20 picture fill-ins: bones, osteon, skin, and three mitosis slides).
    for (const [name, title, type, n] of [
      ["anatomy-u2-quiz-skeletal", "Unit 2 Quiz: Skeletal System", "formative", 20],
      ["anatomy-u2-practice-lab-practical", "Unit 2 Practice Lab Practical", "practice", 20],
      ["anatomy-u2-lab-quiz-skeletal", "Unit 2 Lab Quiz: Skeletal System", "formative", 10],
      ["anatomy-u2-practice-test", "Unit 2 Practice Test", "practice", 40],
      ["anatomy-u2-test-lecture", "Unit 2 Lecture Exam", "summative", 84],
      ["anatomy-u2-quiz-muscle", "Unit 2 Quiz: Muscular System", "formative", 20],
      ["anatomy-u2-test-lab-practical-1", "Lab Practical I", "formative", 50],
    ] as const) {
      const out = first.find((o) => o.name === name)!;
      expect(out.status).toBe("applied");
      if (out.status === "applied")
        expect(out.summary).toMatchObject({ questions: n, assignedTo: [], errors: [] });
      expect(
        await db.query.assessments.findFirst({ where: eq(schema.assessments.title, title) })
      ).toMatchObject({ type, isPublished: true, courseId: ids.course });
    }
    // The lecture exam is a summative: one section per learning target, every question in one.
    const lecture = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 2 Lecture Exam"),
    }))!;
    const lectureSections = await db
      .select()
      .from(schema.assessmentSections)
      .where(eq(schema.assessmentSections.assessmentId, lecture.id));
    expect(lectureSections.length).toBeGreaterThan(1);
    expect(lectureSections.every((sec) => sec.learningTargetId)).toBe(true);
    // Unit 3 Lecture Exam (Dec 2 2026): 80 auto-graded questions in target sections, then the four
    // written responses in their own target sections at the end ("all the short answer questions
    // at the end of the exam").
    const u3Out = first.find((o) => o.name === "anatomy-u3-test-lecture")!;
    expect(u3Out.status).toBe("applied");
    if (u3Out.status === "applied")
      expect(u3Out.summary).toMatchObject({ questions: 84, assignedTo: [], errors: [] });
    const u3Exam = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 3 Lecture Exam"),
    }))!;
    expect(u3Exam).toMatchObject({ type: "summative", isPublished: true });
    const u3Items = await db
      .select({
        section: schema.assessmentSections.title,
        targetId: schema.assessmentSections.learningTargetId,
        type: schema.questions.type,
        points: schema.questions.points,
      })
      .from(schema.assessmentQuestions)
      .innerJoin(
        schema.assessmentSections,
        eq(schema.assessmentSections.id, schema.assessmentQuestions.sectionId)
      )
      .innerJoin(schema.questions, eq(schema.questions.id, schema.assessmentQuestions.questionId))
      .where(eq(schema.assessmentSections.assessmentId, u3Exam.id))
      .orderBy(schema.assessmentSections.sortOrder, schema.assessmentQuestions.sortOrder);
    expect(u3Items).toHaveLength(84);
    expect(u3Items.reduce((sum, q) => sum + q.points, 0)).toBe(100);
    expect(u3Items.every((q) => q.targetId)).toBe(true);
    expect(u3Items.slice(0, 80).every((q) => q.type !== "extended_response")).toBe(true);
    expect(u3Items.slice(80).every((q) => q.type === "extended_response")).toBe(true);
    expect(u3Items.slice(80).every((q) => q.section.endsWith("· Written response"))).toBe(true);
    // Lab Practical II (Dec 2 2026): 50 two-point picture fill-ins in Jon's order, one try.
    const lp2Out = first.find((o) => o.name === "anatomy-u3-test-lab-practical-2")!;
    expect(lp2Out.status).toBe("applied");
    if (lp2Out.status === "applied")
      expect(lp2Out.summary).toMatchObject({ questions: 50, assignedTo: [], errors: [] });
    // Dec 8 2026: shelved under Tests and renamed "(Complete)" beside its two halves.
    expect(
      await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, "Lab Practical II (Complete)"),
      })
    ).toMatchObject({ type: "summative", attemptLimit: 1, isPublished: true });
    // Lab Practical 2.1 (before Christmas break) and 2.2 (after): the same questions, imported
    // once, split by topic; tests grouped by learning target, one try each.
    const onLab = async (title: string) => {
      const a = (await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, title),
      }))!;
      expect(a).toMatchObject({ type: "summative", attemptLimit: 1, isPublished: true });
      return (
        await db
          .select({ externalId: schema.questions.externalId })
          .from(schema.assessmentQuestions)
          .innerJoin(
            schema.assessmentSections,
            eq(schema.assessmentQuestions.sectionId, schema.assessmentSections.id)
          )
          .innerJoin(
            schema.questions,
            eq(schema.assessmentQuestions.questionId, schema.questions.id)
          )
          .where(eq(schema.assessmentSections.assessmentId, a.id))
      )
        .map((q) => q.externalId!)
        .sort();
    };
    const after = [5, 11, 15, 19, 24, 26, 27, 28, 29, 30, 36, 48, 50];
    const lp2Id = (n: number) => `ANAT-LP2-${String(n).padStart(3, "0")}`;
    expect(await onLab("Lab Practical 2.2")).toEqual(after.map(lp2Id));
    expect(await onLab("Lab Practical 2.1")).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1)
        .filter((n) => !after.includes(n))
        .map(lp2Id)
    );
    for (const half of ["anatomy-u3-test-lab-practical-2-1", "anatomy-u3-test-lab-practical-2-2"])
      expect(first.find((o) => o.name === half)).toMatchObject({
        status: "applied",
        summary: { errors: [] },
      });
    // Practice Lab Practical 2.1 (Dec 21 2026): 17 typed picture stations from the Unit 3 lab
    // quiz photos, open in the student Practice tab with no assignment, every station each round.
    expect(first.find((o) => o.name === "anatomy-u3-practice-lab-practical-2-1")).toMatchObject({
      status: "applied",
      summary: { questions: 17, errors: [] },
    });
    const plp = (await db.query.practiceSets.findFirst({
      where: eq(schema.practiceSets.title, "Practice Lab Practical 2.1"),
    }))!;
    expect(plp).toMatchObject({ isPublished: true, drawCount: 17 });
    const plpQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, plp.bankId!));
    expect(plpQs).toHaveLength(17);
    expect(
      plpQs.every(
        (q) =>
          q.type === "fill_blank" &&
          !!q.hint &&
          existsSync(join(process.cwd(), "public", q.mediaUrl!))
      )
    ).toBe(true);
    const lp2Qs = await db
      .select()
      .from(schema.questions)
      .where(sql`${schema.questions.externalId} like 'ANAT-LP2-%'`);
    expect(lp2Qs).toHaveLength(50);
    expect(
      lp2Qs.every(
        (q) =>
          q.type === "fill_blank" &&
          q.points === 2 &&
          q.mediaUrl?.startsWith("/quiz-images/anatomy-u3-test-lab-practical-2/lp2_q") &&
          existsSync(join(process.cwd(), "public", q.mediaUrl))
      )
    ).toBe(true);
    const labQs = await db
      .select()
      .from(schema.questions)
      .where(sql`${schema.questions.externalId} like 'ANAT-LABP-%'`);
    expect(labQs).toHaveLength(20);
    expect(labQs.every((q) => q.type === "fill_blank")).toBe(true);
    expect(
      labQs.every((q) =>
        q.mediaUrl?.startsWith("/quiz-images/anatomy-u2-practice-lab-practical/lab_q")
      )
    ).toBe(true);
    // Lab Practical I (Oct 21 2026): 50 two-point picture fill-ins shelved in their own
    // "Lab Practicals" unit, since the year's three practicals span units. One try, in Jon's
    // order (a formative's single section), as CVTC Anatomy has no retakes.
    const lp1 = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Lab Practical I"),
    }))!;
    expect(lp1.attemptLimit).toBe(1);
    const lp1Sections = await db
      .select({ id: schema.assessmentSections.id })
      .from(schema.assessmentSections)
      .where(eq(schema.assessmentSections.assessmentId, lp1.id));
    expect(lp1Sections).toHaveLength(1);
    const lp1Order = await db
      .select({ externalId: schema.questions.externalId })
      .from(schema.assessmentQuestions)
      .innerJoin(schema.questions, eq(schema.assessmentQuestions.questionId, schema.questions.id))
      .where(eq(schema.assessmentQuestions.sectionId, lp1Sections[0].id))
      .orderBy(schema.assessmentQuestions.sortOrder);
    expect(lp1Order.map((q) => q.externalId)).toEqual(
      Array.from({ length: 50 }, (_, i) => `ANAT-LP1-${String(i + 1).padStart(3, "0")}`)
    );
    const lpUnit = await db.query.units.findFirst({ where: eq(schema.units.id, lp1.unitId!) });
    expect(lpUnit?.name).toBe("Lab Practicals");
    const lp1Qs = await db
      .select()
      .from(schema.questions)
      .where(sql`${schema.questions.externalId} like 'ANAT-LP1-%'`);
    expect(lp1Qs).toHaveLength(50);
    expect(lp1Qs.every((q) => q.type === "fill_blank" && Number(q.points) === 2)).toBe(true);
    expect(
      lp1Qs.every(
        (q) =>
          q.mediaUrl?.startsWith("/quiz-images/anatomy-u2-test-lab-practical-1/lp1_q") &&
          existsSync(join(process.cwd(), "public", q.mediaUrl))
      )
    ).toBe(true);
    const bctAssessment = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 2 Test: Biochemistry"),
    }))!;
    expect(bctAssessment).toMatchObject({
      type: "summative",
      isPublished: true,
      unitId: bioUnit2.id,
    });
    // Targeted retakes (Oct 30 2026): each Unit 2 Test section draws a retake of 10 from its
    // target's retake pool.
    const bctRetakes = await db
      .select({
        code: schema.learningTargets.code,
        pool: schema.questionPools.name,
        count: schema.assessmentSections.retakeDrawCount,
      })
      .from(schema.assessmentSections)
      .innerJoin(
        schema.learningTargets,
        eq(schema.learningTargets.id, schema.assessmentSections.learningTargetId)
      )
      .innerJoin(
        schema.questionPools,
        eq(schema.questionPools.id, schema.assessmentSections.retakePoolId)
      )
      .where(eq(schema.assessmentSections.assessmentId, bctAssessment.id))
      .orderBy(schema.learningTargets.code);
    expect(bctRetakes).toEqual(
      ["U2.LT1", "U2.LT4", "U2.LT5"].map((code) => ({
        code,
        pool: `Bio ${code} Retake Pool`,
        count: 10,
      }))
    );
    // The Biology Unit 1 retake bank (Oct 30 2026): 24 one-point questions per target in its own
    // "Bio U1.LTn Retake Pool", and the Unit 1 Test draws a retake of 10 from each.
    const u1Retake = first.find((o) => o.name === "bio-u1-retake-bank")!;
    expect(u1Retake.status).toBe("applied");
    if (u1Retake.status === "applied")
      expect(u1Retake.summary).toMatchObject({ questions: 96, errors: [] });
    const u1Pools = await db
      .select({
        name: schema.questionPools.name,
        code: schema.learningTargets.code,
        size: sql<number>`(select count(*)::int from ${schema.poolQuestions} pq where pq.pool_id = ${schema.questionPools.id})`,
      })
      .from(schema.questionPools)
      .innerJoin(schema.poolTargets, eq(schema.poolTargets.poolId, schema.questionPools.id))
      .innerJoin(
        schema.learningTargets,
        eq(schema.learningTargets.id, schema.poolTargets.learningTargetId)
      )
      .where(sql`${schema.questionPools.name} like 'Bio U1.LT% Retake Pool'`)
      .orderBy(schema.questionPools.name);
    // The microscope picture pack (Oct 30 2026) adds 8 labeled-picture questions to LT3's pool.
    expect(u1Pools.map((p) => [p.name, p.code, p.size])).toEqual(
      [1, 2, 3, 4].map((n) => [`Bio U1.LT${n} Retake Pool`, `U1.LT${n}`, n === 3 ? 32 : 24])
    );
    const scope = first.find((o) => o.name === "bio-u1-retake-microscope")!;
    expect(scope.status).toBe("applied");
    if (scope.status === "applied")
      expect(scope.summary).toMatchObject({ questions: 8, errors: [] });
    const scopeQs = await db
      .select()
      .from(schema.questions)
      .where(sql`${schema.questions.externalId} like 'BIO-U1R-LT3-M%'`);
    expect(scopeQs).toHaveLength(8);
    expect(
      scopeQs.every(
        (q) =>
          q.mediaUrl === "/quiz-images/bio-u1-retake-microscope/microscope_parts.jpg" &&
          existsSync(join(process.cwd(), "public", q.mediaUrl))
      )
    ).toBe(true);
    const u1Test = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 1 Test: The Science of Biology"),
    }))!;
    const u1Sections = await db
      .select({
        code: schema.learningTargets.code,
        pool: schema.questionPools.name,
        count: schema.assessmentSections.retakeDrawCount,
      })
      .from(schema.assessmentSections)
      .innerJoin(
        schema.learningTargets,
        eq(schema.learningTargets.id, schema.assessmentSections.learningTargetId)
      )
      .innerJoin(
        schema.questionPools,
        eq(schema.questionPools.id, schema.assessmentSections.retakePoolId)
      )
      .where(eq(schema.assessmentSections.assessmentId, u1Test.id))
      .orderBy(schema.learningTargets.code);
    expect(u1Sections).toEqual(
      [1, 2, 3, 4].map((n) => ({ code: `U1.LT${n}`, pool: `Bio U1.LT${n} Retake Pool`, count: 10 }))
    );
    // Biology Unit 3 Test (Oct 30 2026, from Jon's key): 35 multiple choice and 3 five-pair matching
    // (50 points), 8 question pictures, the membrane, beakers, and osmosis graph shared as stimuli,
    // and one section per learning target.
    const u3t = first.find((o) => o.name === "bio-u3-test-cell-structure")!;
    expect(u3t.status).toBe("applied");
    if (u3t.status === "applied")
      expect(u3t.summary).toMatchObject({ questions: 38, assignedTo: [], errors: [] });
    const u3tBank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "Bio · Unit 3 Test: Cell Structure and Function"),
    }))!;
    const u3tQs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.bankId, u3tBank.id));
    expect(u3tQs).toHaveLength(38);
    expect(u3tQs.filter((q) => q.type === "matching")).toHaveLength(3);
    expect(u3tQs.reduce((sum, q) => sum + q.points, 0)).toBe(50);
    expect(
      u3tQs.filter(
        (q) =>
          q.mediaUrl?.startsWith("/quiz-images/bio-u3-test-cell-structure/") &&
          existsSync(join(process.cwd(), "public", q.mediaUrl))
      )
    ).toHaveLength(8);
    for (const [ref, n] of [
      ["bio-u3-test-membrane", 2],
      ["bio-u3-test-beakers", 2],
      ["bio-u3-test-osmosis-graph", 4],
    ] as const) {
      const [stim] = await db
        .select()
        .from(schema.stimuli)
        .where(and(eq(schema.stimuli.courseId, bio.id), eq(schema.stimuli.ref, ref)));
      expect(existsSync(join(process.cwd(), "public", stim.mediaUrl!))).toBe(true);
      expect(u3tQs.filter((q) => q.stimulusId === stim.id)).toHaveLength(n);
    }
    const u3tAssessment = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 3 Test: Cell Structure and Function"),
    }))!;
    expect(u3tAssessment).toMatchObject({ type: "summative", isPublished: true });
    expect(
      await db
        .select()
        .from(schema.assessmentSections)
        .where(eq(schema.assessmentSections.assessmentId, u3tAssessment.id))
    ).toHaveLength(4);
    // Retake banks (Oct 30 2026): Biology Unit 3 and Physical Science Unit 2, 24 one-point questions
    // per target, each target in its own retake pool, and the unit test draws 10 from each.
    for (const [name, courseId, prefix, unit, testTitle] of [
      ["bio-u3-retake-bank", bio.id, "Bio", "U3", "Unit 3 Test: Cell Structure and Function"],
      ["ps-u2-retake-bank", ps.id, "PS", "U2", "Unit 2 Test: Atomic Structure"],
    ] as const) {
      const out = first.find((o) => o.name === name)!;
      expect(out.status).toBe("applied");
      if (out.status === "applied")
        expect(out.summary).toMatchObject({ questions: 96, errors: [] });
      const pools = await db
        .select({
          name: schema.questionPools.name,
          code: schema.learningTargets.code,
          size: sql<number>`(select count(*)::int from ${schema.poolQuestions} pq where pq.pool_id = ${schema.questionPools.id})`,
        })
        .from(schema.questionPools)
        .innerJoin(schema.poolTargets, eq(schema.poolTargets.poolId, schema.questionPools.id))
        .innerJoin(
          schema.learningTargets,
          eq(schema.learningTargets.id, schema.poolTargets.learningTargetId)
        )
        .where(
          and(
            eq(schema.questionPools.courseId, courseId),
            sql`${schema.questionPools.name} like ${`${prefix} ${unit}.LT% Retake Pool`}`
          )
        )
        .orderBy(schema.questionPools.name);
      expect(pools.map((p) => [p.name, p.code, p.size])).toEqual(
        [1, 2, 3, 4].map((n) => [`${prefix} ${unit}.LT${n} Retake Pool`, `${unit}.LT${n}`, 24])
      );
      const test = (await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, testTitle),
      }))!;
      const links = await db
        .select({
          code: schema.learningTargets.code,
          pool: schema.questionPools.name,
          count: schema.assessmentSections.retakeDrawCount,
        })
        .from(schema.assessmentSections)
        .innerJoin(
          schema.learningTargets,
          eq(schema.learningTargets.id, schema.assessmentSections.learningTargetId)
        )
        .innerJoin(
          schema.questionPools,
          eq(schema.questionPools.id, schema.assessmentSections.retakePoolId)
        )
        .where(eq(schema.assessmentSections.assessmentId, test.id))
        .orderBy(schema.learningTargets.code);
      expect(links).toEqual(
        [1, 2, 3, 4].map((n) => ({
          code: `${unit}.LT${n}`,
          pool: `${prefix} ${unit}.LT${n} Retake Pool`,
          count: 10,
        }))
      );
    }
    // The Biology pH quiz (Oct 14 2026): 15 multiple choice on U2.LT3 in the author's order,
    // pictures on items 6–9, answer key as written, options never shuffled.
    const ph = first.find((o) => o.name === "bio-u2-quiz-ph")!;
    expect(ph.status).toBe("applied");
    if (ph.status === "applied")
      expect(ph.summary).toMatchObject({
        questions: 15,
        unitId: bioUnit2.id,
        assignedTo: [],
        errors: [],
      });
    const phAssessment = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "pH Quiz — Biology"),
    }))!;
    expect(phAssessment).toMatchObject({
      type: "formative",
      isPublished: true,
      unitId: bioUnit2.id,
      randomizeOptions: false,
    });
    const [phSection] = await db
      .select()
      .from(schema.assessmentSections)
      .where(eq(schema.assessmentSections.assessmentId, phAssessment.id));
    const phItems = await db
      .select({
        sortOrder: schema.assessmentQuestions.sortOrder,
        question: schema.questions,
      })
      .from(schema.assessmentQuestions)
      .innerJoin(schema.questions, eq(schema.questions.id, schema.assessmentQuestions.questionId))
      .where(eq(schema.assessmentQuestions.sectionId, phSection.id))
      .orderBy(schema.assessmentQuestions.sortOrder);
    expect(phItems.map((i) => i.question.externalId)).toEqual(
      Array.from({ length: 15 }, (_, i) => `BIO-PH-${String(i + 1).padStart(3, "0")}`)
    );
    expect(
      phItems.map((i) => i.question.mediaUrl?.replace("/quiz-images/bio-u2-quiz-ph/", "") ?? null)
    ).toEqual([
      null,
      null,
      null,
      null,
      null,
      "ph_scale_q6.png",
      "indicator_strips_q7.png",
      "ion_beakers_q8.png",
      "enzyme_graph_q9.png",
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    const phKey: string[] = [];
    for (const { question } of phItems) {
      const opts = await db
        .select()
        .from(schema.questionOptions)
        .where(eq(schema.questionOptions.questionId, question.id))
        .orderBy(schema.questionOptions.sortOrder);
      expect(opts).toHaveLength(4);
      phKey.push(opts.map((o, i) => (o.isCorrect ? "ABCD"[i] : "")).join(""));
    }
    expect(phKey.join("")).toBe("ABBADDCAABCDCBC");
    const lt3 = bioTargets.find((t) => t.code === "U2.LT3")!;
    expect(
      bctTagged.filter(
        (t) => t.learningTargetId === lt3.id && phItems.some((i) => i.question.id === t.questionId)
      )
    ).toHaveLength(15);
    // Physical Science Unit 2 quizzes (Oct 16 2026): LT3 is 12 items / 15 pts with half credit
    // for 3 on item 4 (Li⁺ electrons); LT4 is 24 items / 30 pts. Author's order, key as written.
    const psUnit2 = (await db.query.units.findFirst({
      where: eq(schema.units.name, "Unit 2 · Atomic Structure"),
    }))!;
    for (const [name, title, code, count, total, key] of [
      [
        "ps-u2-lt3-quiz",
        "7.2 Atomic Calculations & Isotopes Quiz",
        "U2.LT3",
        12,
        15,
        "21,1,A,2,C,C,8,D,D,D,20,C",
      ],
      [
        "ps-u2-lt4-quiz",
        "Periodic Table & Bohr Models Quiz",
        "U2.LT4",
        24,
        30,
        "D,A,D,D,D,A,C,D,B,C,B,A,B,A,3,2,D,B,5,B,B,A,C,C",
      ],
    ] as const) {
      const out = first.find((o) => o.name === name)!;
      expect(out.status).toBe("applied");
      if (out.status === "applied")
        expect(out.summary).toMatchObject({ questions: count, unitId: psUnit2.id, errors: [] });
      const quiz = (await db.query.assessments.findFirst({
        where: eq(schema.assessments.title, title),
      }))!;
      expect(quiz).toMatchObject({
        type: "formative",
        isPublished: true,
        courseId: ps.id,
        unitId: psUnit2.id,
        randomizeOptions: false,
      });
      const [sec] = await db
        .select()
        .from(schema.assessmentSections)
        .where(eq(schema.assessmentSections.assessmentId, quiz.id));
      const items = await db
        .select({ question: schema.questions })
        .from(schema.assessmentQuestions)
        .innerJoin(schema.questions, eq(schema.questions.id, schema.assessmentQuestions.questionId))
        .where(eq(schema.assessmentQuestions.sectionId, sec.id))
        .orderBy(schema.assessmentQuestions.sortOrder);
      const prefix = name === "ps-u2-lt3-quiz" ? "PS-U2-LT3-Q" : "PS-U2-LT4-Q";
      expect(items.map((i) => i.question.externalId)).toEqual(
        Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(3, "0")}`)
      );
      expect(items.reduce((sum, i) => sum + i.question.points, 0)).toBe(total);
      const got: string[] = [];
      for (const { question } of items) {
        if (question.type === "numeric") {
          got.push(String((question.gradingConfig as { answer: number }).answer));
          continue;
        }
        const opts = await db
          .select()
          .from(schema.questionOptions)
          .where(eq(schema.questionOptions.questionId, question.id))
          .orderBy(schema.questionOptions.sortOrder);
        got.push(opts.map((o, i) => (o.isCorrect ? "ABCD"[i] : "")).join(""));
      }
      expect(got.join(",")).toBe(key);
      const target = (await db.query.learningTargets.findFirst({
        where: and(
          eq(schema.learningTargets.courseId, ps.id),
          eq(schema.learningTargets.code, code)
        ),
      }))!;
      expect(target.title).toBe(`Unit 2 target ${code.slice(-1)}`); // the existing target, untouched
      const tagged = await db
        .select()
        .from(schema.questionTargets)
        .where(eq(schema.questionTargets.learningTargetId, target.id));
      expect(tagged.filter((t) => items.some((i) => i.question.id === t.questionId))).toHaveLength(
        count
      );
      if (name === "ps-u2-lt3-quiz") {
        const li = items[3].question;
        const gradable = { ...li, options: [] };
        expect(li.points).toBe(2);
        expect(gradeResponse(gradable, { kind: "text", text: "2" }).pointsEarned).toBe(2);
        expect(gradeResponse(gradable, { kind: "text", text: "3" }).pointsEarned).toBe(1);
        expect(gradeResponse(gradable, { kind: "text", text: "4" }).pointsEarned).toBe(0);
      }
    }
    // Physical Science Unit 2 Test (Oct 26 2026): 32 items / 40 pts from Jon's Chapter 7 PDF and
    // key, one section per target (LT1 models, LT2 parts of the atom, LT3 calculations, LT4 the
    // periodic table and Bohr models). Item 14 (average atomic mass) gives half credit for 36.
    const psTestOut = first.find((o) => o.name === "ps-u2-test-atomic-structure")!;
    expect(psTestOut.status).toBe("applied");
    if (psTestOut.status === "applied")
      expect(psTestOut.summary).toMatchObject({
        questions: 32,
        unitId: psUnit2.id,
        assignedTo: [],
        errors: [],
      });
    const psTest = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 2 Test: Atomic Structure"),
    }))!;
    expect(psTest).toMatchObject({
      type: "summative",
      isPublished: true,
      courseId: ps.id,
      unitId: psUnit2.id,
    });
    const psTestSections = await db
      .select({ id: schema.assessmentSections.id, code: schema.learningTargets.code })
      .from(schema.assessmentSections)
      .innerJoin(
        schema.learningTargets,
        eq(schema.learningTargets.id, schema.assessmentSections.learningTargetId)
      )
      .where(eq(schema.assessmentSections.assessmentId, psTest.id))
      .orderBy(schema.assessmentSections.sortOrder);
    const psTestKey: Record<string, [number, number, string]> = {
      "U2.LT1": [3, 5, "B,B,C"],
      "U2.LT2": [5, 5, "C,B,D,B,A"],
      "U2.LT3": [8, 10, "A,D,8,13,3,35.5,A,17"],
      "U2.LT4": [16, 20, "B,3,B,D,C,A,B,C,D,8,B,2,8,D,B,A"],
    };
    expect(psTestSections.map((s) => s.code)).toEqual(Object.keys(psTestKey));
    for (const sec of psTestSections) {
      const items = await db
        .select({ question: schema.questions })
        .from(schema.assessmentQuestions)
        .innerJoin(schema.questions, eq(schema.questions.id, schema.assessmentQuestions.questionId))
        .where(eq(schema.assessmentQuestions.sectionId, sec.id))
        .orderBy(schema.assessmentQuestions.sortOrder);
      const [count, total, key] = psTestKey[sec.code];
      expect(items).toHaveLength(count);
      expect(items.reduce((sum, i) => sum + i.question.points, 0)).toBe(total);
      const got: string[] = [];
      for (const { question } of items) {
        if (question.type === "numeric") {
          got.push(String((question.gradingConfig as { answer: number }).answer));
          continue;
        }
        const opts = await db
          .select()
          .from(schema.questionOptions)
          .where(eq(schema.questionOptions.questionId, question.id))
          .orderBy(schema.questionOptions.sortOrder);
        got.push(opts.map((o, i) => (o.isCorrect ? "ABCD"[i] : "")).join(""));
      }
      expect(got.join(",")).toBe(key);
      if (sec.code === "U2.LT3") {
        const avg = { ...items[5].question, options: [] };
        expect(avg.externalId).toBe("PS-U2T-014");
        expect(gradeResponse(avg, { kind: "text", text: "35.5" }).pointsEarned).toBe(2);
        expect(gradeResponse(avg, { kind: "text", text: "36" }).pointsEarned).toBe(1);
        expect(gradeResponse(avg, { kind: "text", text: "37" }).pointsEarned).toBe(0);
      }
    }
    // The osteon activity pack: no bank or CSV; it completes the hand-made draft (same page),
    // renames it, tags U2, and publishes it.
    const osteon = first.find((o) => o.name === "anatomy-u2-activity-osteon-labeling")!;
    expect(osteon.status).toBe("applied");
    if (osteon.status === "applied") {
      expect(osteon.summary).toMatchObject({
        activity: { reused: true, targets: 1, published: true },
        errors: [],
      });
      expect(osteon.summary).not.toHaveProperty("bankId");
    }
    const acts = await db
      .select()
      .from(schema.relearningActivities)
      .where(eq(schema.relearningActivities.url, "/activities/osteon-labeling.html"));
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({
      title: "Osteon (Haversian system): label the structures",
      kind: "interactive",
      courseId: ids.course,
      isPublished: true,
    });
    expect(acts[0].content).toMatch(/osteocyte/);
    const u2 = (await db.query.learningTargets.findFirst({
      where: eq(schema.learningTargets.code, "U2"),
    }))!;
    expect(
      await db
        .select()
        .from(schema.activityTargets)
        .where(eq(schema.activityTargets.activityId, acts[0].id))
    ).toEqual([{ activityId: acts[0].id, learningTargetId: u2.id }]);
    // The Unit 2 review page (Oct 28 2026): no draft by hand, so the pack creates it on U2.
    const review = first.find((o) => o.name === "anatomy-u2-activity-review")!;
    expect(review.status).toBe("applied");
    if (review.status === "applied") {
      expect(review.summary).toMatchObject({
        activity: { reused: false, targets: 1, published: true },
        errors: [],
      });
    }
    const [reviewAct] = await db
      .select()
      .from(schema.relearningActivities)
      .where(eq(schema.relearningActivities.url, "/activities/ap-unit2-review.html"));
    expect(reviewAct).toMatchObject({
      kind: "interactive",
      courseId: ids.course,
      isPublished: true,
    });
    expect(
      await db
        .select()
        .from(schema.activityTargets)
        .where(eq(schema.activityTargets.activityId, reviewAct.id))
    ).toEqual([{ activityId: reviewAct.id, learningTargetId: u2.id }]);
    // The muscle lab page (Nov 17 2026), rebuilt from the CVTC H5P activities: created on U2.
    const muscleLab = first.find((o) => o.name === "anatomy-u2-activity-muscle-lab")!;
    expect(muscleLab.status).toBe("applied");
    if (muscleLab.status === "applied") {
      expect(muscleLab.summary).toMatchObject({
        activity: { reused: false, targets: 1, published: true },
        errors: [],
      });
    }
    const [muscleAct] = await db
      .select()
      .from(schema.relearningActivities)
      .where(eq(schema.relearningActivities.url, "/activities/muscle-lab.html"));
    expect(muscleAct).toMatchObject({
      kind: "interactive",
      courseId: ids.course,
      isPublished: true,
    });
    expect(
      await db
        .select()
        .from(schema.activityTargets)
        .where(eq(schema.activityTargets.activityId, muscleAct.id))
    ).toEqual([{ activityId: muscleAct.id, learningTargetId: u2.id }]);
    // The brain and senses flashcards (Nov 30 2026), from the CVTC H5P dialog cards: created on U3.
    const cards = first.find((o) => o.name === "anatomy-u3-activity-brain-senses-cards")!;
    expect(cards.status).toBe("applied");
    if (cards.status === "applied") {
      expect(cards.summary).toMatchObject({
        activity: { reused: false, targets: 1, published: true },
        errors: [],
      });
    }
    const [cardsAct] = await db
      .select()
      .from(schema.relearningActivities)
      .where(eq(schema.relearningActivities.url, "/activities/ap-unit3-brain-senses-cards.html"));
    expect(cardsAct).toMatchObject({
      kind: "interactive",
      courseId: ids.course,
      isPublished: true,
    });
    const unit3 = (await db.query.learningTargets.findFirst({
      where: eq(schema.learningTargets.code, "U3"),
    }))!;
    expect(
      await db
        .select()
        .from(schema.activityTargets)
        .where(eq(schema.activityTargets.activityId, cardsAct.id))
    ).toEqual([{ activityId: cardsAct.id, learningTargetId: unit3.id }]);
    // Second run: nothing changes, and a retake count changed in the builder is kept.
    const bctTest = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Unit 2 Test: Biochemistry"),
    }))!;
    await db
      .update(schema.assessmentSections)
      .set({ retakeDrawCount: 12 })
      .where(eq(schema.assessmentSections.assessmentId, bctTest.id));
    const second = await applyAllPacks();
    expect(
      (
        await db
          .select({ n: schema.assessmentSections.retakeDrawCount })
          .from(schema.assessmentSections)
          .where(eq(schema.assessmentSections.assessmentId, bctTest.id))
      ).every((r) => r.n === 12)
    ).toBe(true);
    expect(second.every((o) => o.status === "already_applied")).toBe(true);
    expect(
      await db.select().from(schema.questions).where(eq(schema.questions.bankId, bank.id))
    ).toHaveLength(10);
    // Every shipped pack applies here (about 200, 7,000+ questions since C3): give it room on CI.
  }, 120_000);
  it("renames a bank or assessment still carrying a former name from the pack file", async () => {
    const bank = (await db.query.questionBanks.findFirst({
      where: eq(schema.questionBanks.name, "PS · Unit 1 · Retake"),
    }))!;
    await db
      .update(schema.questionBanks)
      .set({ name: "PS · Unit 1 Test (Form B)" })
      .where(eq(schema.questionBanks.id, bank.id));
    const a = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Physical Science · Unit 1 Retake Test"),
    }))!;
    await db
      .update(schema.assessments)
      .set({ title: "Physical Science · Unit 1 Test (Form B)" })
      .where(eq(schema.assessments.id, a.id));
    const out = await applyAllPacks();
    const formB = out.find((o) => o.name === "ps-u1-test-form-b")!;
    expect(formB.status).toBe("already_applied");
    if (formB.status === "already_applied") expect(formB.renamed).toHaveLength(2);
    expect(
      (await db.query.questionBanks.findFirst({ where: eq(schema.questionBanks.id, bank.id) }))!
        .name
    ).toBe("PS · Unit 1 · Retake");
    expect(
      (await db.query.assessments.findFirst({ where: eq(schema.assessments.id, a.id) }))!.title
    ).toBe("Physical Science · Unit 1 Retake Test");
    // Names already current: nothing to rename, nothing re-imported.
    const again = await applyAllPacks();
    const b = again.find((o) => o.name === "ps-u1-test-form-b")!;
    if (b.status === "already_applied") expect(b.renamed).toEqual([]);
    expect(
      await db.select().from(schema.questions).where(eq(schema.questions.bankId, bank.id))
    ).toHaveLength(32);
  });
  it("formerType: an assessment the pack first built as a quiz is moved under Tests on deploy", async () => {
    const lp2 = (await db.query.assessments.findFirst({
      where: eq(schema.assessments.title, "Lab Practical II (Complete)"),
    }))!;
    // As live before Dec 8 2026: the old title, a quiz.
    await db
      .update(schema.assessments)
      .set({ title: "Lab Practical II", type: "formative" })
      .where(eq(schema.assessments.id, lp2.id));
    const out = await applyAllPacks();
    expect(out.find((o) => o.name === "anatomy-u3-test-lab-practical-2")).toMatchObject({
      status: "already_applied",
      renamed: [
        'assessment "Lab Practical II" → "Lab Practical II (Complete)"',
        'assessment "Lab Practical II (Complete)" formative → summative',
      ],
    });
    expect(
      await db.query.assessments.findFirst({ where: eq(schema.assessments.id, lp2.id) })
    ).toMatchObject({ title: "Lab Practical II (Complete)", type: "summative" });
    // A teacher's later choice is left alone: only the former type is changed.
    await db
      .update(schema.assessments)
      .set({ type: "practice" })
      .where(eq(schema.assessments.id, lp2.id));
    await applyAllPacks();
    expect(
      (await db.query.assessments.findFirst({ where: eq(schema.assessments.id, lp2.id) }))!.type
    ).toBe("practice");
  });
  it("fromBank: skipped, and tried again next deploy, while a listed question is not in the bank", async () => {
    // applyAllPacks reports the throw as "skipped" with this reason.
    const out = applyPack({
      name: "test-from-bank-missing",
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Anatomy and Physiology",
      bank: "AP · Lab Practicals · Lab Practical II",
      fromBank: ["ANAT-LP2-001", "ANAT-LP2-999"],
      assessment: { title: "Never made", type: "summative" },
    });
    await expect(out).rejects.toThrow("ANAT-LP2-999");
    expect(
      await db.query.contentPacks.findFirst({
        where: eq(schema.contentPacks.name, "test-from-bank-missing"),
      })
    ).toBeUndefined();
    expect(
      await db.query.assessments.findFirst({ where: eq(schema.assessments.title, "Never made") })
    ).toBeUndefined();
  });
  it("creates an activity when none exists, and keeps it a draft when no target code matches", async () => {
    const base = {
      name: "test-activity-pack",
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Anatomy and Physiology",
    };
    const made = await applyPack({
      ...base,
      activity: {
        title: "Heart model: label the structures",
        url: "/activities/heart-model-labeling.html",
        targets: ["U1", "U9"],
      },
    });
    expect(made.status).toBe("applied");
    if (made.status === "applied") {
      expect(made.summary).toMatchObject({
        activity: { reused: false, targets: 1, published: true },
        errors: ['learning target "U9" not found in the course; not tagged'],
      });
    }
    const heart = (await db.query.relearningActivities.findFirst({
      where: eq(schema.relearningActivities.url, "/activities/heart-model-labeling.html"),
    }))!;
    expect(heart).toMatchObject({ kind: "interactive", isPublished: true, content: null });
    const draft = await applyPack({
      ...base,
      name: "test-activity-pack-no-target",
      activity: { title: "Untagged page", url: "/activities/untagged.html", targets: ["U9"] },
    });
    if (draft.status === "applied")
      expect(draft.summary).toMatchObject({ activity: { targets: 0, published: false } });
    const un = (await db.query.relearningActivities.findFirst({
      where: eq(schema.relearningActivities.url, "/activities/untagged.html"),
    }))!;
    expect(un.isPublished).toBe(false);
  });
  it("a relearning pack makes Read · Watch · Do options and updates their sections in place (R4)", async () => {
    const base = {
      name: "test-relearning-pack",
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Anatomy and Physiology",
    };
    const read = {
      target: "U1",
      mode: "read" as const,
      title: "Read: tissues",
      sections: [
        {
          part: "core" as const,
          minutes: 4,
          body: { type: "text" as const, text: "Four kinds of tissue." },
          checks: [
            {
              id: "c1",
              kind: "multiple_choice" as const,
              prompt: "How many kinds?",
              options: [
                { id: "a", text: "Two" },
                { id: "b", text: "Four" },
              ],
              answer: "b",
            },
          ],
        },
        {
          part: "extension" as const,
          body: { type: "text" as const, text: "More on epithelium." },
          shortAnswer: "Name one place you find epithelium.",
        },
      ],
    };
    const out = await applyPack({
      ...base,
      relearning: [
        read,
        {
          target: "U1",
          mode: "watch",
          title: "Watch: tissues",
          sections: [{ part: "core", body: { type: "video", youtubeId: "abcdefghijk" } }],
        },
        {
          target: "U1",
          mode: "do",
          title: "Broken",
          sections: [{ part: "core", body: { type: "video", youtubeId: "nope" } }],
        },
      ],
    });
    expect(out.status).toBe("applied");
    if (out.status === "applied")
      expect(out.summary).toMatchObject({
        relearning: { options: 2, sections: 3 },
        errors: ["relearning U1 do section 1: youtubeId must be an 11-character YouTube id"],
      });
    const option = (await db.query.relearningOptions.findFirst({
      where: eq(schema.relearningOptions.title, "Read: tissues"),
    }))!;
    expect(option).toMatchObject({ mode: "read", isPublished: true });
    const before = await db.query.relearningSections.findMany({
      where: eq(schema.relearningSections.optionId, option.id),
    });
    const core = before.find((x) => x.part === "core")!;
    expect(core).toMatchObject({ estMinutes: 4, checks: [{ id: "c1", answer: "b" }] });

    // Revision 2: the core is edited in place (same id, so progress keys hold); the extension goes.
    const r2 = await applyPack({
      ...base,
      revision: 2,
      relearning: [
        {
          ...read,
          sections: [{ ...read.sections[0], body: { type: "text", text: "Four tissue types." } }],
        },
      ],
    });
    expect(r2.status).toBe("applied");
    const after = await db.query.relearningSections.findMany({
      where: eq(schema.relearningSections.optionId, option.id),
    });
    expect(after.map((x) => [x.id, x.part])).toEqual([[core.id, "core"]]);
    expect(after[0].body).toEqual({ type: "text", text: "Four tissue types." });
  });

  it("a practice pack makes a bank with hints, a set that deals from it, and a guided-notes reading", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-ps-u1-lt3-practice";
    mkdirSync(join(root, name));
    writeFileSync(
      join(root, name, "questions.csv"),
      [
        "external_id,course,learning_target,type,stem,correct,difficulty,explanation,hint",
        'T-1,Physical Science A,U1.LT3,numeric,How many cm are in 2 m?,200,1,"1 m = 100 cm, so 2 × 100 = 200 cm.",How many cm are in 1 m?',
        "T-2,Physical Science A,U1.LT3,numeric,How many mm are in 3 cm?,30,4,1 cm = 10 mm.,",
      ].join("\n")
    );
    const out = await applyPack(
      {
        name,
        teacherEmail: "EricksonJ@cadott.k12.wi.us",
        course: "Physical Science A",
        bank: "PS · U1.LT3 · Practice",
        practiceSet: {
          title: "U1.LT3 Practice: conversions",
          drawCount: 10,
          targets: ["U1.LT3"],
        },
        activity: {
          kind: "guided_notes",
          title: "U1.LT3 Relearning: conversions",
          content: "A conversion factor is a fraction equal to 1.",
          prompts: ["What is a conversion factor?", "Convert 5 m to cm."],
          targets: ["U1.LT3"],
        },
      },
      root
    );
    expect(out.status).toBe("applied");
    if (out.status !== "applied") return;
    expect(out.summary).toMatchObject({
      questions: 2,
      practiceSet: { reused: false, published: true },
      activity: { published: true },
      errors: [],
    });
    const bankId = out.summary.bankId as string;
    const qs = await db.query.questions.findMany({ where: eq(schema.questions.bankId, bankId) });
    expect(qs.find((q) => q.externalId === "T-1")?.hint).toBe("How many cm are in 1 m?");
    const set = (await db.query.practiceSets.findFirst({
      where: eq(schema.practiceSets.title, "U1.LT3 Practice: conversions"),
    }))!;
    expect(set).toMatchObject({ bankId, drawCount: 10, isPublished: true, courseId: ps.id });
    const tags = await db.query.practiceSetTargets.findMany({
      where: eq(schema.practiceSetTargets.practiceSetId, set.id),
    });
    expect(tags).toHaveLength(1);
    const notes = (await db.query.relearningActivities.findFirst({
      where: eq(schema.relearningActivities.title, "U1.LT3 Relearning: conversions"),
    }))!;
    expect(notes).toMatchObject({
      kind: "guided_notes",
      url: null,
      isPublished: true,
      content: "A conversion factor is a fraction equal to 1.",
      prompts: [
        { id: "p1", prompt: "What is a conversion factor?" },
        { id: "p2", prompt: "Convert 5 m to cm." },
      ],
    });
  });

  it("a new revision of an applied pack applies once more, updating questions, set, and notes in place", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-revision-pack";
    mkdirSync(join(root, name));
    const csv = (stem: string) =>
      [
        "external_id,course,learning_target,type,stem,correct,explanation,hint",
        `R-1,Physical Science A,U1.LT2,numeric,${stem},5,Because.,Think.`,
      ].join("\n");
    const def = {
      name,
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Physical Science A",
      bank: "PS · Revision bank",
      practiceSet: { title: "Revision set", drawCount: 10, targets: ["U1.LT2"] },
      activity: {
        kind: "reading" as const,
        title: "Revision reading",
        content: "Old text.",
        targets: ["U1.LT2"],
      },
    };
    writeFileSync(join(root, name, "questions.csv"), csv("Old stem?"));
    expect((await applyPack(def, root)).status).toBe("applied");
    expect((await applyPack(def, root)).status).toBe("already_applied");

    writeFileSync(join(root, name, "questions.csv"), csv("New stem?"));
    const r2 = { ...def, revision: 2, activity: { ...def.activity, content: "New text." } };
    const out = await applyPack(r2, root);
    expect(out.status).toBe("applied");
    if (out.status === "applied")
      expect(out.summary).toMatchObject({
        practiceSet: { reused: true },
        activity: { reused: true },
      });
    expect((await applyPack(r2, root)).status).toBe("already_applied");
    const live = await db.query.questions.findMany({
      where: eq(schema.questions.externalId, "R-1"),
    });
    expect(live.map((q) => [q.stem, q.version, q.isArchived])).toEqual([["New stem?", 2, false]]);
    const sets = await db.query.practiceSets.findMany({
      where: eq(schema.practiceSets.title, "Revision set"),
    });
    expect(sets).toHaveLength(1);
    const reading = await db.query.relearningActivities.findMany({
      where: eq(schema.relearningActivities.title, "Revision reading"),
    });
    expect(reading.map((a) => a.content)).toEqual(["New text."]);
  });

  it("replaceBank: a revision's CSV is the whole bank, and a renamed set and notes are found by their former titles", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-replace-pack";
    mkdirSync(join(root, name));
    const csv = (rows: string[]) =>
      ["external_id,course,learning_target,type,stem,correct,explanation,hint", ...rows].join("\n");
    const row = (id: string, target: string, stem: string) =>
      `${id},Physical Science A,${target},numeric,${stem},5,Because.,Think.`;
    const def = {
      name,
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Physical Science A",
      bank: "PS · Replace bank",
      practiceSet: { title: "Old set title", drawCount: 10, targets: ["U1.LT2"] },
      activity: {
        kind: "reading" as const,
        title: "Old notes title",
        content: "Old text.",
        targets: ["U1.LT2"],
      },
    };
    writeFileSync(
      join(root, name, "questions.csv"),
      csv([row("RP-1", "U1.LT2", "Kept?"), row("RP-2", "U1.LT2", "Dropped?")])
    );
    const first = await applyPack(def, root);
    expect(first.status).toBe("applied");
    if (first.status !== "applied") throw new Error("unreachable");
    const bankId = first.summary.bankId as string;
    // A question the teacher wrote by hand (no external_id) is never retired.
    await db.insert(schema.questions).values({
      bankId,
      ownerId: ids.teacher,
      type: "true_false",
      stem: "Written by hand?",
    });

    writeFileSync(
      join(root, name, "questions.csv"),
      csv([row("RP-1", "U1.LT3", "Kept?"), row("RP-3", "U1.LT3", "Added?")])
    );
    const r2 = {
      ...def,
      revision: 2,
      replaceBank: true,
      practiceSet: { ...def.practiceSet, title: "New set title", formerTitles: ["Old set title"] },
      activity: { ...def.activity, title: "New notes title", formerTitles: ["Old notes title"] },
    };
    const out = await applyPack(r2, root);
    expect(out.status).toBe("applied");
    if (out.status === "applied")
      expect(out.summary).toMatchObject({
        questions: 2,
        retired: 1,
        practiceSet: { reused: true },
        activity: { reused: true },
        errors: [],
      });
    const live = await db.query.questions.findMany({
      where: and(eq(schema.questions.bankId, bankId), eq(schema.questions.isArchived, false)),
    });
    expect(live.map((q) => q.stem).sort()).toEqual(["Added?", "Kept?", "Written by hand?"]);
    const sets = await db.query.practiceSets.findMany({
      where: eq(schema.practiceSets.bankId, bankId),
    });
    expect(sets.map((x) => x.title)).toEqual(["New set title"]);
    expect(
      await db.query.relearningActivities.findMany({
        where: eq(schema.relearningActivities.title, "Old notes title"),
      })
    ).toHaveLength(0);
    expect(
      await db.query.relearningActivities.findMany({
        where: eq(schema.relearningActivities.title, "New notes title"),
      })
    ).toHaveLength(1);
  });

  it("keyFixes: widens a fill-in's key in place on every version and re-scores finished attempts once", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-keyfix-pack";
    mkdirSync(join(root, name));
    writeFileSync(
      join(root, name, "questions.csv"),
      [
        "external_id,course,learning_target,type,stem,correct,points,explanation",
        "KF-1,Physical Science A,U1.LT2,fill_blank,Ion charge: ___,+2|2+|2,2,Group 2.",
        "KF-2,Physical Science A,U1.LT2,numeric,How many?,5,1,Five.",
      ].join("\n")
    );
    const [cls] = await db
      .insert(schema.classes)
      .values({ ownerId: ids.teacher, courseId: ps.id, name: "KF · 1st Hour" })
      .returning();
    const students = await db
      .insert(schema.users)
      .values(
        ["both", "wrong", "inprogress"].map((n) => ({
          email: `kf-${n}@s`,
          passwordHash: "x",
          role: "student" as const,
          firstName: n,
          lastName: "KF",
        }))
      )
      .returning();
    await db
      .insert(schema.enrollments)
      .values(students.map((u) => ({ classId: cls.id, studentId: u.id })));
    const def = {
      name,
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Physical Science A",
      bank: "PS · Key fix bank",
      assessment: { title: "Key fix quiz", type: "formative" as const },
      assign: [{ class: "KF · 1st Hour" }],
    };
    const first = await applyPack(def, root);
    expect(first.status).toBe("applied");
    const assessmentId = (first as unknown as { summary: { assessmentId: string } }).summary
      .assessmentId;
    const asg = (await db.query.assignments.findFirst({
      where: eq(schema.assignments.assessmentId, assessmentId),
    }))!;
    const v1 = (await db.query.questions.findFirst({
      where: eq(schema.questions.externalId, "KF-1"),
    }))!;

    const take = async (studentId: string, text: string, finish = true) => {
      const { attemptId } = await createAttempt({ assignmentId: asg.id, studentId });
      await db
        .insert(schema.responses)
        .values({ attemptId, questionId: v1.id, answer: { kind: "text", text } });
      if (finish) await finalizeAttempt(attemptId);
      return attemptId;
    };
    const both = await take(students[0].id, "2, +2");
    const wrong = await take(students[1].id, "2, -2");
    const open = await take(students[2].id, "2 and 2+", false);
    // Jon had already given the second student a point by hand.
    await db
      .update(schema.responses)
      .set({ manualScore: 1 })
      .where(and(eq(schema.responses.attemptId, wrong), eq(schema.responses.questionId, v1.id)));
    await finalizeAttempt(wrong);
    const scoreOf = async (attemptId: string) => {
      const a = (await db.query.attempts.findFirst({ where: eq(schema.attempts.id, attemptId) }))!;
      const r = (await db.query.responses.findFirst({
        where: and(
          eq(schema.responses.attemptId, attemptId),
          eq(schema.responses.questionId, v1.id)
        ),
      }))!;
      return { score: a.score, status: a.status, auto: r.autoScore, manual: r.manualScore };
    };
    expect(await scoreOf(both)).toMatchObject({ score: 0, auto: 0 });

    // The teacher edits the question in Bloom before the fix ships: a new version takes the id.
    const again = { ...def, revision: 2 };
    expect((await applyPack(again, root)).status).toBe("applied");
    const v2 = (await db.query.questions.findFirst({
      where: eq(schema.questions.externalId, "KF-1"),
    }))!;
    expect(v2.id).not.toBe(v1.id);

    const fixed = {
      ...again,
      keyFixes: [{ id: "both-numbers", externalId: "KF-1", alsoAcceptPatterns: ["2, ?\\+2"] }],
    };
    const out = await applyPack(fixed, root);
    expect(out).toMatchObject({ status: "already_applied" });
    if (out.status === "already_applied")
      expect(out.renamed).toContain("key fix both-numbers: re-scored 2 of 2 attempts on KF-1");
    expect(await scoreOf(both)).toMatchObject({ score: 2, auto: 2, manual: null });
    // The wrong charge is still wrong, and the hand-given point stands.
    expect(await scoreOf(wrong)).toMatchObject({ score: 1, auto: 0, manual: 1 });
    // An attempt still being taken is left alone; it is graded with the wider key when it ends.
    expect(await scoreOf(open)).toMatchObject({ status: "in_progress", score: null });
    await finalizeAttempt(open);
    expect(await scoreOf(open)).toMatchObject({ score: 0 });
    for (const q of [v1, v2]) {
      const row = (await db.query.questions.findFirst({ where: eq(schema.questions.id, q.id) }))!;
      expect(row.gradingConfig).toMatchObject({
        acceptedAnswers: ["+2", "2+", "2"],
        acceptedPatterns: ["2, ?\\+2"],
      });
    }
    const [final] = await db
      .select()
      .from(schema.assignmentFinalScores)
      .where(eq(schema.assignmentFinalScores.studentId, students[0].id));
    expect(final.totalEarned).toBe(2);

    // Once: a second deploy does nothing, and an unknown question is reported, not recorded.
    const second = await applyPack(fixed, root);
    if (second.status === "already_applied") expect(second.renamed).toEqual([]);
    const missing = await applyPack(
      { ...fixed, keyFixes: [{ id: "nope", externalId: "KF-404", alsoAccept: ["x"] }] },
      root
    );
    if (missing.status === "already_applied")
      expect(missing.renamed).toEqual(["key fix nope: question KF-404 not found"]);
    const numeric = await applyPack(
      { ...fixed, keyFixes: [{ id: "num", externalId: "KF-2", alsoAccept: ["five"] }] },
      root
    );
    if (numeric.status === "already_applied")
      expect(numeric.renamed).toEqual(["key fix num: KF-2 is not a fill-in"]);
    const recorded = await db.query.contentPacks.findMany({
      where: sql`${schema.contentPacks.name} like ${name + "#%"}`,
    });
    expect(recorded.map((r) => r.name)).toEqual([`${name}#both-numbers`]);
  });

  it("revisionOnly: a revision re-versions only the listed questions, and the pack's test follows them", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-revision-only-pack";
    mkdirSync(join(root, name));
    const csv = (stem: string) =>
      [
        "external_id,course,learning_target,type,stem,correct,points,explanation",
        `RO-1,Physical Science A,U1.LT2,fill_blank,${stem},+2|2+|2,2,Group 2.`,
        "RO-2,Physical Science A,U1.LT2,numeric,How many?,5,1,Five.",
      ].join("\n");
    const def = {
      name,
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Physical Science A",
      bank: "PS · Revision-only bank",
      assessment: { title: "Revision-only test", type: "summative" as const },
    };
    writeFileSync(join(root, name, "questions.csv"), csv("Old: ___"));
    const first = await applyPack(def, root);
    const assessmentId = (first as unknown as { summary: { assessmentId: string } }).summary
      .assessmentId;
    const onTest = async () =>
      (
        await db
          .select({ stem: schema.questions.stem, version: schema.questions.version })
          .from(schema.assessmentQuestions)
          .innerJoin(
            schema.assessmentSections,
            eq(schema.assessmentQuestions.sectionId, schema.assessmentSections.id)
          )
          .innerJoin(
            schema.questions,
            eq(schema.assessmentQuestions.questionId, schema.questions.id)
          )
          .where(eq(schema.assessmentSections.assessmentId, assessmentId))
      )
        .map((q) => `${q.stem} v${q.version}`)
        .sort();
    expect(await onTest()).toEqual(["How many? v1", "Old: ___ v1"]);

    writeFileSync(join(root, name, "questions.csv"), csv("New: ___"));
    const out = await applyPack({ ...def, revision: 2, revisionOnly: ["RO-1"] }, root);
    expect(out).toMatchObject({
      status: "applied",
      summary: { imported: { inserted: 0, updated: 1 }, assessmentId },
    });
    // The untouched question keeps its version; the test now serves the reworded one.
    expect(await onTest()).toEqual(["How many? v1", "New: ___ v2"]);
  });

  it("addNewQuestions: a revision puts its new questions at the end of a live quiz and leaves the rest", async () => {
    const root = mkdtempSync(join(tmpdir(), "bloom-packs-"));
    const name = "test-add-new-questions-pack";
    mkdirSync(join(root, name));
    const head = "external_id,course,learning_target,type,stem,correct,points,explanation";
    const row = (n: number) =>
      `AN-${n},Physical Science A,U1.LT2,numeric,Question ${n}?,${n},1,${n}.`;
    const def = {
      name,
      teacherEmail: "EricksonJ@cadott.k12.wi.us",
      course: "Physical Science A",
      bank: "PS · Add-new bank",
      assessment: { title: "Add-new quiz", type: "formative" as const, instructions: "Two." },
    };
    writeFileSync(join(root, name, "questions.csv"), [head, row(1), row(2)].join("\n"));
    const first = await applyPack(def, root);
    const assessmentId = (first as unknown as { summary: { assessmentId: string } }).summary
      .assessmentId;
    const onQuiz = async () =>
      (
        await db
          .select({ stem: schema.questions.stem, version: schema.questions.version })
          .from(schema.assessmentQuestions)
          .innerJoin(
            schema.assessmentSections,
            eq(schema.assessmentQuestions.sectionId, schema.assessmentSections.id)
          )
          .innerJoin(
            schema.questions,
            eq(schema.assessmentQuestions.questionId, schema.questions.id)
          )
          .where(eq(schema.assessmentSections.assessmentId, assessmentId))
          .orderBy(schema.assessmentQuestions.sortOrder)
      ).map((q) => `${q.stem} v${q.version}`);
    expect(await onQuiz()).toEqual(["Question 1? v1", "Question 2? v1"]);

    writeFileSync(
      join(root, name, "questions.csv"),
      [head, row(1), row(2), row(3), row(4)].join("\n")
    );
    const out = await applyPack(
      {
        ...def,
        revision: 2,
        revisionOnly: ["AN-3", "AN-4"],
        assessment: { ...def.assessment, instructions: "Four.", addNewQuestions: true },
      },
      root
    );
    expect(out).toMatchObject({
      status: "applied",
      summary: { imported: { inserted: 2, updated: 0 }, assessmentId },
    });
    expect(await onQuiz()).toEqual([
      "Question 1? v1",
      "Question 2? v1",
      "Question 3? v1",
      "Question 4? v1",
    ]);
    const quiz = await db.query.assessments.findFirst({
      columns: { instructions: true },
      where: eq(schema.assessments.id, assessmentId),
    });
    expect(quiz?.instructions).toBe("Four.");
  });

  it("no real pack puts a measurement unit in the CSV's course-unit column", () => {
    for (const def of listPacks()) {
      const file = join(process.cwd(), "content", "packs", def.name, "questions.csv");
      if (!existsSync(file)) continue;
      for (const r of parseCsvRecords(readFileSync(file, "utf8")).records)
        expect(r.unit && r.unit === r.unit_2 ? `${def.name}: ${r.external_id}` : "").toBe("");
    }
  });

  it("skips a pack whose teacher is missing and leaves it unapplied for next time", async () => {
    const out = await applyAllPacks("/nonexistent");
    expect(out).toEqual([]);
  });
});
