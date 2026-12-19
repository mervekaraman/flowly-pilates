import Link from "next/link";
import { FlowlyIcon } from "@/components/flowly/icons";
import { DateStrip, LessonRow } from "@/components/flowly/lessons";
import { DayMotion } from "@/components/flowly/motion";
import { AppShell } from "@/components/flowly/shell";
import { Brand, EmptyState, Notice, PageHeading, SeeAll } from "@/components/flowly/ui";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/dal";
import { atStudioTime, dayRange, formatDayLong, formatTime, isDayKey, notBeforeNow, openDays, todayKey } from "@/lib/format";
import { lessonCountsByDay, listLessons } from "@/lib/queries";
import { dayWord, sameDayBooking } from "@/lib/same-day";
import { studio } from "@/lib/studio";

export const metadata = { title: "Ders programı" };

export default async function SchedulePage({ searchParams }: PageProps<"/dersler">) {
  const user = await getCurrentUser();
  const days = openDays(12);
  const counts = await lessonCountsByDay(days);
  const requested = (await searchParams).gun;
  const selected = isDayKey(requested) && days.includes(requested) ? requested : days.find((day) => counts[day]?.total) ?? days[0];
  const [start, end] = dayRange(selected);
  const lessons = await listLessons({ from: notBeforeNow(start), to: end, viewerId: user?.role === "member" ? user.id : undefined });
  // One class per day: say so before the member opens another hour of a day they already booked.
  const mine = user?.role === "member" ? await sameDayBooking(await getDb(), user.id, start) : null;
  const nextDay = days.slice(days.indexOf(selected) + 1).find((day) => counts[day]?.open);
  // Trainers can open a class for the day they are looking at, straight from the schedule.
  const addHref = user?.role === "trainer" ? `/egitmen-paneli/yeni-ders?gun=${selected}` : null;

  return <AppShell className="schedule-screen">
    <header className="feed-header"><div><Brand/><p className="location-link"><FlowlyIcon name="studio" size={20}/>{studio.name}</p></div>{user ? <Link href="/bildirimler" aria-label="Bildirimler"><FlowlyIcon name="bell" size={26}/></Link> : <Link href="/giris" className="see-all">Giriş yap</Link>}</header>
    <section className="page-content">
      <PageHeading eyebrow="Reformer pilates" title="Ders programı" sub="Sana uyan saati seç, yerini ayır. Talebin eğitmen onayıyla kesinleşir." action={<SeeAll href="/hakkimizda">Stüdyoyu tanı</SeeAll>}/>
      {user?.awaitingApproval && <Notice>Hoş geldin! Uygulama stüdyo üyelerine özel. Eğitmen üyeliğini onayladığında sana haber vereceğiz; o zamana kadar programa göz atabilirsin.</Notice>}
      <DateStrip days={days} selected={selected} counts={counts} hrefFor={(day) => `/dersler?gun=${day}`}/>
      <div className="schedule-layout">
        <DayMotion day={selected}><div>
          <div className="day-title-row">
            <h2 className="day-title">{formatDayLong(atStudioTime(selected, "12:00"))}</h2>
            {addHref && lessons.length > 0 && <Link href={addHref} className="add-lesson-link"><FlowlyIcon name="plus" size={18}/>Ders ekle</Link>}
          </div>
          {mine && <p className="muted-note same-day-note">{dayWord(mine.startsAt)} saat {formatTime(mine.startsAt)} {mine.fixedSlotId ? "sabit dersin" : "dersin"} var. Günde tek ders alabilirsin; başka bir saate geçmek istersen {mine.fixedSlotId ? "bu haftaki dersini" : "dersini"} kaydırabilirsin.</p>}
          {lessons.length
            ? <div className="lesson-list">{lessons.map((lesson) => <LessonRow key={lesson.id} lesson={lesson} href={`/dersler/${lesson.id}`}/>)}</div>
            : addHref
              ? <EmptyState icon="calendar" title={selected === todayKey() ? "Bugün için açık ders yok." : "Bu tarihte açık ders yok."} text="Bu güne yeni bir ders saati açabilirsin." action={<Link href={addHref} className="flowly-button empty-add"><FlowlyIcon name="plus" size={20}/>Bu Güne Ders Ekle</Link>}/>
              : <EmptyState icon="calendar" title={selected === todayKey() ? "Bugün için açık ders yok." : "Bu tarihte açık ders yok."} text={nextDay ? "Sonraki günlerde boş yerler var." : "Yeni ders saatleri açıldığında burada görünecek."} action={nextDay ? <Link href={`/dersler?gun=${nextDay}`} className="see-all">{formatDayLong(atStudioTime(nextDay, "12:00"))}<FlowlyIcon name="arrow-right" size={15}/></Link> : undefined}/>}
        </div></DayMotion>
        <aside className="side-card how-it-works">
          <h2>Nasıl çalışır?</h2>
          <ol>
            <li><strong>Dersini seç.</strong><span>Gün ve saati seç; kalan yerleri anlık görürsün.</span></li>
            <li><strong>Talebini gönder.</strong><span>Yerin, eğitmen karar verene kadar senin için ayrılır.</span></li>
            <li><strong>Onayı bekle.</strong><span>Eğitmen onayladığında e-postayla haber veririz.</span></li>
          </ol>
          <p className="muted-note">Derse {studio.cancellationHours} saat kalana kadar iptal edebilirsin.</p>
        </aside>
      </div>
    </section>
  </AppShell>;
}
