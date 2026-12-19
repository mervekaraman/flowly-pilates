import { notFound, redirect } from "next/navigation";
import { RescheduleForm } from "@/components/flowly/forms";
import { AppShell } from "@/components/flowly/shell";
import { Notice, TopBar } from "@/components/flowly/ui";
import { requireUser } from "@/lib/dal";
import { dayKey, formatDayLong, formatTime, lessonLevelLabels } from "@/lib/format";
import { getMemberBooking, isUuid, listLessons, listMemberBookings } from "@/lib/queries";
import { studio } from "@/lib/studio";

export const metadata = { title: "Rezervasyonu değiştir" };

export default async function ReschedulePage({ params, searchParams }: PageProps<"/rezervasyonlar/[id]/degistir">) {
  const { id } = await params;
  const { ders } = await searchParams;
  const now = new Date();
  // Keep the chosen class through a login, so "Dersimi Bu Saate Kaydır" still lands on it.
  const user = await requireUser({ role: "member", next: `/rezervasyonlar/${id}/degistir${typeof ders === "string" && isUuid(ders) ? `?ders=${ders}` : ""}` });
  const booking = await getMemberBooking(user.id, id);
  if (!booking) notFound();
  if (!["pending", "approved"].includes(booking.status) || booking.startsAt.getTime() <= now.getTime()) redirect(`/rezervasyonlar/${id}`);
  const locked = booking.status === "approved" && (booking.startsAt.getTime() - now.getTime()) / 3_600_000 < studio.rescheduleHours;
  const rows = locked ? [] : await listLessons({ from: now, to: new Date(now.getTime() + 21 * 24 * 60 * 60 * 1000), viewerId: user.id });
  // One class per day: days that already have another class of the member's are not offered.
  const busyDays = new Set((locked ? [] : await listMemberBookings(user.id))
    .filter((row) => row.id !== booking.id && ["pending", "approved"].includes(row.status) && row.lessonStatus === "published").map((row) => dayKey(row.startsAt)));
  const options = rows.filter((row) => row.id !== booking.lessonId).map((row) => {
    const full = row.taken >= row.capacity;
    const busy = busyDays.has(dayKey(row.startsAt));
    return {
      id: row.id,
      label: `${formatDayLong(row.startsAt)} · ${formatTime(row.startsAt)} · ${lessonLevelLabels[row.level]}${busy ? " · o gün dersin var" : full ? " · dolu" : ""}`,
      disabled: full || busy || row.myStatus === "pending" || row.myStatus === "approved",
    };
  });
  // Coming from "Dersimi Bu Saate Kaydır" on a class page: that class is already chosen.
  const preselected = options.find((option) => option.id === ders && !option.disabled)?.id;

  return <AppShell nav={false}>
    <TopBar back={`/rezervasyonlar/${id}`} title="Rezervasyonu değiştir"/>
    <section>
      <h1>Yeni dersini seç.</h1>
      <p className="muted-note">Mevcut rezervasyonun yeni talep tek işlemde oluşturulduğunda iptal edilir. Yeni saat de eğitmen onayından geçer.</p>
      {booking.fixedSlotId && <Notice>Bu ders sabit saatinden geliyor. Yalnızca bu hafta değişir; sonraki haftalarda sabit saatinde devam edersin.</Notice>}
      {locked ? <Notice tone="error">Derse {studio.rescheduleHours} saatten az kaldığı için çevrimiçi değişiklik kapandı. Stüdyoyla iletişime geç.</Notice>
        : options.length ? <RescheduleForm bookingId={booking.id} lessons={options} selected={preselected}/> : <Notice>Önümüzdeki üç haftada uygun başka ders bulunamadı.</Notice>}
    </section>
  </AppShell>;
}
