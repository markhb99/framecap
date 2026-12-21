// Search by description: understands searches like "invoice from last week",
// "slack videos yesterday" or "edited screenshots in march". Dates and kinds
// become filters; the remaining words are matched against the text in each
// capture (read on this computer), its app and window title.

export interface SearchPlan {
  /** Words to find; each inner list is one word and its near-synonyms. */
  words: string[][];
  /** Created between these times, in milliseconds. */
  from?: number;
  to?: number;
  video?: boolean;
  edited?: boolean;
  /** What was understood, for showing under the search box. */
  understood: string[];
}

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const SHORT_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const STOP = new Set(
  "a an the of in on at for from to with about that which where when showing show shows find search my me i we took taken captured capture captures had has have there was were is are some any and or it its this that one ones look looking".split(" "),
);

/** Close words people use for the same thing on screen. */
const SYNONYMS: string[][] = [
  ["invoice", "bill", "receipt", "statement"],
  ["error", "failed", "failure", "exception", "crash", "warning"],
  ["email", "mail", "inbox", "gmail", "outlook"],
  ["login", "signin", "sign", "password"],
  ["chart", "graph", "dashboard"],
  ["meeting", "zoom", "teams", "call"],
  ["payment", "paid", "pay", "checkout"],
  ["order", "purchase"],
  ["spreadsheet", "excel", "sheet", "sheets"],
];

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
/** Weeks start on Monday. */
const startOfWeek = (d: Date) => startOfDay(d) - ((d.getDay() + 6) % 7) * DAY;
const startOfMonth = (y: number, m: number) => new Date(y, m, 1).getTime();

export function parseDescription(input: string, now: Date = new Date()): SearchPlan {
  let q = ` ${input.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ")} `;
  const plan: SearchPlan = { words: [], understood: [] };
  const take = (re: RegExp, fn: (m: RegExpMatchArray) => void) => {
    const m = q.match(re);
    if (!m) return false;
    fn(m);
    q = q.replace(re, " ");
    return true;
  };
  const range = (from: number, to: number, label: string) => {
    if (plan.from !== undefined) return;
    plan.from = from;
    plan.to = to;
    plan.understood.push(label);
  };
  const today = startOfDay(now);
  const end = now.getTime() + DAY;

  take(/ (this morning) /, () => range(today, today + 12 * 3_600_000, "this morning"));
  take(/ (this afternoon) /, () => range(today + 12 * 3_600_000, today + 18 * 3_600_000, "this afternoon"));
  take(/ (tonight|this evening) /, () => range(today + 17 * 3_600_000, today + DAY, "this evening"));
  take(/ today /, () => range(today, end, "today"));
  take(/ yesterday /, () => range(today - DAY, today, "yesterday"));
  take(/ (?:in the )?(?:last|past) (\d+) (day|week|month)s? /, (m) => {
    const n = Math.min(Number(m[1]), 1000);
    const unit = m[2] === "day" ? DAY : m[2] === "week" ? 7 * DAY : 30 * DAY;
    range(now.getTime() - n * unit, end, `last ${n} ${m[2]}${n === 1 ? "" : "s"}`);
  });
  take(/ (\d+|a|one|two|three) (day|week|month)s? ago /, (m) => {
    const n = { a: 1, one: 1, two: 2, three: 3 }[m[1]] ?? Number(m[1]);
    if (m[2] === "day") range(today - n * DAY, today - (n - 1) * DAY, `${n} day${n === 1 ? "" : "s"} ago`);
    else if (m[2] === "week") {
      const s = startOfWeek(now) - n * 7 * DAY;
      range(s, s + 7 * DAY, `${n} week${n === 1 ? "" : "s"} ago`);
    } else {
      const s = startOfMonth(now.getFullYear(), now.getMonth() - n);
      range(s, startOfMonth(now.getFullYear(), now.getMonth() - n + 1), `${n} month${n === 1 ? "" : "s"} ago`);
    }
  });
  take(/ this week /, () => range(startOfWeek(now), end, "this week"));
  take(/ (?:last|past|previous) week /, () => range(startOfWeek(now) - 7 * DAY, startOfWeek(now), "last week"));
  take(/ this month /, () => range(startOfMonth(now.getFullYear(), now.getMonth()), end, "this month"));
  take(/ (?:last|past|previous) month /, () =>
    range(startOfMonth(now.getFullYear(), now.getMonth() - 1), startOfMonth(now.getFullYear(), now.getMonth()), "last month"),
  );
  take(/ this year /, () => range(new Date(now.getFullYear(), 0, 1).getTime(), end, "this year"));
  take(/ (?:last|past|previous) year /, () =>
    range(new Date(now.getFullYear() - 1, 0, 1).getTime(), new Date(now.getFullYear(), 0, 1).getTime(), "last year"),
  );
  take(/ (?:recent|recently|latest|lately) /, () => range(now.getTime() - 7 * DAY, end, "the last 7 days"));
  take(new RegExp(` (last )?(${WEEKDAYS.join("|")}) `), (m) => {
    const want = WEEKDAYS.indexOf(m[2]);
    let back = (now.getDay() - want + 7) % 7;
    if (back === 0 && m[1]) back = 7;
    range(today - back * DAY, today - (back - 1) * DAY, m[2][0].toUpperCase() + m[2].slice(1));
  });
  // Month names ("may" only after "in", since it's also an everyday word).
  const months = [...MONTHS.filter((m) => m !== "may"), ...SHORT_MONTHS.filter((m) => m !== "may" && m !== "mar")];
  const monthRe = new RegExp(` (?:in |during )?(${months.join("|")}) | in may `);
  take(monthRe, (m) => {
    const name = (m[1] ?? "may").slice(0, 3);
    const mi = SHORT_MONTHS.indexOf(name);
    const year = mi <= now.getMonth() ? now.getFullYear() : now.getFullYear() - 1;
    range(startOfMonth(year, mi), startOfMonth(year, mi + 1), MONTHS[mi][0].toUpperCase() + MONTHS[mi].slice(1));
  });

  if (take(/ (?:screen )?(?:videos?|recordings?|clips?|movies?) /, () => undefined)) {
    plan.video = true;
    plan.understood.push("videos");
  } else if (take(/ (?:screen ?shots?|images?|pictures?|pics?|snaps?) /, () => undefined)) {
    plan.video = false;
    plan.understood.push("screenshots");
  }
  if (take(/ (?:edited|annotated|marked up|marked-up|with arrows) /, () => undefined)) {
    plan.edited = true;
    plan.understood.push("edited");
  }

  for (const w of q.split(" ")) {
    const word = w.replace(/^'+|'+$/g, "");
    if (!word || STOP.has(word) || (word.length < 2 && !/\d/.test(word))) continue;
    const group = SYNONYMS.find((g) => g.includes(word));
    plan.words.push(group ? [word, ...group.filter((s) => s !== word)] : [word]);
  }
  return plan;
}
