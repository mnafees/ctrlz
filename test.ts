// End-to-end check against real Archil sandboxes. Run: npm test
// It uses its own sandbox name prefix (set by the npm script), so it never touches a real main.
import assert from "node:assert/strict";
import * as ctrlz from "./src/ctrlz.ts";

if (!process.env.CTRLZ_PREFIX) {
  console.error("Run this with npm test. Without CTRLZ_PREFIX it would create and destroy the real main.");
  process.exit(1);
}
if ((await ctrlz.list()).length) {
  console.error(`Sandboxes named ${process.env.CTRLZ_PREFIX}* are left over from an earlier run. Delete them first.`);
  process.exit(1);
}

const count = async (db: string) => Number((await ctrlz.sql(db, "select count(*) from made")).match(/^\s*(\d+)\s*$/m)?.[1]);
const has = async (db: string, table: string) =>
  (await ctrlz.sql(db, `select to_regclass('${table}') is not null as present`)).includes(" t");
const check = (name: string) => console.log(`ok  ${name}`);

try {
  await ctrlz.init();

  // Isolation
  await ctrlz.branch("t-a");
  assert.match(await ctrlz.sql("t-a", "create table made(x int)"), /recorded as step 1 of t-a/);
  assert(!(await has("main", "made")), "main must not see a branch's write");
  await ctrlz.branch("t-b");
  assert(!(await has("t-b", "made")), "a sibling branch must not see it either");
  check("branches are isolated from main and from each other");

  // Steps: writes are recorded, reads are not
  assert.doesNotMatch(await ctrlz.sql("t-a", "select count(*) from made"), /recorded/);
  assert.match(await ctrlz.sql("t-a", "insert into made values (1)"), /step 2/);
  assert.match(await ctrlz.sql("t-a", "insert into made values (2)"), /step 3/);
  assert.equal((await ctrlz.log("t-a")).length, 3);
  await ctrlz.sql("t-b", "create sequence s");
  assert.match(await ctrlz.sql("t-b", "select setval('s', 41)"), /step 2/, "a sequence change has no transaction id but is still a step");
  assert.doesNotMatch(await ctrlz.sql("t-b", "select last_value from s"), /recorded/);
  check("writes are recorded as steps, reads are not");

  // Time travel
  await ctrlz.branch("t-r1", "t-a@1");
  await ctrlz.branch("t-r2", "t-a@2");
  await ctrlz.branch("t-r3", "t-a@3");
  assert.deepEqual([await count("t-r1"), await count("t-r2"), await count("t-r3"), await count("t-a")], [0, 1, 2, 2]);
  assert.equal((await ctrlz.log("t-r1")).length, 1, "a rewound branch keeps only the steps it contains");
  await assert.rejects(ctrlz.branch("t-x", "t-a@9"), /has steps 0 to 3/);
  for (let i = 0; i < 3; i++) assert.doesNotMatch(await ctrlz.sql("t-r3", "select count(*) from made"), /recorded/);
  assert.equal((await ctrlz.log("t-r3")).length, 3, "reads on a freshly rewound branch are not steps");
  check("a branch can be created from any earlier step");

  // Promote replays the branch's steps, including the inherited ones
  await ctrlz.sql("t-r1", "insert into made values (9)");
  assert.equal(await ctrlz.promote("t-r1"), 2);
  assert.equal(await count("main"), 1);
  check("promote applies a rewound branch to main");

  await ctrlz.branch("t-rr", "t-r1@1");
  assert.equal(await count("t-rr"), 0, "a rewound branch can itself be rewound to the step it started from");
  await assert.rejects(ctrlz.rm("t-r1"), /still has branches forked from it: t-rr/);
  assert((await ctrlz.list()).some((r) => r.name === "t-r1@1"), "a refused rm deletes nothing");
  check("a rewound branch can be rewound, and rm refuses a branch with children");

  await assert.rejects(ctrlz.promote("t-a"), /main has changed/);
  check("promote refuses a branch that started from an older main");

  await ctrlz.branch("t-undo", "main@0");
  assert(!(await has("t-undo", "made")), "main@0 is main before the promote");
  check("main can be branched from before a promote");

  // Guard rails
  await assert.rejects(ctrlz.sql("main", "create table nope(x int)"), /permission denied/);
  check("main rejects direct writes");

  await ctrlz.branch("t-d");
  await assert.rejects(ctrlz.sql("t-d", "begin; create table half(x int); commit; select 1/0"), /can no longer be promoted/);
  await assert.rejects(ctrlz.promote("t-d"), /cannot be promoted/);
  check("a branch left half-changed by a failed statement cannot be promoted");

  await ctrlz.branch("t-e");
  await ctrlz.sql("t-e", "select 1");
  await assert.rejects(ctrlz.promote("t-e"), /nothing to promote/);
  await assert.rejects(ctrlz.branch("Bad Name"), /bad branch name/);
  await assert.rejects(ctrlz.branch("a--b"), /bad branch name/);
  await assert.rejects(ctrlz.branch("t-a"), /already exists/);
  await assert.rejects(ctrlz.rm("main"), /refusing/);
  check("bad names, duplicates and deleting main are refused");

  await ctrlz.rm("t-b");
  assert(!(await ctrlz.list()).some((r) => r.name.startsWith("t-b")), "rm removes the branch and its snapshots");
  check("rm removes a branch and its snapshots");

  console.log("PASS");
} finally {
  console.log(`cleanup: deleted ${await ctrlz.destroy()} sandboxes`);
}
