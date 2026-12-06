// The Hebrew pack of the words a question shows a user while it runs (0.99.18): pass it as
// `AskOptions.texts`. Written from the same data as `englishTexts`; a member it does not know (one
// a later version adds) is told in English. A leaf module.
import type { CallLabel, NoticeText, ProgressText, ReadRange, RetryText, ToolSummary, UiTexts } from "./types.js";
import { englishTexts } from "./ui-texts.js";

const number = (value: number) => value.toLocaleString("en-US");
/** A count with its noun: "שורה אחת" for one (the numeral follows the noun), "12 שורות" for more, and for none. */
const counted = (count: number, one: string, many: string) => (count === 1 ? one : `${number(count)} ${many}`);
const quoted = (text: string) => `״${text}״`;
const fileOf = (call: { file?: string }) => call.file ?? "הקובץ";

const MODES: Record<string, string> = { keywords: "מילות מפתח", exact: "מדויק", regex: "ביטוי רגולרי" };
const GROUPS: Record<string, string> = { capture: "קבוצת הביטוי", minute: "דקה", hour: "שעה", day: "יום", shape: "תבנית השורה" };
const PERIODS: Record<string, string> = { minute: "דקה", day: "יום" };

function hebrewRead(range: ReadRange): string {
  // A line of a text and a row of a sheet are the same word in Hebrew.
  switch (range.kind) {
    case "from":
      return range.to !== undefined ? `שורות ${range.from}-${range.to}` : `משורה ${range.from}`;
    case "upTo":
      return `עד שורה ${range.to}`;
    case "sheet":
      return "גיליון";
    case "last":
      return range.count === 1 ? "השורה האחרונה" : `${range.count} השורות האחרונות`;
    case "fromEnd":
      if (range.start === undefined) return `עד שורה ${range.end}, בספירה מהסוף`;
      return `משורה ${range.start}${range.end !== undefined ? ` עד שורה ${range.end}` : ""}, בספירה מהסוף`;
  }
}

function hebrewLabel(call: CallLabel): string {
  switch (call.tool) {
    case "view_pages":
      return `צפייה ב-${fileOf(call)}, ${call.to > call.from ? `עמודים ${call.from}-${call.to}` : `עמוד ${call.from}`}`;
    case "search_document": {
      const where = call.lines ? ` בשורות ${call.lines.from}-${call.lines.to ?? "הסוף"}` : "";
      const how = call.groupBy !== undefined ? `, בספירה לפי ${GROUPS[call.groupBy] ?? call.groupBy}` : call.last ? ", האחרונות" : "";
      return `חיפוש ב-${fileOf(call)} (${MODES[call.mode] ?? call.mode}): ${quoted(call.query)}${where}${how}`;
    }
    case "read_document":
      return `קריאת ${fileOf(call)}, ${hebrewRead(call.range)}`;
    case "get_document_overview":
      return `סקירה של ${fileOf(call)}`;
    case "aggregate_table": {
      const by = call.groupBy.length ? ` לפי ${call.groupBy.join(", ")}` : "";
      const where = call.filters.length ? ` כאשר ${call.filters.map((filter) => `${filter.column} ${filter.op}${filter.value !== undefined && filter.value !== "" ? ` ${filter.value}` : ""}`).join(" וגם ")}` : "";
      const table = call.table !== undefined && call.table !== "" ? ` (${typeof call.table === "number" ? `טבלה ${call.table}` : call.table})` : "";
      return `חישוב על ${fileOf(call)}${table}: ${call.metrics.join(", ")}${by}${where}`;
    }
    case "analyze_whole_document":
      return `קריאת כל ${fileOf(call)}: ${quoted(call.task)}${call.items ? ", כרשימת פריטים" : ""}`;
    case "unknown":
      return `קריאה לכלי ${quoted(call.name)}`;
    default:
      return englishTexts.label(call);
  }
}

function hebrewSummary(summary: ToolSummary): string {
  // The error's own words are English (they are what the model was sent): `tool.end.error` has them.
  if (summary.failed) return " — נכשל";
  const partial = summary.coverage === "partial" ? ", חלקי" : "";
  if (summary.matchingLines !== undefined) {
    const groups = summary.groups !== undefined ? ` ${summary.groups === 1 ? "בקבוצה אחת" : `ב-${number(summary.groups)} קבוצות`}` : "";
    return ` — ${counted(summary.matchingLines, "שורה תואמת אחת", "שורות תואמות")}${groups}${partial}`;
  }
  if (summary.passages !== undefined) return ` — ${counted(summary.passages, "קטע אחד", "קטעים")}${partial}`;
  if (summary.rows !== undefined) return ` — ${counted(summary.rows, "שורה אחת", "שורות")}${summary.groups !== undefined ? `, ${counted(summary.groups, "קבוצה אחת", "קבוצות")}` : ""}${partial}`;
  const ending = summary.coverage === "notes_only" ? ", הערות בלבד" : summary.coverage === "incomplete" ? ", לא שלם" : partial;
  const parts = (count: number) => (count === 1 ? "בחלק אחד" : `ב-${number(count)} חלקים`);
  if (summary.items !== undefined && summary.parts !== undefined) {
    const notCounted = summary.itemsNotCounted !== undefined ? `, ${number(summary.itemsNotCounted)} לא נספרו` : "";
    return ` — ${counted(summary.items, "פריט אחד", "פריטים")} ${parts(summary.parts)}${notCounted}${ending}`;
  }
  if (summary.parts !== undefined) {
    const relevant = summary.relevantParts ?? 0;
    return ` — ${counted(summary.parts, "חלק אחד", "חלקים")}, ${relevant === 1 ? "אחד רלוונטי" : `${number(relevant)} רלוונטיים`}${ending}`;
  }
  if (summary.coverage === "cut") return " — נקטע";
  if (summary.lines && summary.rangeDiffers) return ` — התקבלו שורות ${summary.lines[0]}-${summary.lines[1]}`;
  if (summary.pages && summary.rangeDiffers) {
    const [from, to] = summary.pages;
    return to > from ? ` — התקבלו עמודים ${from}-${to}` : ` — התקבל עמוד ${from}`;
  }
  return "";
}

function hebrewNotice(notice: NoticeText): string {
  switch (notice.code) {
    case "searching_instead":
      return `גדול מדי לקריאה בבת אחת: ${notice.files.join(", ")}. מחפש במקום זאת…`;
    case "writing_answer":
      return "כותב את התשובה…";
    case "replanned": {
      const period = notice.period ? PERIODS[notice.period] ?? notice.period : undefined;
      const limit = notice.limitTokens !== undefined ? Math.max(0, Math.round(notice.limitTokens)).toLocaleString("en-US") : undefined;
      if (limit !== undefined) {
        return period
          ? `הבקשה הראשונה הייתה גדולה מ-${limit} הטוקנים ל${period} שהספק מתיר: הקבצים תוכננו מחדש כדי להתאים`
          : `הבקשה הראשונה הייתה גדולה מחלון המודל, ${limit} טוקנים: הקבצים תוכננו מחדש כדי להתאים`;
      }
      return period
        ? `הבקשה הראשונה הייתה גדולה ממה שהספק מתיר ב${period}: הקבצים תוכננו מחדש לבקשה קטנה יותר`
        : "הבקשה הראשונה הייתה גדולה ממה שהמודל מקבל: הקבצים תוכננו מחדש לחלון קטן יותר";
    }
    case "room_made":
      return notice.period
        ? `הבקשה הייתה גדולה ממה שהספק מתיר ב${PERIODS[notice.period] ?? notice.period}: תוצאות ישנות של כלים קוצרו, והיא נשלחה שוב`
        : "הבקשה הייתה גדולה ממה שהמודל מקבל: תוצאות ישנות של כלים קוצרו, והיא נשלחה שוב";
    case "nudged":
      return notice.why === "malformed_call" ? "לא ניתן היה לקרוא את הקריאה של המודל לכלי: הוא התבקש לשלוח אותה שוב" : "התשובה הראשונה של המודל הייתה ריקה: הוא נשאל שוב";
    case "results_shortened":
      return "תוצאות ישנות של כלים קוצרו כדי לפנות מקום בבקשה";
    case "answer_again":
      return notice.why === "called_tool" ? "המודל קרא לכלי במקום לענות: הוא התבקש שוב לתת את התשובה" : "תשובת המודל הייתה ריקה: הוא נשאל שוב";
    case "calls_not_run":
      return `${notice.notRun === 1 ? "קריאה נוספת אחת לכלי בתור הזה לא בוצעה" : `${notice.notRun} קריאות נוספות לכלים בתור הזה לא בוצעו`} (לכל היותר ${notice.most} בתור)`;
    case "budget_reached":
      return notice.why === "time"
        ? "אין עוד כלים: השאלה קרובה למגבלת הזמן שלה, ולכן התשובה נכתבת ממה שנמצא."
        : "אין עוד כלים: השאלה הגיעה למגבלת טוקני הקלט או הבקשות שלה.";
    case "no_room":
      return "לא נשאר מקום בשיחה הזו לתוצאה נוספת של כלי.";
    case "blocked":
      return `הספק סירב לבקשה: ${notice.reason}.`;
    case "documents_missing":
      return notice.count === 1
        ? "אחד מהקבצים המצורפים אינו זמין עוד: השאלה נענית בלעדיו."
        : `${notice.count} מהקבצים המצורפים אינם זמינים עוד: השאלה נענית בלעדיהם.`;
    case "document_gone":
      return `${notice.file ?? "קובץ"} אינו זמין עוד בשרת.`;
    case "page_looks_busy":
      return `העמודים של ${notice.file ?? "קובץ"} לא נצפו: השרת היה עסוק בצפיות אחרות בעמודים.`;
    case "answer_filtered":
      return notice.text === "none"
        ? "מסנן של הספק עצר את התשובה לפני שהגיע טקסט כלשהו."
        : notice.text === "dropped"
          ? "מסנן של הספק עצר את התשובה לפני שהסתיימה: הטקסט שלה הוסר."
          : "מסנן של הספק עצר את התשובה לפני שהסתיימה.";
    case "answer_cut":
      return notice.text ? "התשובה נעצרה במגבלת הפלט של המודל, ולכן אינה שלמה." : "התשובה נעצרה במגבלת הפלט של המודל לפני שהגיע טקסט כלשהו.";
    case "read_incomplete":
      return `${notice.failed} מתוך ${notice.parts} החלקים של ${notice.file ?? "קובץ"} לא נקראו, ולכן ייתכן שהתשובה מחמיצה את מה שיש בהם.`;
    case "citations_only":
      return "התשובה הייתה רק הפניות לשורות, שאינן מוצגות: השורות שצוטטו מוצגות במילים.";
    case "remark":
      return notice.hidden
        ? "המודל כתב זאת לפני שקרא לכלי: זו הערה, לא התשובה, והיא הוסרה ממנה."
        : "המודל כתב זאת לפני שקרא לכלי: זו הערה, לא התשובה.";
    default:
      return englishTexts.notice(notice);
  }
}

function hebrewRetry(retry: RetryText): string {
  if (retry.why === "auth_refresh") return "המודל דחה את האסימון (HTTP 401). מנסה שוב עם אסימון חדש…";
  const seconds = Math.round(retry.delayMs / 1_000);
  const wait = retry.delayMs >= 1_000 ? (seconds === 1 ? " בעוד שנייה" : ` בעוד ${seconds} שניות`) : "";
  const what = retry.why === "timeout" ? "המודל לא שלח דבר במשך זמן רב מדי"
    : retry.why === "cut" ? "תשובת המודל נקטעה בדרך"
    : retry.why === "status" ? `המודל לא ענה (HTTP ${retry.status})` : "לא ניתן היה להגיע למודל";
  return `${what}. מנסה שוב${wait}…`;
}

function hebrewProgress(progress: ProgressText): string {
  switch (progress.stage) {
    case "reading":
      return `קורא את ${progress.file}: חלק ${progress.done} מתוך ${progress.total}`;
    case "combining":
      return `משלב הערות על ${progress.file} (סבב ${progress.round}): ${progress.done} מתוך ${progress.total}`;
    case "writing":
      return `כותב את התשובה ${progress.relevantParts === 1 ? "מחלק רלוונטי אחד" : `מ-${progress.relevantParts} חלקים רלוונטיים`} של ${progress.file}`;
    default:
      return englishTexts.progress(progress);
  }
}

/**
 * The words a question shows a user while it runs, in Hebrew: `askWithFiles({ texts: hebrewTexts })`.
 * File names, the model's search words and the provider's own words stay as they are. A step of a
 * call that failed says "נכשל" and not the error, whose words are English: they are what the model
 * was sent, and `tool.end.error` has them. New in 0.99.18.
 */
export const hebrewTexts: UiTexts = Object.freeze({
  label: hebrewLabel,
  summary: hebrewSummary,
  alreadyShown: () => " — כבר הוצג למעלה",
  notice: hebrewNotice,
  retry: hebrewRetry,
  progress: hebrewProgress,
  activity: (text: string) => `${text}…`,
});
