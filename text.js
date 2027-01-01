// 文字處理：繁簡轉換、數字唸法、斷詞，以及邊講邊唸時決定哪些字可以唸。
const DIGITS = "零一二三四五六七八九";
const HALF = ",.!?;:()", FULL = "，。！？；：（）";

export const speaks = (text) => /[\p{L}\p{N}]/u.test(text);
export const trimMarks = (text) => text.replace(/[^\p{L}\p{N}]+$/u, "");
export const clean = (text) => text.replace(/^[，。！？、；：,.!?;:\s]+/, "");
const words = (text) => text.match(/[\u3400-\u9fff\u3041-\u3096\u30a1-\u30fa]|[A-Za-z0-9]+(?:'[A-Za-z]+)*/g) ?? [];
/** 中文和日文以字、英文以詞計算。 */
export const count = (text) => words(text).length;
/** 唸多久的估計，以中文字為單位；英文一個詞算 1.5 個字，日文假名算半個字。 */
export const weight = (text) =>
  (text.match(/[\u3400-\u9fff]/g)?.length ?? 0) + 0.5 * (text.match(/[\u3041-\u3096\u30a1-\u30fa]/g)?.length ?? 0) + 1.5 * (text.match(/[A-Za-z0-9']+/g)?.length ?? 0);

/** 以 OpenCC 字典轉換繁簡；詞優先，其次單字。 */
export class Converter {
  constructor({ chars, phrases = "" }) {
    this.map = new Map();
    const [from, to] = chars.map((list) => [...list]);
    from.forEach((char, i) => this.map.set(char, to[i]));
    this.longest = 1;
    for (const line of phrases.split("\n")) {
      const [key, value] = line.split("\t");
      if (!value) continue;
      this.map.set(key, value);
      this.longest = Math.max(this.longest, key.length);
    }
  }

  convert(text) {
    let out = "";
    for (let i = 0; i < text.length;) {
      let size = Math.min(this.longest, text.length - i);
      while (size > 1 && !this.map.has(text.slice(i, i + size))) size--;
      const part = text.slice(i, i + size);
      out += this.map.get(part) ?? part;
      i += size;
    }
    return out;
  }
}

const digits = (value) => [...value].map((d) => DIGITS[d]).join("");

function section(value) {
  let text = "", zero = false;
  for (const [unit, name] of [[1000, "千"], [100, "百"], [10, "十"], [1, ""]]) {
    const digit = Math.floor(value / unit) % 10;
    if (digit) text += (zero ? "零" : "") + DIGITS[digit] + name;
    zero = !digit && text !== "";
  }
  return text;
}

/** 編號、電話（0 開頭或超過 8 位）逐字唸，其他唸成數量。 */
function integer(value) {
  if (value.length > 8 || (value.length > 1 && value[0] === "0")) return digits(value);
  const high = Math.floor(value / 10000), low = value % 10000;
  const text = (high ? section(high) + "万" + (low > 0 && low < 1000 ? "零" : "") : "") + section(low);
  return (text.startsWith("一十") ? text.slice(1) : text) || "零";
}

function number(value) {
  const [whole, decimal] = value.split(".");
  return integer(whole) + (decimal ? "点" + digits(decimal) : "");
}

/** 整理成模型看得懂的樣子：數字寫成國字、全形標點。輸入應該已經是簡體字；保留開頭的標點。 */
export function readable(text) {
  return text.replace(/\s*[\r\n]+\s*/g, "。")
    .replace(/\d{2,4}(?=年)/g, digits)
    .replace(/(\d{1,2}):(\d{2})(?!\d)/g, (_, hour, minute) =>
      integer(hour) + "点" + (minute === "00" ? "" : (minute[0] === "0" ? digits(minute) : integer(minute)) + "分"))
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .replace(/(\d+(?:\.\d+)?)\s*[%％]/g, (_, value) => "百分之" + number(value))
    .replace(/\d+(?:\.\d+)?/g, number)
    .replace(/[,.!?;:()]/g, (mark) => FULL[HALF.indexOf(mark)])   // 半形標點會讓中文模型唸錯或停不下來
    .replace(/(?<=[\u4e00-\u9fff，。！？；：、])\s+|\s+(?=[\u4e00-\u9fff，。！？；：、])/g, "")
    .replace(/。{2,}/g, "。");
}

export const normalize = (text) => clean(readable(text.trim()));

/** 在標點處切成不超過 limit 個字的段落。 */
export function split(text, limit = 40) {
  const pieces = [];
  for (const clause of text.match(/[^，。！？；：、]+[，。！？；：、]*/g) ?? []) {
    for (let i = 0; i < clause.length; i += limit) {
      const part = clause.slice(i, i + limit), last = pieces.at(-1);
      if (last && last.length + part.length <= limit && (!/[。！？]$/.test(last) || last.length < 12)) {
        pieces[pieces.length - 1] = last + part;
      } else {
        pieces.push(part);
      }
    }
  }
  return pieces.filter(speaks);
}

/** 連續兩次辨識都相同的開頭才算穩定；結尾未完的英文單字不算。 */
export function commonPrefix(a, b) {
  let n = 0;
  while (n < Math.min(a.length, b.length) && a[n].toLowerCase() === b[n].toLowerCase()) n++;
  return b.slice(0, n).replace(/[A-Za-z0-9'’]+$/, "");
}

/**
 * 從還沒唸完的文字取出一段。句末標點一定換段；逗號要累積到 14 個字才換，前面的字才能連續唸；
 * 太長時（模型上限約 48 個 token）強制換段。
 */
export function nextPassage(text, final) {
  for (const match of text.matchAll(/[。！？；]+|[，、：]/g)) {
    const end = match.index + match[0].length, part = text.slice(0, end);
    if (/[，、：]/.test(match[0]) && count(part) < 14) continue;
    return { text: part, complete: true, rest: text.slice(end) };
  }
  return { text, complete: final || count(text) >= 32, rest: "" };
}

/** a 與 b 各種長度開頭的編輯距離。 */
function distances(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  a.forEach((x, i) => {
    let previous = row[0];
    row[0] = i + 1;
    b.forEach((y, j) => {
      const cost = previous + (x === y ? 0 : 1);
      previous = row[j + 1];
      row[j + 1] = Math.min(row[j + 1] + 1, row[j] + 1, cost);
    });
  });
  return row;
}

/** text 中還沒唸過的部分，連同前面的標點。spoken 可能和 text 開頭略有出入（辨識結果後來修正）。whole 為真時不從單字中間切開。 */
export function unspoken(spoken, text, whole = false) {
  const plain = (value) => [...value.matchAll(whole ? /[\p{L}\p{N}]+(?:['’]\p{L}+)*/gu : /[\p{L}\p{N}]/gu)];
  const done = plain(spoken).map((m) => m[0].toLowerCase()), chars = plain(text);
  if (!done.length) return text;
  const row = distances(done, chars.map((m) => m[0].toLowerCase()));
  let used = 0;
  row.forEach((cost, i) => {
    const gap = Math.abs(i - done.length) - Math.abs(used - done.length);
    if (cost < row[used] || (cost === row[used] && gap < 0)) used = i;
  });
  if (used) return text.slice(chars[used - 1].index + chars[used - 1][0].length);
  return chars.length ? text.slice(chars[0].index) : "";
}

// ---- 英文 ----

const SMALL = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen " +
  "eighteen nineteen").split(" ");
const TENS = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const ORDINAL = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };

function cardinal(value) {
  if (value < 20) return SMALL[value];
  if (value < 100) return TENS[Math.floor(value / 10)] + (value % 10 ? "-" + SMALL[value % 10] : "");
  for (const [size, name] of [[1e9, "billion"], [1e6, "million"], [1000, "thousand"], [100, "hundred"]]) {
    if (value >= size) return `${cardinal(Math.floor(value / size))} ${name}${value % size ? " " + cardinal(value % size) : ""}`;
  }
}

const ordinal = (value) => cardinal(value).replace(/[a-z]+$/, (word) => ORDINAL[word] ?? (word.endsWith("y") ? word.slice(0, -1) + "ieth" : word + "th"));
const spell = (value) => [...value].map((digit) => SMALL[digit]).join(" ");
const minutes = (value) => (value[0] === "0" ? "o " + SMALL[value[1]] : cardinal(Number(value)));

function amount(value) {
  const [whole, decimal] = value.split(".");
  const text = whole.length > 9 || (whole.length > 1 && whole[0] === "0") ? spell(whole) : cardinal(Number(whole));
  return text + (decimal ? " point " + spell(decimal) : "");
}

function dollars(value) {
  const [whole, cents = "0"] = value.split("."), few = Number(cents.padEnd(2, "0").slice(0, 2));
  return `${amount(whole)} dollar${whole === "1" ? "" : "s"}${few ? ` and ${cardinal(few)} cent${few === 1 ? "" : "s"}` : ""}`;
}

/** 整理成英文模型看得懂的樣子：數字寫成單字，否則常會唸錯。 */
export function readableEnglish(text) {
  return text.replace(/[‘’]/g, "'").replace(/[“”"*_#]/g, "").replace(/\s*[—–]\s*/g, ", ").replace(/…|\.{3,}/g, ".")
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .replace(/(?:US)?\$\s?(\d+(?:\.\d+)?)(\s(?:hundred|thousand|million|billion))?/g, (_, value, size) =>
      (size ? amount(value) + size + " dollars" : dollars(value)))
    .replace(/\b(\d{1,2}):([0-5]\d)\b/g, (_, hour, minute) => cardinal(Number(hour)) + (minute === "00" ? "" : " " + minutes(minute)))
    .replace(/(\d+(?:\.\d+)?)\s?%/g, (_, value) => amount(value) + " percent")
    .replace(/\b(\d{1,9})(?:st|nd|rd|th)\b/g, (_, value) => ordinal(Number(value)))
    .replace(/(?<![\d.])(19|20(?=[1-9]))(\d{2})(?![\d.]*\d)/g, (_, century, year) => cardinal(Number(century)) + " " + (year === "00" ? "hundred" : minutes(year)))
    .replace(/\d+(?:\.\d+)?/g, amount)
    .replace(/\s+/g, " ");
}

/** 一句一段；太長時（約 30 個詞）在逗號或空白處切開。 */
function nextSentence(text) {
  const sentence = text.match(/^.*?[.?!]+(?=\s|$)(?<!\b(?:Mr|Mrs|Ms|Dr|St|vs|[a-z]\.[a-z])\.)/)?.[0] ?? text;
  let end = sentence.length;
  if (count(sentence) > 30) {
    const spaces = [...sentence.matchAll(/\s/g)].map((match) => match.index).filter((at) => count(sentence.slice(0, at)) <= 30);
    end = spaces.findLast((at) => sentence[at - 1] === "," && count(sentence.slice(0, at)) >= 10) ?? spaces.at(-1) ?? end;
  }
  return { text: text.slice(0, end).trim(), complete: true, rest: text.slice(end).trimStart() };
}

function splitEnglish(text) {
  const pieces = [];
  for (let rest = text; speaks(rest);) {
    const next = nextSentence(rest);
    pieces.push(next.text);
    rest = next.rest;
  }
  return pieces;
}

// ---- 日文 ----

/** 日文合成前的整理：漢字和整數模型會自己唸，只處理符號。 */
export function readableJapanese(text) {
  return text.trim().replace(/\s*[\r\n]+\s*/g, "。")
    .replace(/[！-～]/g, (mark) => String.fromCharCode(mark.charCodeAt(0) - 0xfee0))      // 全形英數與符號
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .replace(/(\d{1,2}):(\d{2})(?!\d)/g, (_, hour, minute) => hour + "時" + (minute === "00" ? "" : Number(minute) + "分"))
    .replace(/[¥￥]\s?(\d+)/g, "$1円").replace(/\$\s?(\d+(?:\.\d+)?)/g, "$1ドル")
    .replace(/(?<=\d)\.(?=\d)/g, "点")          // 直接寫 3.5 會漏唸小數點
    .replace(/(?<=\d)\s?%/g, "パーセント").replace(/(?<=\d)\s?[~〜](?=\d)/g, "から")
    .replace(/…+|\.{2,}/g, "。").replace(/[~〜―‐]/g, "ー")
    .replace(/[「」『』（）()【】[\]［］〈〉《》“”"‘’'♪*#_]/g, "")
    .replace(/[,;!?]/g, (mark) => ({ ",": "、", ";": "、", "!": "！", "?": "？" })[mark]).replace(/\.(?=\s|$)/g, "。")
    .replace(/(?<=[^\x00-\x7f])\s+|\s+(?=[^\x00-\x7f])/g, "")
    .replace(/([。、])[。、]+/g, "$1").replace(/^[^\p{L}\p{N}]+/u, "");
}

/** 日文模型用的是半形標點。 */
export const marksJapanese = (text) => text.replace(/[。、！？]/g, (mark) => ({ "。": ".", "、": ",", "！": "!", "？": "?" })[mark]);

/** 各語言合成前的文字規則。 */
export const RULES = {
  zh: {
    readable, split, nextPassage, join: (before, text) => before + readable(text),
    close(text) {
      const bare = text.replace(/[^\p{L}\p{N}。！？]+$/u, "");
      return bare && !/[。！？]$/.test(bare) ? bare + "。" : bare;
    },
  },
  en: {
    readable: readableEnglish, split: splitEnglish, nextPassage: nextSentence,
    join: (before, text) => (before ? before + " " : "") + readableEnglish(text).trim(),
    close(text) {
      const bare = text.replace(/[^\p{L}\p{N}.?!]+$/u, "");
      return bare && !/[.?!]$/.test(bare) ? bare + "." : bare;
    },
  },
  ja: {
    readable: readableJapanese, split: (text) => split(text, 45), join: (before, text) => before + readableJapanese(text),
    nextPassage(text) {
      const [first = text] = split(text, 45);
      return { text: first, complete: true, rest: text.slice(text.indexOf(first) + first.length) };
    },
    close(text) { return RULES.zh.close(text); },
  },
};

const KANA = /[\u3041-\u3096\u30a1-\u30fa]/g;

/** 文字是 pair 這兩種語言的哪一種；看不出來時傳回 unknown。中文和日文都有漢字，沒有假名時分不出來（例如「入口」）。 */
export function languageOf(text, unknown, pair = ["zh", "en"]) {
  const asian = pair.find((language) => language !== "en"), kana = text.match(KANA)?.length ?? 0;
  if (!pair.includes("en")) return kana ? "ja" : unknown ?? "zh";
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0, latin = text.match(/\p{Script=Latin}+/gu)?.length ?? 0;
  return han + kana + latin ? (han + kana >= latin ? asian : "en") : unknown ?? asian;
}

/** 把陸續到來的文字切成可以單獨翻譯的子句。譯文唸出去就收不回來，所以整個子句說完才送出。 */
export class ClauseCutter {
  rest = "";

  /** language 是 zh、en、ja，或 auto（依內容判斷是 pair 中的哪一種）。 */
  constructor(language = "en", pair = undefined) { Object.assign(this, { language, pair }); }

  /** 加入新的文字；done 表示這句說完了，剩下的也要送出。 */
  add(text, done = false) {
    this.rest += text;
    const clauses = [];
    for (let end; (end = this.end()); ) {
      clauses.push(this.rest.slice(0, end));
      this.rest = this.rest.slice(end);
    }
    if (done) {
      clauses.push(this.rest);
      this.rest = "";
    }
    return clauses.map((clause) => clause.replace(/^[^\p{L}\p{N}"'(]+/u, "").trim()).filter(speaks);
  }

  end() {
    const { rest } = this;
    const language = this.language === "auto" ? languageOf(rest, undefined, this.pair) : this.language;
    if (language !== "en") {
      const japanese = language === "ja" || rest.search(KANA) >= 0;       // 日文同樣的意思字數較多，逗號是「、」
      // 日文連著說時，辨識結果常沒有句號，所以「です、ます」等句尾後面接漢字或片假名時也切開
      const polite = japanese ? [...rest.matchAll(/(?:です|でした|ます|ました|ません|ましょう|ください)(?=[\u30a1-\u30fa\u4e00-\u9fff])/g)]
        .map((match) => match.index + match[0].length).find((end) => count(rest.slice(0, end)) >= 8) ?? Infinity : Infinity;
      for (const match of rest.matchAll(japanese ? /(?:[。！？；!?;])+|[，：、]|[,:](?!\d)/g : /(?:[。！？；!?;])+|[，：]|[,:](?!\d)/g)) {
        const end = match.index + match[0].length;
        if (/[，：、,:]/.test(match[0]) && count(rest.slice(0, match.index)) < (japanese ? 35 : 25)) continue;     // 整句一起翻才通順，很長時才在逗號切開
        return Math.min(end, polite);
      }
      return polite < Infinity ? polite : count(rest) >= (japanese ? 70 : 40) ? rest.length : 0;
    }
    for (const match of rest.matchAll(/[.?!]+["')]*(?=\s|$)|[,;:]+(?=\s)/g)) {
      const end = match.index + match[0].length, before = rest.slice(0, match.index);
      if (/^\./.test(match[0]) && /(?:^|\s)(?:Mr|Mrs|Ms|Dr|St|vs|[A-Z])$/.test(before)) continue;
      if (/^[,;:]/.test(match[0]) && count(before) < 18) continue;      // 整句一起翻才通順，很長時才在逗號切開
      return end;
    }
    if (count(rest) < 28) return 0;      // 一直沒有標點時，在連接詞前切開
    let cut = 0;
    for (const match of rest.matchAll(/\s(?=(?:and|but|so|because|which|when|if|or|then|while)\s)/gi)) {
      if (count(rest.slice(0, match.index)) >= 12) cut = match.index;
    }
    return cut || (count(rest) >= 40 ? rest.length : 0);
  }
}

/** 編輯距離 ÷ 標準答案長度。兩邊都要先轉成簡體。 */
export function errorRate(expected, actual) {
  const [a, b] = [expected, actual].map((text) => words(text.toLowerCase().replace(/’/g, "'")));
  return a.length ? distances(a, b).at(-1) / a.length : null;
}

/** SentencePiece unigram 斷詞。vocab.tsv 的行號就是編號；從 bytes 開始的 256 個是單一位元組。homophones 是「詞表裡沒有的字\t同音字」。 */
export class Tokenizer {
  constructor(table, homophones = "", bytes = 4) {
    this.bytes = bytes;
    this.pieces = new Map();
    this.longest = 1;
    table.split("\n").forEach((line, id) => {
      const tab = line.lastIndexOf("\t");
      if (id < bytes + 256 || tab < 0) return;
      this.pieces.set(line.slice(0, tab), [id, Number(line.slice(tab + 1))]);
      this.longest = Math.max(this.longest, tab);
    });
    for (const line of homophones.split("\n")) {     // 借用同音字，否則會唸成亂音
      const [char, same] = line.trim().split("\t");
      if (same && !this.pieces.has(char)) this.pieces.set(char, this.pieces.get(same));
    }
  }

  encode(text) {
    const chars = [..."\u2581" + text.replaceAll(" ", "\u2581")];
    const best = [{ score: 0 }];
    for (let end = 1; end <= chars.length; end++) {
      best[end] = { score: -Infinity };
      for (let start = Math.max(0, end - this.longest); start < end; start++) {
        const known = this.pieces.get(chars.slice(start, end).join(""));
        if (!known && end !== start + 1) continue;   // 不在詞表裡的字拆成位元組
        const score = best[start].score + (known ? known[1] : -30);
        if (score > best[end].score) best[end] = { score, start, id: known?.[0] };
      }
    }
    const ids = [];
    for (let end = chars.length; end; end = best[end].start) {
      const { start, id } = best[end];
      if (id !== undefined) ids.push(id);
      else ids.push(...[...new TextEncoder().encode(chars.slice(start, end).join(""))].reverse().map((byte) => this.bytes + byte));
    }
    return ids.reverse();
  }
}
