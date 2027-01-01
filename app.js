// 介面與流程。模型都在 Worker 裡執行。
import { GROUPS, IPHONE, Remote, cached, clock, readText, tidy, withoutEnglishCloning } from "./onnx.js";
import { EAR_RATE, Pace, RATE, join, rms, trimReference, voicedSeconds } from "./sound.js";
import { Player, decodeFile, openMicrophone, resample } from "./audio.js";
import { ClauseCutter, Converter, RULES, errorRate, languageOf, speaks } from "./text.js";
import { flow, speak } from "./live.js";
import { wav, zip } from "./zip.js";
import { Chat, NAMES } from "./chat.js";
import { PhoneVoice } from "./phone-voice.js";
import { BYTES, MOBILE, SMALL, SUPPORTED, TOO_OLD, Translator, stored } from "./translator.js";

const $ = (id) => document.getElementById(id);
const buttons = { record: "重新錄音", dictate: "用說的", typing: "邊打字邊合成", talking: "邊講邊合成" };
const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`;
const amount = (bytes) => (bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : megabytes(bytes));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cores = navigator.hardwareConcurrency || 4;

let simplify, restore;
let tts = {};                   // 合成模型依語言存放
let ears = null, hasSpeaker = false;
let reference = null;           // {pcm, id}；pcm 是 24 kHz
let encoded = {};               // 各語言的合成模型已收到的參考聲音，或英文內建聲音的名稱
let cloning = true;             // 能不能用自己的聲音唸英文
let served = false;             // 翻譯由 start-translator.bat 負責；否則在瀏覽器裡執行
let stage = "";                 // 正在做什麼，出錯時告訴使用者
let translator = null;          // 瀏覽器裡的翻譯模型
let job = null;                 // 進行中的工作 {name, direction, stopped, finish}；direction 是對話的翻譯方向，評估工具沒有
let paces = {};
const takes = [];
let view = "talk", typing = false;
let pair = ["zh", "en"];        // 對話的兩種語言：我說的（左邊）、對方說的（右邊）
let direction = "auto";         // 對話只聽其中一種語言時，是那種語言
let written = "auto";           // 打的字是哪種語言
let level = 0, muted = false;   // 麥克風音量；正在唸譯文，暫停收音
const chat = new Chat($("chat"), (message) => run("replay", (mine) => replay(mine, message)));

/** 記下正在做什麼。網頁被手機強制關掉時來不及顯示錯誤，下次開啟才能告訴使用者停在哪裡；空白表示做完了。 */
function enter(step) {
  stage = step;
  if (step) localStorage.setItem("working", step);
  else localStorage.removeItem("working");
}

function say(text, bad = false) {
  $("status").textContent = text;
  $("status").classList.toggle("bad", bad);
}

function refresh() {
  const ready = Boolean(simplify);
  for (const [name, label] of Object.entries(buttons)) {
    const mine = job?.name === name && job.finish;
    if (name === "record" && !reference) $(name).textContent = mine ? "停止錄音" : "錄音";
    else $(name).textContent = mine ? { record: "停止錄音", dictate: "說完了" }[name] ?? "結束輸入" : label;
    $(name).classList.toggle("active", Boolean(mine));
    $(name).disabled = !ready || (job && !mine);
  }
  for (const id of ["speak", "open", "mode", "voice", "input", "output", "opening", "pause", "threads", "denoise", "headphones", "clear"]) $(id).disabled = !ready || Boolean(job);
  $("hear").textContent = job?.name === "hear" ? "停止" : "試聽";
  $("hear").disabled = job ? job.name !== "hear" : !reference;
  $("forget").disabled = Boolean(job) || !reference;
  $("stop").disabled = !job;
  $("score").disabled = Boolean(job) || !takes.some((take) => take.error === undefined);
  $("save").disabled = Boolean(job) || !takes.length;
  for (const button of document.querySelectorAll("#results button")) button.disabled = Boolean(job);
  paint();
}

/** 對話、下方的按鈕，以及設定裡選了哪一項。 */
function paint() {
  const ready = Boolean(simplify), able = canSpeak(direction, pair), listening = job?.name === "converse" && job.finish;
  for (const id of ["talk", "settings", "lab"]) $(id).hidden = id !== view;
  $("title").textContent = { talk: "即時翻譯", settings: "設定", lab: "語音合成評估" }[view];
  document.title = $("title").textContent;
  const [left, right] = pair.map((language) => NAMES[language].name), from = NAMES[direction]?.name, to = from && NAMES[other(direction, pair)].name;
  $("summary").textContent = (from ? `只聽${from}，` : "") + ($("headphones").checked ? "用耳機" : "用喇叭");
  $("summary").hidden = $("gear").hidden = $("bar").hidden = $("languages").hidden = view !== "talk";
  for (const [i, id] of ["left", "right"].entries()) {
    $(id).querySelector("b").textContent = NAMES[pair[i]].own;
    $(id).querySelector("b").lang = NAMES[pair[i]].tag;
  }
  for (const id of ["left", "right", "exchange"]) $(id).disabled = !ready || Boolean(job);
  $("back").hidden = view === "talk";

  $("chat").hidden = chat.empty;
  $("welcome").hidden = !chat.empty;
  const [title, text] = !ready ? ["正在準備", ""] : !able ? ["先錄一段你的聲音", `說 5～10 秒就好，${cloning || !pair.includes("en") ? "" : NAMES[other("en", pair)].name}譯文會用你的聲音唸出來。`]
    : [from ? `說${from}，翻成${to}` : `說${left}或${right}都可以`, "按下面的按鈕開始說話。" + (from ? "" : `\n${left}在左邊，${right}在右邊。`)];
  const invited = ready && able && direction !== pair[0] && pair[1] !== "zh";
  $("welcome-title").textContent = title;
  $("welcome-text").textContent = text;
  $("invite").hidden = !invited;
  $("invite").textContent = NAMES[pair[1]].invite;
  $("invite").lang = NAMES[pair[1]].tag;
  $("go-record").hidden = !ready || able;

  $("swap").hidden = Boolean(listening);
  $("swap").setAttribute("aria-label", typing ? "改用說話" : "改用打字");
  $("swap").title = $("swap").getAttribute("aria-label");
  $("keyboard-icon").toggleAttribute("hidden", typing);
  $("microphone-icon").toggleAttribute("hidden", !typing);
  $("converse").hidden = typing && !listening;
  $("converse").disabled = !listening && (!ready || Boolean(job) || !able);
  $("converse").classList.toggle("on", Boolean(listening));
  $("converse").querySelector("svg").toggleAttribute("hidden", Boolean(listening));
  $("converse-label").textContent = listening ? "說完了" : "開始說話";
  $("meter").hidden = !listening;
  $("words").hidden = !typing || Boolean(listening);
  $("words").placeholder = `輸入${speaking(direction, pair)}`;
  $("written").hidden = view !== "talk" || $("words").hidden || !ambiguous();
  $("send").hidden = $("words").hidden || Boolean(job);
  $("send").disabled = !ready || !able || !speaks($("words").value);
  $("halt").hidden = !job;

  const press = (id, value) => { for (const button of $(id).children) button.setAttribute("aria-pressed", button.value === value); };
  pair.forEach((language, i) => Object.assign($("direction").children[i + 1], { value: language, textContent: `只聽${NAMES[language].name}` }));
  press("direction", direction);
  press("written", written);
  press("route", $("headphones").checked ? "headphones" : "speaker");
  press("voices", $("voice").value);
  press("theme", document.documentElement.classList.contains("dark") ? "dark" : "light");
  for (const button of document.querySelectorAll("#direction button, #route button, #voices button, #written button")) button.disabled = !ready || Boolean(job);
  $("clear").disabled = Boolean(job) || chat.empty;
  $("direction-note").textContent = from ? `只聽${from}，翻成${to}` : `自動分辨是${left}還是${right}`;
  $("engine").hidden = served;
  $("engine-note").textContent = !translator ? `在這個瀏覽器裡執行，第一次要下載約 ${megabytes(BYTES)}。${MOBILE ? "手機上每句約 6～12 秒。" : "有獨立顯示卡時每句約 1 秒，否則約 2～5 秒。"}`
    : translator.gpu ? "正在用顯示卡翻譯。"
    : MOBILE ? "正在用處理器翻譯，每句約 6～12 秒。"
    : "正在用處理器翻譯，每句約 2～5 秒。如果電腦有獨立顯示卡，請到 Windows 設定 → 系統 → 顯示器 → 圖形，把這個瀏覽器設為「高效能」，再重新開啟瀏覽器。";
  $("route-note").textContent = $("headphones").checked ? "可以一直說，不必等譯文唸完" : "唸譯文時會暫停收音，唸完再說下一句";
}

/** 執行一件工作；同一時間只有一件。work 傳回結束時要顯示的文字。 */
async function run(name, work, direction = null) {
  if (job) return;
  if (direction && !served && !SUPPORTED) return say(TOO_OLD, true);        // 不要先載入其他模型才說不行
  const mine = job = { name, direction, stopped: false, finish: null };
  mine.cancelled = new Promise((resolve) => { mine.cancel = resolve; });
  refresh();
  enter("");
  if ($("voice").value === "phone") PhoneVoice.wake();
  if (direction) {
    say("");
    chat.latest();
  }
  const timer = direction || name === "replay" ? setInterval(() => animate(mine), 100) : null;
  try {
    const message = await work(mine);
    const quiet = direction || ["replay", "hear"].includes(name);      // 對話的結果看得到，不必再說「完成」
    say(quiet ? (mine.stopped ? "" : message ?? "") : mine.stopped ? "已停止" : message ?? "完成");
  } catch (error) {
    console.error(error);
    if (mine.stopped) say(direction ? "" : "已停止");
    else say(explain(error), true);
    if (error.worker) unload();        // 模型出錯後不能再用，下次重新啟動
  }
  clearInterval(timer);
  enter("");
  $("progress").hidden = true;
  $("preview").textContent = "";
  job = null;
  chat.settle();
  refresh();
}

function animate(mine) {
  chat.tick(mine.player?.latency ?? 0, false);
  $("meter").classList.toggle("muted", muted);
  const strength = muted ? 0 : Math.min(1, Math.sqrt(level) * 2.2);
  [...$("meter").children].forEach((bar, i) => { bar.style.transform = `scaleY(${(0.14 + 0.86 * strength * [0.4, 0.7, 0.55, 1, 0.6, 0.75, 0.4][i]).toFixed(2)})`; });
}

/** 等待 opening，但按下停止就不等了；之後才開好的裝置會用 dispose 關掉。 */
async function unlessStopped(mine, opening, dispose) {
  const opened = await Promise.race([opening, mine.cancelled]);
  if (opened) return opened;
  opening.then(dispose, () => {});
  throw new Error("已停止");
}

function explain(error) {
  if (error.name === "NotAllowedError") return "瀏覽器沒有麥克風權限，請在網址列旁允許後再試";
  if (error.name === "NotFoundError" || error.name === "OverconstrainedError") return "找不到麥克風";
  if (/memory|allocation/i.test(error.message)) return `記憶體不足，停在${stage || "準備"}（${error.message.slice(0, 120)}）`;
  return "發生錯誤：" + error.message;
}

// ---- 模型 ----

async function load(mine, worker, label, group, start) {
  if (mine.stopped) throw new Error("已停止");
  mine.abort = () => {
    worker.close();
    if (worker === ears) ears = null;
  };
  enter(label);
  const total = GROUPS[group].bytes, stored = await cached(group);
  let received = 0;
  $("progress").hidden = false;
  await start((bytes) => {
    received += bytes;
    $("progress").value = received / total;
    say(received < total * 0.999 ? `${stored ? "讀取" : "下載"}${label}… ${megabytes(received)} / ${megabytes(total)}${stored ? "" : "（只需一次）"}` : `啟動${label}…`);
  });
  mine.abort = null;
  $("progress").hidden = true;
}

const SPEECH = { zh: "speech", en: "english", ja: "japanese" };      // 各語言的合成模型在 GROUPS 的名稱
const threads = () => Number($("threads").value);

async function needSpeech(mine) {
  const languages = outputLanguages();
  if (!canSpeak()) throw new Error(`請先錄製或載入參考聲音${languages.join() === "en" ? "，或改選內建的英文聲音" : ""}`);
  for (const language of Object.keys(tts)) if (!languages.includes(language)) {        // 只留用得到的合成模型，節省記憶體
    tts[language].close();
    delete tts[language];
  }
  for (const language of languages) if (!mine.stopped) await needVoice(mine, language);
}

async function needVoice(mine, language) {
  const phone = $("voice").value === "phone";
  if (tts[language] && Boolean(tts[language].say) !== phone) {
    tts[language].close();
    delete tts[language];
  }
  if (phone) {
    tts[language] ??= new PhoneVoice(language);
    return;
  }
  if (!tts[language]) {
    const worker = new Remote("./tts-worker.js");
    try {
      await load(mine, worker, { zh: "中文合成模型", en: "英文合成模型", ja: "日文合成模型" }[language], SPEECH[language],
        (onBytes) => worker.call("init", { threads: threads(), language, cloning: language !== "en" || cloning }, onBytes));
    } catch (error) {
      worker.close();
      throw error;
    }
    tts[language] = worker;
    encoded[language] = null;
  }
  if (mine.stopped) return;
  if (builtIn(language)) {
    if (encoded[language] !== $("voice").value) await tts[language].call("builtin", { name: $("voice").value });
    encoded[language] = $("voice").value;
    return;
  }
  if (encoded[language] !== reference) {
    say("分析參考聲音…");
    await tts[language].call("reference", { pcm: reference.pcm });
    encoded[language] = reference;
  }
}

async function needEars(mine) {
  if (ears) return;
  const worker = new Remote("./ear-worker.js");
  try {
    await load(mine, worker, "語音辨識模型", "ears", (onBytes) => worker.call("init", { threads: threads() > 1 ? threads() + 1 : 1 }, onBytes));
  } catch (error) {
    worker.close();
    throw error;
  }
  ears = worker;
  hasSpeaker = false;
}

/** 等翻譯模型準備好。 */
async function needTranslator(mine) {
  if (!served) return openTranslator(mine);
  while (!mine.stopped) {
    const response = await fetch("translate").catch(() => null);
    if (!response?.ok) throw new Error("翻譯要用 start-translator.bat 開啟，請關掉黑色視窗後重新雙擊");
    const { ready, error } = await response.json();
    if (error) throw new Error(error);
    if (ready) return;
    say("翻譯模型啟動中，約需 20 秒…");
    await sleep(300);
  }
}

async function openTranslator(mine) {
  if (translator || mine.stopped) return;
  if (!SUPPORTED) throw new Error(TOO_OLD);
  const controller = new AbortController();
  mine.cancelled.then(() => controller.abort());
  navigator.storage?.persist?.().catch(() => {});       // 請瀏覽器不要為了省空間刪掉模型
  say("準備翻譯模型…");
  enter("下載翻譯模型");
  try {
    translator = await Promise.race([Translator.open(controller.signal, (bytes, gpu) => {
      if (mine.stopped) return;
      if (bytes === null) enter(`啟動翻譯模型（${gpu ? "顯示卡" : "處理器"}）`);
      $("progress").hidden = bytes === null;
      if (bytes === null) return say("啟動翻譯模型，約需 10～20 秒…");
      $("progress").value = bytes / BYTES;
      say(`下載翻譯模型… ${megabytes(bytes)} / ${megabytes(BYTES)}（只需一次）`);
    }), mine.cancelled.then(() => { throw new Error("已停止"); })]);
  } catch (error) {
    if (mine.stopped || /memory|allocation/i.test(error.message)) throw error;
    throw new Error("翻譯模型無法啟動（" + error.message + "）");
  }
}

function unload() {       // 執行緒數改變時重新載入
  for (const worker of [...Object.values(tts), ears]) worker?.close();
  [tts, encoded, ears] = [{}, {}, null];
}

// ---- 翻譯 ----

const mode = () => job?.direction ?? $("mode").value;
const translating = () => mode() !== "";
const inputLanguage = () => mode() || "zh";                         // 輸入的語言，auto 是自動判斷
const LAB = ["zh", "en"];                                          // 評估工具只有中文和英文
const languages = () => (job?.direction ? pair : LAB);             // 進行中的工作用哪兩種語言
const other = (language, both = languages()) => (language === both[0] ? both[1] : both[0]);
const outputLanguages = (input = mode(), both = languages()) => (!input ? ["zh"] : input === "auto" ? both : [other(input, both)]);      // 會唸出來的語言
const builtIn = (language) => $("voice").value === "phone" || (language === "en" && $("voice").value !== "mine");      // 用內建的聲音，不必先錄音
const canSpeak = (input, both) => Boolean(reference) || outputLanguages(input, both).every(builtIn);
const speaking = (input, both = languages()) => NAMES[input]?.name ?? both.map((language) => NAMES[language].name).join("或");
const ambiguous = () => direction === "auto" && !pair.includes("en");       // 中文和日文都有漢字，像「入口」這樣的詞分不出來
const shown = (text, language) => (language === "zh" ? restore.convert(text) : text);

/** 從 from 翻成另一種語言，並把譯文顯示在 message（對話中的一句）或評估工具裡；傳回 {text, language}。text 給合成模型唸，中文是簡體。 */
async function translate(text, from, message) {
  const language = other(from);
  const result = served ? await askServer(text, language) : await askBrowser(text, language);
  if (message) {
    chat.translated(message, result);
  } else {
    $("translated").textContent = ($("translated").textContent + "\n" + result).trim();
    $("translated").scrollTop = $("translated").scrollHeight;
  }
  return { text: language === "zh" ? simplify.convert(result) : result, language };
}

async function askBrowser(text, language) {
  const controller = new AbortController();
  job?.cancelled.then(() => controller.abort());
  try {
    const result = await translator.ask(text, language, controller.signal);
    return SMALL ? shown(result, language) : result;       // 小模型寫的是簡體
  } catch (error) {
    if (!controller.signal.aborted) {        // 模型出錯後不能再用，下次重新啟動
      translator?.close();
      translator = null;
    }
    throw error;
  }
}

async function askServer(text, language) {
  const response = await fetch("translate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, to: language }) })
    .catch(() => { throw new Error("翻譯程式沒有回應，請確認黑色視窗還開著"); });
  const { text: result, error } = await response.json();
  if (error) throw new Error(error);
  return result;
}

const guess = (text) => (inputLanguage() === "auto" ? languageOf(text, undefined, languages()) : inputLanguage());

/** 把整段文字依語言分段，相連的同語言句子放在一起。 */
function byLanguage(text) {
  if (inputLanguage() !== "auto") return [{ text, language: inputLanguage() }];
  const parts = [];
  for (const [sentence] of text.matchAll(/.+?(?:[。！？!?]+|\.(?=\s|$)|\n|$)\s*/gs)) {
    const language = languageOf(sentence, parts.at(-1)?.language, languages()), last = parts.at(-1);
    if (last?.language === language) last.text += sentence;
    else parts.push({ text: sentence, language });
  }
  return parts;
}

/** 把陸續聽到或打出的文字切成子句、依序翻譯，再交給 clauses 唸出來。 */
function interpreter(mine, clauses, onError) {
  const cutter = new ClauseCutter(inputLanguage(), languages());
  let chain = Promise.resolve();
  const send = (text, from, rest) => {
    const message = mine.direction ? converse(text, from) : null;
    chain = chain.then(async () => {
      if (!mine.stopped) clauses.push({ ...await translate(text, from, message), ...rest, message });
    }).catch(onError);
  };
  return {
    /** 已經聽到、還沒湊成一句的文字。 */
    get waiting() { return cutter.rest.replace(/^[^\p{L}\p{N}"'(]+/u, ""); },
    push(part) {
      if (part.end) {
        for (const text of cutter.add("", true)) send(text, guess(text), { at: clock(), last: true });
        chain = chain.finally(() => clauses.push(part));
        return;
      }
      const parts = cutter.add(part.text, part.last);
      parts.forEach((text, i) => send(text, part.language ?? guess(text), { at: part.at, last: Boolean(part.last) && i === parts.length - 1 }));
    },
  };
}

/** 在對話裡加入一句原文。 */
function converse(text, from) {
  const message = chat.add(shown(text, from), from, other(from), from === pair[1]);
  paint();
  return message;
}

// ---- 錄音 ----

const microphone = (mine, rate, onSound) =>
  unlessStopped(mine, openMicrophone({ rate, device: $("input").value, denoise: $("denoise").checked, onSound }), (source) => source.close());
const speaker = (mine) => unlessStopped(mine, Player.open($("output").value), (player) => player.finish(() => true));

/** 錄到按下結束為止。 */
async function record(mine, rate, longest, message) {
  const blocks = [];
  let seconds = 0, finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const source = await microphone(mine, rate, (pcm) => {
    blocks.push(pcm);
    seconds += pcm.length / rate;
    say(`${message} ${seconds.toFixed(1)} 秒　音量 ${"▮".repeat(Math.min(10, Math.ceil(rms(pcm) * 60)))}`);
    if (seconds >= longest) finish();
  });
  mine.finish = finish;
  mine.abort = finish;
  refresh();
  await finished;
  mine.finish = null;
  refresh();
  await source.close();
  listDevices();
  return join(blocks);
}

const VOICE = "reference-voice";       // 參考聲音只存在這個瀏覽器裡

const keepReference = async (pcm) => (await globalThis.caches?.open(VOICE))?.put("voice", new Response(pcm));

async function oldReference() {
  const stored = await (await globalThis.caches?.open(VOICE))?.match("voice");
  if (stored) useReference(new Float32Array(await stored.arrayBuffer()));
}

function useReference(pcm) {
  const trimmed = trimReference(pcm), seconds = trimmed.length / RATE;
  if (seconds < 1 || voicedSeconds(trimmed, RATE) < 1) throw new Error("聲音太短或太小聲，請至少錄 3 秒，並檢查麥克風");
  if (seconds > 20) throw new Error("參考聲音請控制在 20 秒內");
  reference = { pcm: trimmed };
  const peak = trimmed.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  const notes = [seconds < 3 && "建議錄 3～10 秒", peak > 0.99 && "音量爆音，請離麥克風遠一點", peak < 0.05 && "音量偏小"].filter(Boolean);
  $("reference").textContent = `參考聲音 ${seconds.toFixed(1)} 秒${notes.length ? "，" + notes.join("，") : ""}`;
  return "參考聲音準備好了" + (notes.length ? "（" + notes.join("，") + "）" : "");
}

async function play(mine, pcm) {
  const player = mine.player = await speaker(mine);
  player.delay(0.2);          // 先喚醒藍牙耳機
  player.write(pcm);
  await player.finish(() => mine.stopped);
}

/** 重播對話中的一句。 */
async function replay(mine, message) {
  const gap = new Float32Array(RATE * 0.2), pcm = join(message.parts.filter((part) => !part.say).flatMap((part, i) => (i ? [gap, part] : [part])));
  chat.passages = [{ message, passage: { startedAt: clock() } }];
  if (pcm.length) await play(mine, pcm);
  for (const { say: text, language } of message.parts.filter((part) => part.say)) {
    if (!mine.stopped) await new PhoneVoice(language).say(text, () => mine.stopped, () => {});
  }
}

// ---- 合成 ----

function pace() {
  const own = paces[threads() + $("mode").value] ??= new Pace();
  own.quick = $("opening").value === "quick";
  return own;
}

function keep(take, mode, latency) {
  take.mode = mode;
  take.seconds = take.pcm.length / RATE;
  take.rtf = take.busy / 1000 / take.seconds;
  take.heard = take.passage.startedAt ? take.passage.startedAt + latency - (take.heardAt ?? take.start) : null;
  take.threads = threads();
  take.reference = builtIn(take.language) ? null : reference;      // 內建聲音不比較相似度
  if (mode !== "整段") take.text = shown(take.text, take.language);
  takes.push(take);
  show(take);
}

function show(take) {
  $("results").querySelector(".empty")?.remove();
  const row = document.createElement("tr"), cell = (content) => {
    const td = document.createElement("td");
    td.append(content);
    row.append(td);
    return td;
  };
  const listen = document.createElement("button");
  listen.textContent = "播放";
  listen.onclick = () => run("play", (mine) => play(mine, take.pcm));
  cell(listen);
  cell(take.text);
  const number = (value, digits = 0) => (value === null || value === undefined ? "—" : value.toFixed(digits));
  for (const [value, digits] of [[take.first], [take.heard], [take.rtf, 2], [take.seconds, 1], [take.passage.stall]]) cell(number(value, digits));
  const error = cell("—"), similarity = cell("—"), rating = document.createElement("select");
  rating.setAttribute("aria-label", "自然度");
  rating.append(new Option("—", ""), ...[5, 4, 3, 2, 1].map((v) => new Option(v, v)));
  rating.onchange = () => { take.mos = rating.value; };
  cell(rating);
  take.update = () => {
    error.textContent = take.error === null ? "—" : (take.error * 100).toFixed(0) + "%";
    if (take.error) error.append(Object.assign(document.createElement("small"), { textContent: "聽成：" + take.asr }));
    similarity.textContent = number(take.similarity, 2);
  };
  $("results").append(row);
}

const missedNote = (missed) => (missed.length ? `，沒有唸出來：${restore.convert(missed.join("、"))}` : "");

async function synthesize(mine) {
  let input = $("text").value, parts = [{ text: simplify.convert(input), language: "zh" }];
  if (!speaks(input)) throw new Error("請輸入要合成的文字");
  await needSpeech(mine);
  if (translating() && !mine.stopped) await needTranslator(mine);
  if (mine.stopped) return;
  if (translating()) {
    say("翻譯中…");
    $("translated").textContent = "";
    const results = [];
    for (const part of byLanguage(simplify.convert(input))) {
      if (speaks(part.text)) results.push(await translate(part.text, part.language));
      if (mine.stopped) return;
    }
    parts = results;
    input = results.map((part) => shown(part.text, part.language)).join("\n");
    if (!speaks(input)) throw new Error("沒有翻譯出文字");
  }
  say("合成中…");
  const player = await speaker(mine);
  try {
    const { take, said, missed } = await speak({ tts, player, input: parts, stopped: () => mine.stopped });
    await player.finish(() => mine.stopped);
    if (mine.stopped) return null;
    if (take) keep({ ...take, text: input.trim(), language: parts.length > 1 ? "auto" : parts[0].language }, "整段", player.latency);
    return take || said.length ? "完成" + missedNote(missed) : "模型沒有唸出聲音，請換一段文字或參考聲音";
  } finally {
    if (!player.closed) await player.finish(() => true);
  }
}

/** 對話裡打的字：一句一個泡泡，依序翻譯並唸出來。 */
async function converseTyped(mine, input, chosen) {
  const parts = chosen === "auto" ? byLanguage(input) : [{ text: input, language: chosen }];
  const queue = parts.flatMap(({ text, language }) => {
    const plain = language === "zh" ? simplify.convert(text) : text;        // 日文的漢字不能轉成簡體
    return new ClauseCutter(language).add(plain.replaceAll("\n", language === "en" ? ". " : "。"), true).map((sentence) => ({ text: sentence, language, message: converse(sentence, language) }));
  });
  const player = mine.player = await speaker(mine), stopped = () => mine.stopped, lost = [];      // 先開喇叭：iPhone 只准在剛按下按鈕時開
  try {
    await needSpeech(mine);
    if (!mine.stopped) await needTranslator(mine);
    if (mine.stopped) return;
    say("");
    for (const { text, language, message } of queue) {
      if (mine.stopped) return;
      const part = await translate(text, language, message);
      const { take, said, missed } = await speak({ tts, player, input: [part], stopped, onPassage: (passage) => chat.passages.push({ message, passage }) });
      message.parts.push(...(take ? [take.pcm] : []), ...said);
      lost.push(...missed);
    }
    await player.finish(stopped);
    return missedNote(lost).slice(1);
  } finally {
    if (!player.closed) await player.finish(() => true);
  }
}

/** 邊打字邊合成：可能還沒打完的英文單字或數字先保留，停 1 秒才送出。 */
function watchTyping(clauses) {
  const box = $("text");
  let sent = box.value.length, composing = false, last = box.value, changed = clock();
  const check = (flush) => {
    const value = box.value, now = clock();
    if (value !== last) {
      last = value;
      changed = now;
      sent = Math.min(sent, value.length);
    }
    if (composing && !flush) return;      // 注音還沒選完字
    const fresh = value.slice(sent), idle = now - changed > 1000;
    const size = flush || idle ? fresh.length : fresh.search(/[A-Za-z0-9][A-Za-z0-9.,:'’]*$|$/);
    if (!size) return;
    clauses.push({ text: simplify.convert(fresh.slice(0, size)), at: changed });
    sent += size;
  };
  const start = () => { composing = true; }, end = () => { composing = false; };
  box.addEventListener("compositionstart", start);
  box.addEventListener("compositionend", end);
  const timer = setInterval(check, 30);
  box.focus();
  box.setSelectionRange(sent, sent);
  return () => {
    clearInterval(timer);
    box.removeEventListener("compositionstart", start);
    box.removeEventListener("compositionend", end);
    check(true);
    clauses.push({ end: true });
  };
}

async function live(mine, talking) {
  await needSpeech(mine);
  if (talking && !mine.stopped) await needEars(mine);
  if (translating() && !mine.stopped) await needTranslator(mine);
  if (mine.stopped) return;
  const follow = $("headphones").checked, own = pace(), clauses = [], waiting = [], interpreting = translating();
  const stopped = () => mine.stopped;
  let player = null, source = null, listening = null, failure = null, quiet = null, heardAt = 0;
  const heard = interpreting ? interpreter(mine, clauses, (error) => { failure ??= error; }) : clauses;
  if (interpreting && !mine.direction) $("translated").textContent = "";
  const settle = (all) => {        // 播完的段落才有完整的卡頓數據
    while (waiting.length && (all || waiting.length > 1 || player.endsAt < clock())) keep(waiting.shift(), talking ? "邊講" : "打字", player.latency);
  };
  try {
    if (talking) {
      listening = ears.call("listen", { pause: Number($("pause").value), instant: follow, language: inputLanguage(), pair: languages(), digits: interpreting }, (part) => {
        if (mine.direction) {
          if (part.preview === "") chat.hearing("");
          else if (part.draft !== undefined && part.draft !== null) {
            const text = heard.waiting + part.draft;
            chat.hearing(speaks(text) ? shown(text, part.language) : "", part.language, part.language === pair[1]);
            if (!$("welcome").hidden) paint();
          }
        } else if (part.preview !== undefined) $("preview").textContent = restore.convert(part.preview);
        if (part.heard && !mine.direction) {
          if (!interpreting) own.heard(part.count, part.seconds);
          $("text").value = ($("text").value + "\n" + restore.convert(part.heard)).trim();
          $("text").scrollTop = $("text").scrollHeight;
        }
        if (part.clause) heard.push(part.clause);
      }).catch((error) => { failure = error; }).finally(() => heard.push({ end: true }));
      if (!mine.direction) $("text").value = "";
      say("開啟麥克風…");
      enter("開啟麥克風");
      // 先開麥克風再開喇叭：藍牙耳機會在開麥克風時切換模式
      source = await microphone(mine, EAR_RATE, (pcm) => {
        heardAt = clock();
        const mute = !follow && player?.endsAt && (player.saying || clock() < player.endsAt + player.latency + 300);
        if (mute) pcm = new Float32Array(pcm.length);       // 避免把喇叭的聲音當成你說的話
        level = rms(pcm);
        if (mute !== quiet && mine.finish) {
          quiet = muted = Boolean(mute);
          say(mute ? "正在唸譯文，請等唸完再說" : mine.direction ? "請說話，每說完一句就翻譯" : interpreting ? `請說${speaking(inputLanguage())}，${follow ? "每說完一句就翻譯" : "停頓後就會翻譯並唸出來"}` : follow ? "請說話，會跟著你唸" : "請說話，停頓後就會唸出來");
        }
        ears.tell("sound", { pcm, at: clock() });
      });
      heardAt = clock();
      player = mine.player = await speaker(mine);
      enter("對話");
      mine.finish = async () => {
        mine.finish = null;
        refresh();
        say(mine.direction ? "正在翻完最後一句…" : "唸完剩下的內容…");
        await source.close();
        ears.tell("end");
      };
      mine.abort = () => ears.tell("halt");
    } else {
      player = await speaker(mine);
      const finish = watchTyping(heard);
      say("請在文字框繼續打字，會跟著唸；打完按「結束輸入」");
      mine.finish = () => {
        mine.finish = null;
        refresh();
        say("唸完剩下的內容…");
        finish();
      };
      mine.abort = () => mine.finish?.();
    }
    refresh();
    const timer = setInterval(() => {
      settle(false);
      if (talking && mine.finish && !failure && clock() - heardAt > 5000) {
        failure = new Error("麥克風沒有聲音傳來，請確認已連線，再試一次");
        ears.tell("halt");
      }
    }, 200);
    let missed;
    try {
      ({ missed } = await flow({ tts, player, pace: own, clauses, typing: !talking, whole: interpreting, language: outputLanguages()[0], stopped,
        onPassage: (passage, message) => { if (message) chat.passages.push({ message, passage }); },
        onTake: (take) => { if (take.message) take.message.parts.push(take.said ?? take.pcm); else if (!take.said) waiting.push(take); } }));
    } finally {
      clearInterval(timer);
    }
    if (failure) throw failure;
    await player.finish(stopped);
    settle(true);
    return mine.direction ? missedNote(missed).slice(1) : "完成" + missedNote(missed);
  } finally {
    if (talking) {
      ears.tell("halt");
      await source?.close().catch(() => {});
      await listening;
    } else {
      mine.finish?.();
    }
    if (player && !player.closed) await player.finish(() => true);
  }
}

// ---- 評分與下載 ----

async function score(mine) {
  await needEars(mine);
  if (!hasSpeaker) {
    await load(mine, ears, "聲紋模型", "speaker", (onBytes) => ears.call("initSpeaker", { threads: threads() }, onBytes));
    hasSpeaker = true;
  }
  const todo = takes.filter((take) => take.error === undefined);
  for (const [i, take] of todo.entries()) {
    if (mine.stopped) return;
    say(`評分中… ${i + 1} / ${todo.length}`);
    const pcm = await resample(take.pcm, RATE, EAR_RATE), chinese = take.language !== "en";
    const asr = await ears.call("dictate", { pcm, language: take.language });
    take.asr = chinese ? restore.convert(asr) : asr;
    take.similarity = take.reference ? await ears.call("similarity", { reference: await resample(take.reference.pcm, RATE, EAR_RATE), pcm }) : null;
    const { readable } = RULES[chinese ? "zh" : "en"];       // 數字都寫成字再比
    take.error = errorRate(readable(chinese ? simplify.convert(take.text) : take.text), readable(asr));
    take.update();
  }
  return "評分完成";
}

function save() {
  const quote = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const lines = [["檔案", "模式", "文字", "執行緒", "首塊ms", "出聲ms", "RTF", "長度s", "卡頓ms", "播放速度", "聽寫", "字錯率", "相似度", "自然度"]];
  const files = takes.map((take, i) => {
    const name = `${String(i + 1).padStart(3, "0")}.wav`;
    lines.push([name, take.mode, take.text, take.threads, take.first.toFixed(0), take.heard?.toFixed(0), take.rtf.toFixed(3), take.seconds.toFixed(2),
      take.passage.stall.toFixed(0), take.speed.toFixed(2), take.asr, take.error?.toFixed(3), take.similarity?.toFixed(3), take.mos]);
    return [name, wav(take.pcm)];
  });
  const csv = new TextEncoder().encode("\ufeff" + lines.map((line) => line.map(quote).join(",")).join("\r\n"));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(zip([["results.csv", csv], ...files]));
  link.download = `tts-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// ---- 啟動 ----

async function listDevices() {
  const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? [];
  for (const [id, kind] of [["input", "audioinput"], ["output", "audiooutput"]]) {
    const chosen = $(id).value, found = devices.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== "default");
    $(id).replaceChildren(new Option("系統預設", ""), ...found.map((device) => new Option(device.label || "未命名裝置", device.deviceId)));
    $(id).value = found.some((device) => device.deviceId === chosen) ? chosen : "";
  }
  $("output-row").hidden = !("setSinkId" in AudioContext.prototype);
}

/** GitHub Pages 需要靠 Service Worker 補標頭，才能多執行緒；第一次開啟會重新整理一次。 */
async function isolate() {
  if (crossOriginIsolated || !("serviceWorker" in navigator)) return false;
  const ready = navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).catch(() => null);
  if (!await Promise.race([ready, sleep(8000)])) return false;
  if (sessionStorage.getItem("reloaded")) return false;
  sessionStorage.setItem("reloaded", "1");
  location.reload();
  return true;
}

function remember() {        // 設定留在這台裝置
  for (const id of ["mode", "voice", "opening", "pause", "threads", "denoise", "headphones"]) {
    const key = $(id).type === "checkbox" ? "checked" : "value", stored = localStorage.getItem(id);
    if (stored !== null) $(id)[key] = key === "checked" ? stored === "true" : stored;
    if ($(id).selectedIndex === -1) $(id).selectedIndex = 0;
    $(id).addEventListener("change", () => localStorage.setItem(id, $(id)[key]));
  }
}

/** 看這份網頁有哪些東西可用：start-translator.bat 的翻譯、模仿聲音唸英文的編碼器。 */
async function survey() {
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  const [answer, encoder] = await Promise.all([local ? fetch("translate").catch(() => null) : null,
    fetch("models/en.encoder.onnx", { method: "HEAD" }).catch(() => null)]);
  served = Boolean(answer?.ok);
  cloning = Boolean(encoder?.ok);
  if (IPHONE) {
    $("voice").prepend(new Option("手機內建的聲音", "phone"));
    $("voices").prepend(Object.assign(document.createElement("button"), { value: "phone", textContent: "手機內建" }));
    if (localStorage.getItem("voice") === null) $("voice").value = "phone";
  }
  if (cloning) return;
  withoutEnglishCloning();
  for (const item of document.querySelectorAll('#voice [value="mine"], #voices [value="mine"]')) item.remove();
}

/** 目前選的語言還有多少模型沒下載（位元組）。 */
async function undownloaded() {
  let missing = 0;
  for (const group of [...($("voice").value === "phone" ? [] : outputLanguages(direction, pair).map((language) => SPEECH[language])), "ears"]) if (!await cached(group)) missing += GROUPS[group].bytes;
  return missing + (served || await stored() ? 0 : BYTES);
}

async function start() {
  if (await isolate()) return;
  const crashed = localStorage.getItem("working");
  enter("");
  await survey();
  const most = crossOriginIsolated ? Math.min(8, cores) : 1;
  const usual = cores >= 6 ? 2 : 1;       // 合成和辨識會同時跑，再多反而互相搶 CPU
  $("threads").replaceChildren(...Array.from({ length: most }, (_, i) => new Option(i + 1, i + 1)));
  $("threads").value = Math.min(most, usual);
  remember();
  $("threads").addEventListener("change", unload);
  navigator.mediaDevices?.addEventListener("devicechange", listDevices);
  const showMode = () => {
    $("translated").hidden = !translating();
    $("voice-row").hidden = !outputLanguages().includes("en");
    $("text").placeholder = translating() ? `輸入${speaking(inputLanguage())}` : "";
  };
  $("mode").addEventListener("change", showMode);
  showMode();
  tidy().catch(() => {});
  await Promise.race([listDevices(), sleep(2000)]);       // 有些電腦的音訊裝置沒有回應，不要卡住
  await oldReference().catch((error) => console.error(error));
  const table = JSON.parse(await readText("chinese.json"));
  simplify = new Converter(table.simplify);
  restore = new Converter(table.restore);
  refresh();
  if (!served && !SUPPORTED) return say(TOO_OLD, true);
  const missing = await undownloaded();
  say([crashed ? `上次在「${crashed}」時，網頁被瀏覽器關掉了，可能是記憶體不足。` : "", canSpeak(direction, pair) ? "" : "請先錄一段你的聲音。", missing ? `第一次使用要先${served ? "載入" : "下載"}約 ${amount(missing)} 的模型，之後就不用。` : "",
    MOBILE ? "手機上比較慢，說完要等一下才有譯文。" : crossOriginIsolated ? "" : "這個瀏覽器只能用單一執行緒，會比較慢。"].join(""), Boolean(crashed));
}

$("record").onclick = () => job ? job.finish?.() : run("record", async (mine) => {
  const pcm = await record(mine, RATE, 25, "錄音中，請唸上面的句子…");
  if (mine.stopped) return null;
  const message = useReference(pcm);
  await keepReference(reference.pcm);
  return message;
});
$("open").onclick = () => $("file").click();
$("file").onchange = () => {
  const [file] = $("file").files;
  $("file").value = "";
  if (file) run("open", async () => {
    const message = useReference(await decodeFile(file).catch(() => { throw new Error("無法讀取這個音檔"); }));
    await keepReference(reference.pcm);
    return message;
  });
};
$("hear").onclick = () => job ? stop() : run("hear", (mine) => play(mine, reference.pcm));
$("forget").onclick = () => run("forget", async () => {
  if (!confirm("要刪除你的聲音錄音嗎？刪除後要重新錄。")) return "";
  await caches.delete(VOICE);
  reference = null;
  $("reference").textContent = "還沒有參考聲音。只使用你自己或經同意的聲音。";
  return "已刪除";
});
$("speak").onclick = () => run("speak", synthesize);
$("dictate").onclick = () => job ? job.finish?.() : run("dictate", async (mine) => {
  await needEars(mine);
  const pcm = mine.stopped ? null : await record(mine, EAR_RATE, 120, "請說話…");
  if (mine.stopped) return null;
  say("辨識中…");
  const heard = await ears.call("dictate", { pcm, language: inputLanguage(), digits: translating() });
  if (!speaks(heard)) return "沒有聽到說話，請再試一次";
  $("text").value = restore.convert(heard);
  return canSpeak() ? synthesize(mine) : "已辨識成文字；錄好參考聲音後就能合成";
});
$("typing").onclick = () => job ? job.finish?.() : run("typing", (mine) => live(mine, false));
$("talking").onclick = () => job ? job.finish?.() : run("talking", (mine) => live(mine, true));
function stop() {
  if (!job) return;
  job.stopped = true;
  job.cancel();
  for (const worker of Object.values(tts)) worker.tell("stop", { before: worker.next });
  job.abort?.();
}
$("stop").onclick = $("halt").onclick = stop;

// ---- 對話與設定 ----

function open(next) {
  if (view === "settings" && job?.name === "record") job.finish?.();
  if (view === "talk" && job?.name === "converse") job.finish?.();
  if (!job) say("");
  view = next;
  paint();
}
$("gear").onclick = $("summary").onclick = $("go-record").onclick = () => open("settings");
$("back").onclick = () => open(view === "lab" ? "settings" : "talk");
$("to-lab").onclick = () => open("lab");
$("converse").onclick = () => job ? job.finish?.() : run("converse", (mine) => live(mine, true), direction);
$("swap").onclick = () => {
  typing = !typing;
  localStorage.setItem("typing", typing);
  paint();
  if (typing) $("words").focus();
};
$("words").oninput = paint;
$("words").onkeydown = (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;       // 注音選字時的 Enter 不送出
  event.preventDefault();
  if (!$("send").hidden && !$("send").disabled) $("send").click();
};
$("send").onclick = () => {
  const input = $("words").value, chosen = ambiguous() ? written : direction;
  $("words").value = "";
  run("typed", (mine) => converseTyped(mine, input, chosen), direction);
  $("words").focus();
};
$("clear").onclick = () => {
  if (!confirm("要清除全部對話嗎？清除後無法復原。")) return;
  chat.clear();
  paint();
};

/** 換成這兩種語言；對話保留。 */
async function setPair(next) {
  if (job || next.join() === pair.join()) return;
  const swapped = next.includes(pair[0]) && next.includes(pair[1]);
  pair = next;
  localStorage.setItem("pair", pair);
  if (!pair.includes(direction)) localStorage.setItem("direction", direction = "auto");
  written = "auto";
  if (!chat.empty && !swapped) chat.note(`改成${NAMES[pair[0]].name}和${NAMES[pair[1]].name}`);
  refresh();
  if (swapped) return;
  const missing = await undownloaded();
  if (!job) say(missing ? `第一次使用要先下載約 ${amount(missing)} 的模型，之後就不用。` : "");
}

/** 選一邊的語言。選到另一邊正在用的語言時，左右對調。 */
function pick(side) {
  const mine = pair[side], theirs = pair[1 - side];
  $("picker-title").textContent = side ? "對方說哪種語言" : "我說哪種語言";
  $("picker-side").textContent = side ? "出現在右邊" : "出現在左邊";
  $("choices").replaceChildren(...Object.entries(NAMES).map(([language, { name, own, face, tag }]) => {
    const button = document.createElement("button"), on = language === mine;
    button.innerHTML = `<span class="who" aria-hidden="true">${face}</span><span><b lang="${tag}">${own}</b><small></small></span>${on ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.500l4.500 4.500L19 7.500"/></svg>' : ""}`;
    const voice = $("voice").value === "phone" ? "用手機內建的聲音唸" : builtIn(language) ? "用內建的聲音唸" : "用你的聲音唸";
    button.querySelector("small").textContent = language === theirs ? `${side ? "我" : "對方"}正在用，選它會左右對調` : language === "zh" ? voice : `${name}，${voice}`;
    button.setAttribute("aria-pressed", on);
    button.onclick = () => {
      $("picker").close();
      setPair(language === theirs ? [pair[1], pair[0]] : side ? [pair[0], language] : [language, pair[1]]);
    };
    return button;
  }));
  $("picker").showModal();
}
$("left").onclick = () => pick(0);
$("right").onclick = () => pick(1);
$("exchange").onclick = () => setPair([pair[1], pair[0]]);
$("picker-close").onclick = () => $("picker").close();
$("picker").onclick = ({ target }) => { if (target === $("picker")) $("picker").close(); };      // 點旁邊的暗處

const choose = (id, action) => {
  $(id).onclick = ({ target }) => {
    if (!target.value) return;
    action(target.value);
    refresh();
  };
};
const change = (id, key, value) => {
  $(id)[key] = value;
  $(id).dispatchEvent(new Event("change"));
};
const paper = (dark) => document.documentElement.classList.toggle("dark", dark);
choose("written", (value) => { written = value; });
choose("direction", (value) => localStorage.setItem("direction", direction = value));
choose("route", (value) => change("headphones", "checked", value === "headphones"));
choose("voices", (value) => change("voice", "value", value));
choose("theme", (value) => {
  localStorage.setItem("theme", value);
  paper(value === "dark");
});
$("headphones").addEventListener("change", paint);
$("voice").addEventListener("change", paint);
const saved = localStorage.getItem("pair")?.split(",") ?? [];
if (saved.length === 2 && saved[0] !== saved[1] && saved.every((language) => language in NAMES)) pair = saved;
if (pair.includes(localStorage.getItem("direction"))) direction = localStorage.getItem("direction");
typing = localStorage.getItem("typing") === "true";
paper(localStorage.getItem("theme") === "dark");
addEventListener("pagehide", () => enter(""));
addEventListener("pageshow", ({ persisted }) => { if (persisted && !simplify) location.reload(); });      // 瀏覽器叫回重新整理前、還沒啟動完的畫面
$("score").onclick = () => run("score", score);
$("save").onclick = save;
refresh();
start().catch((error) => say(explain(error), true));
