"use server";

import { and, eq, inArray, sql } from "drizzle-orm";
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { getDb } from "@/db";
import { fixedSlots, users } from "@/db/schema";
import { audit } from "@/lib/audit";
import { requireUser } from "@/lib/dal";
import { MAX_FIXED_SLOTS, isFixedSlotTime, isFixedSlotWeekday, slotLabel } from "@/lib/fixed-slot-rules";
import { activateFixedSlot, endFixedSlot, fillFixedSlots } from "@/lib/fixed-slots";
import { fieldErrors, type FormState } from "@/lib/forms";
import { notifyFixedFill, notifyFixedSlotDecision, notifyFixedSlotEnded, notifyFixedSlotRequested, notifySeatOpened } from "@/lib/notify";
import { hitRateLimit } from "@/lib/rate-limit";
import { sameWeekdayFixedSlot } from "@/lib/same-day";

const slotSchema = z.object({
  weekday: z.coerce.number({ error: "Bir gün seç." }).int().refine(isFixedSlotWeekday, { error: "Pazartesi ile cumartesi arasında bir gün seç." }),
  startTime: z.string({ error: "Bir saat seç." }).refine(isFixedSlotTime, { error: "Dersler saat başında başlar; listeden bir saat seç." }),
});

const isUniqueViolation = (error: unknown) => {
  const code = error as { code?: string; cause?: { code?: string } } | null;
  return code?.code === "23505" || code?.cause?.code === "23505";
};

const sameWeekdayError = (slot: { weekday: number; startTime: string; status: string }) =>
  `${slotLabel(slot)} ${slot.status === "pending" ? "için bekleyen bir sabit saat talebin" : "sabit saatin"} var. Günde tek ders alınabildiği için aynı güne ikinci bir sabit saat eklenemez; saatini değiştirmek istersen mevcut sabit saatini değiştir.`;

/** Member asks for a standing weekly time; a trainer approves it once. */
export async function requestFixedSlot(_: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser({ role: "member", next: "/sabit-saatler" });
  if (user.awaitingApproval) return { error: "Üyeliğin stüdyo onayı bekliyor. Onaylandığında sabit saat isteyebilirsin." };
  const parsed = slotSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  // Each request notifies every trainer.
  if (await hitRateLimit(`fixed-slot:${user.id}`, 10, 24 * 60 * 60 * 1000)) return { error: "Bugün çok fazla sabit saat talebi gönderdin. Yarın tekrar dene." };

  const db = await getDb();
  const [{ open }] = await db.select({ open: sql<number>`count(*)::int` }).from(fixedSlots)
    .where(and(eq(fixedSlots.memberId, user.id), inArray(fixedSlots.status, ["pending", "active"])));
  if (open >= MAX_FIXED_SLOTS) return { error: `En fazla ${MAX_FIXED_SLOTS} sabit saatin olabilir. Yenisini eklemek için birini kaldır.` };
  const sameWeekday = await sameWeekdayFixedSlot(db, user.id, parsed.data.weekday, parsed.data.startTime);
  if (sameWeekday) return { error: sameWeekdayError(sameWeekday) };

  let slotId: string;
  try {
    const [created] = await db.insert(fixedSlots).values({ memberId: user.id, weekday: parsed.data.weekday, startTime: parsed.data.startTime }).returning({ id: fixedSlots.id });
    slotId = created.id;
  } catch (error) {
    if (isUniqueViolation(error)) return { error: `${slotLabel(parsed.data)} için zaten bir sabit saatin ya da bekleyen talebin var.` };
    throw error;
  }
  after(() => notifyFixedSlotRequested(slotId));
  refresh();
  return { ok: true, message: `${slotLabel(parsed.data)} talebin eğitmene iletildi. Onaylanınca o saatteki derslere her hafta otomatik eklenirsin.` };
}

/** Trainer approves (and books the member into upcoming classes at once) or rejects a request. */
export async function decideFixedSlot(_: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser({ role: "trainer" });
  const parsed = z.object({ slotId: z.uuid(), decision: z.enum(["approve", "reject"]) }).safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: "Talep bulunamadı." };

  const db = await getDb();
  if (parsed.data.decision === "approve") {
    // One class per day: an older request for a second time on a weekday the member already has.
    const [request] = await db.select({ memberId: fixedSlots.memberId, weekday: fixedSlots.weekday, startTime: fixedSlots.startTime, replacesSlotId: fixedSlots.replacesSlotId })
      .from(fixedSlots).where(eq(fixedSlots.id, parsed.data.slotId)).limit(1);
    const clash = request && await sameWeekdayFixedSlot(db, request.memberId, request.weekday, request.startTime, request.replacesSlotId ?? undefined);
    if (clash && clash.id !== parsed.data.slotId) return { error: `Üyenin ${slotLabel(clash)} sabit saati var; günde tek ders alınabildiği için aynı güne ikinci sabit saat onaylanamaz. Talebi reddedebilir ya da önce diğer saati kaldırabilirsin.` };
  }
  const decided = await db.update(fixedSlots).set({ status: parsed.data.decision === "approve" ? "active" : "rejected", decidedAt: new Date() })
    .where(and(eq(fixedSlots.id, parsed.data.slotId), eq(fixedSlots.status, "pending"))).returning({ id: fixedSlots.id, replacesSlotId: fixedSlots.replacesSlotId });
  if (!decided.length) return { error: "Bu talep az önce değişti (üye geri çekmiş olabilir). Sayfayı yenile." };

  await audit(user.id, `fixed_slot.${parsed.data.decision}`, { type: "fixed_slot", id: parsed.data.slotId });
  // A permanent time change: the old time ends first, so its seats are free before the new time is filled.
  const replaced = parsed.data.decision === "approve" && decided[0].replacesSlotId ? await endFixedSlot(decided[0].replacesSlotId, {}) : null;
  const result = parsed.data.decision === "approve" ? await fillFixedSlots({ slotId: parsed.data.slotId }) : { booked: [], full: [] };
  after(async () => {
    for (const lessonId of new Set(replaced?.freed.map((row) => row.lessonId) ?? [])) await notifySeatOpened(lessonId);
    await notifyFixedSlotDecision(parsed.data.slotId, result.booked.length);
    // Only the "class was full" alerts: the decision message above already says how many were booked.
    await notifyFixedFill({ booked: [], full: result.full });
  });
  // The request card disappears once decided, so the outcome travels in the URL to a page notice.
  redirect(parsed.data.decision === "reject" ? "/egitmen-paneli/sabit-saatler?karar=ret"
    : `/egitmen-paneli/sabit-saatler?karar=onay&eklendi=${result.booked.length}&dolu=${result.full.length}`);
}

/** Member withdraws their own fixed time, or a trainer ends any member's. */
export async function stopFixedSlot(_: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  const slotId = z.uuid().safeParse(formData.get("slotId"));
  if (!slotId.success) return { error: "Sabit saat bulunamadı." };

  const result = await endFixedSlot(slotId.data, user.role === "trainer" ? {} : { memberId: user.id });
  if (!result) return { error: "Bu sabit saat zaten sona ermiş." };
  if (user.role === "trainer") await audit(user.id, "fixed_slot.stop", { type: "fixed_slot", id: slotId.data }, `${result.freed.length} rezervasyon iptal edildi`);
  after(async () => {
    await notifyFixedSlotEnded(slotId.data, user.role === "trainer" ? "trainer" : "member");
    for (const lessonId of new Set(result.freed.map((row) => row.lessonId))) await notifySeatOpened(lessonId);
  });
  // The row disappears once ended, so the outcome travels in the URL to a page notice.
  redirect(`${user.role === "trainer" ? "/egitmen-paneli/sabit-saatler" : "/sabit-saatler"}?kaldirildi=1&iptal=${result.freed.length}&kalan=${result.kept}`);
}

/** Trainer fixes a member's weekly time(s) directly, e.g. Tuesday and Thursday 20:00; no request needed. */
export async function assignFixedSlots(_: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser({ role: "trainer" });
  const parsed = z.object({
    memberId: z.uuid({ error: "Bir üye seç." }),
    weekdays: z.array(z.coerce.number().int().refine(isFixedSlotWeekday)).min(1, { error: "En az bir gün seç." }),
    startTime: slotSchema.shape.startTime,
  }).safeParse({ memberId: formData.get("memberId") || undefined, weekdays: formData.getAll("weekdays"), startTime: formData.get("startTime") || undefined });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };

  const db = await getDb();
  const [member] = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(eq(users.id, parsed.data.memberId), eq(users.role, "member"), sql`${users.deletedAt} is null`)).limit(1);
  if (!member) return { error: "Üye bulunamadı." };

  const slotIds: string[] = [];
  const skipped: string[] = [], fixedDays: string[] = [];
  for (const weekday of [...new Set(parsed.data.weekdays)]) {
    // One class per day: a weekday that already has another time of this member's is left as it is.
    const clash = await sameWeekdayFixedSlot(db, member.id, weekday, parsed.data.startTime);
    if (clash) { skipped.push(slotLabel(clash)); continue; }
    fixedDays.push(slotLabel({ weekday, startTime: parsed.data.startTime }));
    const slotId = await activateFixedSlot(member.id, { weekday, startTime: parsed.data.startTime });
    if (slotId) slotIds.push(slotId);
  }
  const skippedNote = skipped.length ? ` ${skipped.join(", ")} sabit saati olduğu için o gün(ler)e ikinci saat eklenmedi (günde tek ders).` : "";
  if (!slotIds.length) return fixedDays.length ? { ok: true, message: `${member.name} bu gün ve saatlerde zaten sabit.${skippedNote}` } : { error: `${member.name} için sabit saat eklenmedi.${skippedNote}` };

  let booked = 0, full = 0;
  for (const slotId of slotIds) {
    await audit(user.id, "fixed_slot.assign", { type: "fixed_slot", id: slotId }, `üye ${member.id}`);
    const result = await fillFixedSlots({ slotId });
    booked += result.booked.length; full += result.full.length;
    after(async () => {
      await notifyFixedSlotDecision(slotId, result.booked.length);
      await notifyFixedFill({ booked: [], full: result.full });
    });
  }
  refresh();
  const days = fixedDays.join(", ");
  return { ok: true, message: `${member.name} için ${days} sabitlendi.${skippedNote} ${booked ? `Açık olan ${booked} derse eklendi.` : "Bu saatte henüz ders yok; ders açıldıkça otomatik eklenecek."}${full ? ` ${full} ders dolu olduğu için bekleme listesine alındı.` : ""}` };
}

/**
 * Member asks to move an active fixed time for good (e.g. every Tuesday → every Wednesday). The current
 * time keeps going until a trainer approves. Moving a single week is a booking change instead.
 */
export async function requestFixedSlotChange(_: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser({ role: "member", next: "/sabit-saatler" });
  const parsed = slotSchema.extend({ slotId: z.uuid() }).safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  if (await hitRateLimit(`fixed-slot:${user.id}`, 10, 24 * 60 * 60 * 1000)) return { error: "Bugün çok fazla sabit saat talebi gönderdin. Yarın tekrar dene." };

  const db = await getDb();
  const [current] = await db.select({ id: fixedSlots.id, weekday: fixedSlots.weekday, startTime: fixedSlots.startTime }).from(fixedSlots)
    .where(and(eq(fixedSlots.id, parsed.data.slotId), eq(fixedSlots.memberId, user.id), eq(fixedSlots.status, "active"))).limit(1);
  if (!current) return { error: "Bu sabit saat artık aktif değil. Sayfayı yenile." };
  if (current.weekday === parsed.data.weekday && current.startTime === parsed.data.startTime) return { error: "Yeni gün ya da saat, şimdikinden farklı olmalı." };
  const [waiting] = await db.select({ id: fixedSlots.id }).from(fixedSlots)
    .where(and(eq(fixedSlots.replacesSlotId, current.id), eq(fixedSlots.status, "pending"))).limit(1);
  if (waiting) return { error: "Bu saat için bekleyen bir değişiklik talebin var. Önce onu geri çek." };
  // The time being replaced does not count: moving Tuesday 08:00 to Tuesday 18:00 is fine.
  const sameWeekday = await sameWeekdayFixedSlot(db, user.id, parsed.data.weekday, parsed.data.startTime, current.id);
  if (sameWeekday) return { error: sameWeekdayError(sameWeekday) };

  let slotId: string;
  try {
    const [created] = await db.insert(fixedSlots).values({ memberId: user.id, weekday: parsed.data.weekday, startTime: parsed.data.startTime, replacesSlotId: current.id }).returning({ id: fixedSlots.id });
    slotId = created.id;
  } catch (error) {
    if (isUniqueViolation(error)) return { error: `${slotLabel(parsed.data)} için zaten bir sabit saatin ya da bekleyen talebin var.` };
    throw error;
  }
  after(() => notifyFixedSlotRequested(slotId));
  refresh();
  return { ok: true, message: `Her hafta ${slotLabel(current)} yerine ${slotLabel(parsed.data)} talebin eğitmene iletildi. Onaylanana kadar şimdiki saatin devam eder.` };
}
