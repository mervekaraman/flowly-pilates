import "server-only";
import { and, eq, gte, inArray, lt, ne } from "drizzle-orm";
import type { Db } from "@/db";
import { bookings, fixedSlots, lessons, users } from "@/db/schema";
import { addDays, dayKey, dayRange, formatTime, todayKey } from "@/lib/format";
import { studio } from "@/lib/studio";

/**
 * One class per day: the member's other waiting or confirmed class on the same studio day, if any.
 * Pass a transaction with `lock` to lock the member's row first, so two requests sent at the same
 * moment for different hours of one day are handled one after the other and the second sees the first.
 * ("no key update" still queues same-member requests but does not hold up notifications or sessions.)
 */
export async function sameDayBooking(db: Db, memberId: string, startsAt: Date, options: { exceptBookingId?: string; exceptLessonId?: string; lock?: boolean } = {}) {
  if (options.lock) await db.select({ id: users.id }).from(users).where(eq(users.id, memberId)).for("no key update");
  const [from, to] = dayRange(dayKey(startsAt));
  const [row] = await db.select({ id: bookings.id, status: bookings.status, startsAt: lessons.startsAt, fixedSlotId: bookings.fixedSlotId })
    .from(bookings).innerJoin(lessons, eq(lessons.id, bookings.lessonId))
    .where(and(eq(bookings.memberId, memberId), inArray(bookings.status, ["pending", "approved"]), eq(lessons.status, "published"),
      gte(lessons.startsAt, from), lt(lessons.startsAt, to),
      options.exceptBookingId ? ne(bookings.id, options.exceptBookingId) : undefined,
      options.exceptLessonId ? ne(lessons.id, options.exceptLessonId) : undefined))
    .limit(1);
  return row ?? null;
}

type OtherClass = { startsAt: Date; status: string; fixedSlotId: string | null };

/** Whether the member can still move that class online (it has not started, and is not too close for an approved one). */
export function canMoveOnline(other: Pick<OtherClass, "startsAt" | "status">, now = Date.now()): boolean {
  const hoursLeft = (other.startsAt.getTime() - now) / 3_600_000;
  if (hoursLeft <= 0) return false;
  return other.status !== "approved" || hoursLeft >= studio.rescheduleHours;
}

/** "Bugün", "Yarın" or "O gün", for the studio day of `date`. */
export function dayWord(date: Date): string {
  const day = dayKey(date), today = todayKey();
  if (day === today) return "Bugün";
  if (day === addDays(today, 1)) return "Yarın";
  return "O gün";
}

/**
 * What a member sees when they pick another hour on a day they already have a class.
 * `targetOpen`: the hour they picked still has a seat (otherwise there is nothing to move into).
 */
export function sameDayMessage(other: OtherClass, targetOpen = true): string {
  const fixed = Boolean(other.fixedSlotId);
  const started = other.startsAt.getTime() <= Date.now();
  const head = `${dayWord(other.startsAt)} saat ${formatTime(other.startsAt)} ${fixed ? "sabit dersin" : "dersin"} ${started ? "vardı" : "var"}. Günde tek ders alabilirsin`;
  if (started) return `${head}.`;
  if (!canMoveOnline(other)) return `${head}. Derse ${studio.rescheduleHours} saatten az kaldığı için çevrimiçi değişiklik kapandı; değiştirmek istersen stüdyoyla iletişime geç.`;
  if (!targetOpen) return `${head}; bu derste yer kalmadı.`;
  return `${head}; bu saate geçmek istersen ${fixed ? "bu haftaki dersini" : "dersini"} kaydır.`;
}

/** Whether to offer "Dersimi Bu Saate Kaydır" (true) or only "Dersimi Gör" (false). */
export const offerMove = (other: OtherClass, targetOpen: boolean) => targetOpen && canMoveOnline(other);

/**
 * One class per day applies to fixed weekly times too: the member's other open time (active or
 * requested) on the same weekday, if any. `exceptSlotId` is a time being replaced.
 */
export async function sameWeekdayFixedSlot(db: Db, memberId: string, weekday: number, startTime: string, exceptSlotId?: string) {
  const [row] = await db.select({ id: fixedSlots.id, weekday: fixedSlots.weekday, startTime: fixedSlots.startTime, status: fixedSlots.status }).from(fixedSlots)
    .where(and(eq(fixedSlots.memberId, memberId), eq(fixedSlots.weekday, weekday), ne(fixedSlots.startTime, startTime), inArray(fixedSlots.status, ["pending", "active"]),
      exceptSlotId ? ne(fixedSlots.id, exceptSlotId) : undefined))
    .limit(1);
  return row ?? null;
}

/**
 * For the trainer's "add a member" list: every member's other waiting or confirmed class on the same
 * studio day as `startsAt` (not this class), as memberId → start time. Adding stays allowed; it is a hint.
 */
export async function membersBusyThatDay(db: Db, startsAt: Date, exceptLessonId: string): Promise<Map<string, Date>> {
  const [from, to] = dayRange(dayKey(startsAt));
  const rows = await db.select({ memberId: bookings.memberId, startsAt: lessons.startsAt }).from(bookings).innerJoin(lessons, eq(lessons.id, bookings.lessonId))
    .where(and(inArray(bookings.status, ["pending", "approved"]), eq(lessons.status, "published"), gte(lessons.startsAt, from), lt(lessons.startsAt, to), ne(lessons.id, exceptLessonId)))
    .orderBy(lessons.startsAt);
  const busy = new Map<string, Date>();
  for (const row of rows) if (!busy.has(row.memberId)) busy.set(row.memberId, row.startsAt);
  return busy;
}

/** Future days on which the member now holds two or more classes, e.g. after merging two accounts. */
export async function doubleBookedDays(db: Db, memberId: string): Promise<string[]> {
  const rows = await db.select({ startsAt: lessons.startsAt }).from(bookings).innerJoin(lessons, eq(lessons.id, bookings.lessonId))
    .where(and(eq(bookings.memberId, memberId), inArray(bookings.status, ["pending", "approved"]), eq(lessons.status, "published"), gte(lessons.startsAt, new Date())));
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(dayKey(row.startsAt), (counts.get(dayKey(row.startsAt)) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([day]) => day).sort();
}
