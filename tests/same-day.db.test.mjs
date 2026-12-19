// Runs the real same-day rule against an in-memory Postgres (see the "test" script for the flags).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "../src/db/schema.ts";
import { addDays, atStudioTime, isSunday, todayKey } from "../src/lib/format.ts";
import { slotOf } from "../src/lib/fixed-slot-rules.ts";
import { canMoveOnline, dayWord, doubleBookedDays, membersBusyThatDay, offerMove, sameDayBooking, sameDayMessage, sameWeekdayFixedSlot } from "../src/lib/same-day.ts";

async function setup() {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const [trainer] = await db.insert(schema.users).values({ name: "E", email: "e@test", passwordHash: "x", role: "trainer" }).returning();
  const [member] = await db.insert(schema.users).values({ name: "U", email: "u@test", passwordHash: "x", role: "member" }).returning();
  let day = addDays(todayKey(), 3); while (isSunday(day)) day = addDays(day, 1);
  const lesson = async (d, time, status = "published") => (await db.insert(schema.lessons).values({ trainerId: trainer.id, startsAt: atStudioTime(d, time), endsAt: new Date(atStudioTime(d, time).getTime() + 50 * 60_000), durationMin: 50, capacity: 4, status }).returning())[0];
  const book = async (l, status) => (await db.insert(schema.bookings).values({ lessonId: l.id, memberId: member.id, status }).returning())[0];
  return { db, member, day, lesson, book };
}

test("günde tek ders: bekleyen ya da onaylı talep o günü doldurur; iptal/ret, başka gün ve kendisi saymaz", async () => {
  const { db, member, day, lesson, book } = await setup();
  const morning = await lesson(day, "10:00"), evening = await lesson(day, "19:00"), nextDay = await lesson(addDays(day, 1), "10:00");
  const b = await book(morning, "pending");
  assert.equal((await sameDayBooking(db, member.id, evening.startsAt))?.id, b.id, "bekleyen talep saymalı");
  await db.update(schema.bookings).set({ status: "approved" });
  assert.equal((await sameDayBooking(db, member.id, evening.startsAt, { lock: true }))?.id, b.id, "onaylı ders saymalı");
  assert.equal(await sameDayBooking(db, member.id, nextDay.startsAt), null, "ertesi gün serbest");
  assert.equal(await sameDayBooking(db, member.id, evening.startsAt, { exceptBookingId: b.id }), null, "kaydırılan ders kendini engellemez");
  assert.equal(await sameDayBooking(db, member.id, morning.startsAt, { exceptLessonId: morning.id }), null);
  for (const status of ["cancelled", "rejected"]) {
    await db.update(schema.bookings).set({ status });
    assert.equal(await sameDayBooking(db, member.id, evening.startsAt), null, `${status} saymamalı`);
  }
});

test("Bugün bitişik; Yarın; O gün", () => {
  assert.equal(dayWord(atStudioTime(todayKey(), "23:00")), "Bugün");
  assert.equal(dayWord(atStudioTime(addDays(todayKey(), 1), "08:00")), "Yarın");
  assert.equal(dayWord(atStudioTime(addDays(todayKey(), 2), "08:00")), "O gün");
});

test("sabit saat, üyenin o gün başka dersi varsa ikinci ders eklemez", async () => {
  const { db, member, day, lesson, book } = await setup();
  globalThis.smedaDb = Promise.resolve(db);
  const { fillFixedSlots } = await import("../src/lib/fixed-slots.ts");
  const morning = await lesson(day, "10:00"), evening = await lesson(day, "19:00");
  await book(morning, "pending");
  await db.insert(schema.fixedSlots).values({ memberId: member.id, ...slotOf(evening.startsAt), status: "active" });
  const result = await fillFixedSlots();
  assert.deepEqual(result.booked, []);
  assert.equal((await db.select().from(schema.bookings)).length, 1);
});

test("kaydırılamayan derste mesaj kaydır demez: geçmiş ders, son 3 saat, dolu ders", () => {
  const hour = 3_600_000, now = Date.now();
  const past = { startsAt: new Date(now - hour), status: "approved", fixedSlotId: null };
  assert.equal(canMoveOnline(past), false);
  assert.match(sameDayMessage(past), /dersin vardı\. Günde tek ders alabilirsin\.$/);
  const soon = { startsAt: new Date(now + hour), status: "approved", fixedSlotId: null };
  assert.equal(offerMove(soon, true), false);
  assert.match(sameDayMessage(soon), /stüdyoyla iletişime geç/);
  const soonPending = { ...soon, status: "pending" };
  assert.equal(offerMove(soonPending, true), true, "bekleyen talep son saatlerde de kayabilir");
  const later = { startsAt: new Date(now + 24 * hour), status: "approved", fixedSlotId: "x" };
  assert.equal(offerMove(later, false), false);
  assert.match(sameDayMessage(later, false), /yer kalmadı/);
  assert.match(sameDayMessage(later, true), /bu haftaki dersini kaydır\.$/);
});

test("aynı haftagününe ikinci sabit saat yok; birleştirmede aynı güne düşen dersler bulunur", async () => {
  const { db, member, day, lesson, book } = await setup();
  const [slot] = await db.insert(schema.fixedSlots).values({ memberId: member.id, weekday: 2, startTime: "08:00", status: "active" }).returning();
  assert.equal((await sameWeekdayFixedSlot(db, member.id, 2, "18:00"))?.id, slot.id);
  assert.equal(await sameWeekdayFixedSlot(db, member.id, 2, "18:00", slot.id), null, "değiştirilen saat sayılmaz");
  assert.equal(await sameWeekdayFixedSlot(db, member.id, 3, "18:00"), null);
  await book(await lesson(day, "10:00"), "approved");
  assert.deepEqual(await doubleBookedDays(db, member.id), []);
  await book(await lesson(day, "19:00"), "pending");
  assert.deepEqual(await doubleBookedDays(db, member.id), [day]);
});

test("eğitmen üye eklerken, o gün başka dersi olan üyeler (bu ders hariç) işaretlenir", async () => {
  const { db, member, day, lesson, book } = await setup();
  const morning = await lesson(day, "10:00"), evening = await lesson(day, "19:00"), nextDay = await lesson(addDays(day, 1), "10:00");
  assert.equal((await membersBusyThatDay(db, evening.startsAt, evening.id)).size, 0);
  const b = await book(morning, "pending");
  assert.equal((await membersBusyThatDay(db, evening.startsAt, evening.id)).get(member.id)?.getTime(), morning.startsAt.getTime());
  assert.equal((await membersBusyThatDay(db, morning.startsAt, morning.id)).size, 0, "eklenen dersin kendisi sayılmaz");
  assert.equal((await membersBusyThatDay(db, nextDay.startsAt, nextDay.id)).size, 0, "başka gün sayılmaz");
  await db.update(schema.bookings).set({ status: "cancelled" }).where(eq(schema.bookings.id, b.id));
  assert.equal((await membersBusyThatDay(db, evening.startsAt, evening.id)).size, 0, "iptal edilen sayılmaz");
});
