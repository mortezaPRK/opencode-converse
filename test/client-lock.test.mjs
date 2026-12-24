import assert from "node:assert/strict";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ALREADY_RUNNING, acquireConversationLock, clientIdentity } from "../dist/client/lock.js";
import { stateDir } from "../dist/client/engine.js";

async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), "converse-lock-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { platform: process.platform, home, env: {} };
  return { options, lock: join(stateDir(options), "conversation.lock") };
}

test("only one conversation runs at a time, and releasing lets the next one start", async (t) => {
  const { options, lock } = await sandbox(t);
  const first = acquireConversationLock(options);
  assert.ok(existsSync(lock));
  assert.throws(() => acquireConversationLock(options), { message: ALREADY_RUNNING });
  first.release();
  assert.equal(existsSync(lock), false);
  const second = acquireConversationLock(options);
  second.release();
});

test("releasing twice is harmless and never removes another conversation's lock", async (t) => {
  const { options, lock } = await sandbox(t);
  const first = acquireConversationLock(options);
  first.release();
  const second = acquireConversationLock(options);
  first.release();
  assert.ok(existsSync(lock), "the stale handle does not remove the new holder's lock");
  assert.throws(() => acquireConversationLock(options), { message: ALREADY_RUNNING });
  second.release();
});

test("a holder whose process is gone is replaced at once", async (t) => {
  const { options, lock } = await sandbox(t);
  const dead = acquireConversationLock({ ...options, pid: 999_999, beatMs: 60_000 });
  const next = acquireConversationLock({ ...options, alive: (pid) => pid !== 999_999 });
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
  next.release();
  dead.release();
});

test("a holder that stopped touching its lock is replaced once it is stale", async (t) => {
  const { options, lock } = await sandbox(t);
  const sleeper = acquireConversationLock({ ...options, beatMs: 60_000, alive: () => true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const next = acquireConversationLock({ ...options, alive: () => true });
  next.release();
  sleeper.release();
});

test("a taker that lost the race for a stale lock leaves the winner's lock alone", async (t) => {
  const { options, lock } = await sandbox(t);
  const dead = acquireConversationLock({ ...options, pid: 999_999, beatMs: 60_000 });
  let winner;
  const alive = () => false;
  assert.throws(
    () =>
      acquireConversationLock({
        ...options,
        // Another taker finishes between judging the lock stale and removing it.
        alive: () => {
          winner ??= acquireConversationLock({ ...options, alive });
          return false;
        },
      }),
    { message: ALREADY_RUNNING },
  );
  assert.ok(existsSync(lock));
  assert.throws(() => acquireConversationLock(options), { message: ALREADY_RUNNING });
  winner.release();
  assert.ok(!existsSync(lock), "the winner still owned its lock");
  dead.release();
});

test("a live holder that keeps touching its lock is never replaced", async (t) => {
  const { options, lock } = await sandbox(t);
  const holder = acquireConversationLock({ ...options, beatMs: 20, alive: () => true });
  const old = new Date(Date.now() - 10_000);
  utimesSync(lock, old, old);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.throws(() => acquireConversationLock({ ...options, alive: () => true }), {
    message: ALREADY_RUNNING,
  });
  holder.release();
});

test("a holder learns when another process took its lock over", async (t) => {
  const { options, lock } = await sandbox(t);
  let lost = 0;
  const holder = acquireConversationLock({
    ...options,
    beatMs: 20,
    onLost: () => lost++,
  });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "someone-else" }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lost, 1);
  holder.release();
  assert.ok(existsSync(lock), "a lost lock is never removed by its former holder");
});

test("the client identity is stable, anonymous and repaired when damaged", async (t) => {
  const { options } = await sandbox(t);
  const first = clientIdentity(options);
  assert.match(first, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(clientIdentity(options), first);
  writeFileSync(join(stateDir(options), "client-id"), "not valid!");
  const repaired = clientIdentity(options);
  assert.match(repaired, /^[A-Za-z0-9-]{8,64}$/);
  assert.notEqual(repaired, first);
  assert.equal(clientIdentity(options), repaired);
});
