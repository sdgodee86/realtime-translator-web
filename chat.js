// 對話畫面：我在左邊，對方在右邊，譯文和原文在同一個泡泡裡。
import { clock } from "./onnx.js";

/** 畫面上稱呼一種語言的方式。own 是該語言自己的寫法，face 是頭像，invite 是給對方看的話，tag 是網頁標準的語言代號。 */
export const NAMES = {
  zh: { name: "中文", own: "中文", face: "中", invite: "請用中文說話", tag: "zh-Hant" },
  en: { name: "英文", own: "English", face: "EN", invite: "Please speak in English.", tag: "en" },
  ja: { name: "日文", own: "日本語", face: "日", invite: "日本語で話してください。", tag: "ja" },
};

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10.5q1.2 1.5 0 3"/><path d="M9 8q3 4 0 8"/><path d="M13 5q5.5 7 0 14"/></svg>';

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function row(language, right) {
  const line = make("div", right ? "row right" : "row"), bubble = make("button", "bubble"), main = make("span", "main");
  bubble.type = "button";
  main.lang = NAMES[language].tag;
  bubble.append(main);
  const face = make("span", "who", NAMES[language].face);
  face.setAttribute("aria-hidden", "true");
  line.append(face, bubble);
  return { line, bubble, main };
}

export class Chat {
  messages = [];
  playing = null;
  passages = [];             // 這次要唸的段落 {message, passage}
  draft = null;
  last = 0;

  /** onReplay(message)：使用者點了一句已經唸過的話。 */
  constructor(box, onReplay) {
    this.box = box;
    this.onReplay = onReplay;
  }

  get empty() { return !this.messages.length && !this.draft; }

  /** 畫面原本就在最下面時，加入新內容後也留在最下面；往回看舊的對話時不拉走。 */
  follow(change) {
    const { box } = this, near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    change();
    if (near) box.scrollTop = box.scrollHeight;
  }

  /** 捲到最新的一句。 */
  latest() { this.box.scrollTop = this.box.scrollHeight; }

  /** 在對話中間加一行說明。 */
  note(text) {
    this.box.append(make("span", "time", text));
    this.latest();
  }

  /** 加入一句 language 的原文，之後會翻成 to；right 表示是對方說的。 */
  add(text, language, to, right) {
    const message = { language, parts: [], pending: true, ...row(language, right) };
    message.main.textContent = text;
    message.translation = make("span", "trans");
    message.translation.lang = NAMES[to].tag;
    message.translation.innerHTML = '<span class="dots" role="img" aria-label="翻譯中"><i></i><i></i><i></i></span>';
    message.foot = make("span", "foot");
    message.foot.innerHTML = ICON;
    message.label = make("span");
    message.foot.append(message.label);
    message.foot.hidden = true;
    message.bubble.append(message.translation, message.foot);
    message.bubble.disabled = true;
    message.bubble.onclick = () => this.onReplay(message);
    this.follow(() => {
      const now = Date.now();
      if (now - this.last > 5 * 60000) this.box.append(make("span", "time", new Date(now).toLocaleTimeString("zh-TW", { hour: "numeric", minute: "2-digit" })));
      this.last = now;
      this.box.insertBefore(message.line, this.draft?.line ?? null);
    });
    this.messages.push(message);
    return message;
  }

  translated(message, text) {
    message.pending = false;
    this.follow(() => { message.translation.textContent = text; });
  }

  /** 還在說、還沒送去翻譯的字；沒有字時收起來。 */
  hearing(text, language, right) {
    if (this.draft && (!text || this.draft.language !== language)) {
      this.draft.line.remove();
      this.draft = null;
    }
    if (!text) return;
    this.follow(() => {
      if (!this.draft) {
        this.draft = { language, ...row(language, right) };
        this.draft.line.classList.add("draft");
        this.draft.bubble.disabled = true;
        this.box.append(this.draft.line);
      }
      this.draft.main.textContent = text;
    });
  }

  /** 找出現在正在唸哪一句；latency 是喇叭的延遲（毫秒）。 */
  tick(latency, replayable) {
    const now = clock() - latency;
    const current = this.passages.findLast(({ passage }) => passage.startedAt && passage.startedAt <= now && now < (passage.endsAt ?? Infinity));
    this.mark(current?.message ?? null, replayable);
  }

  mark(playing, replayable) {
    this.playing = playing;
    for (const message of this.messages) {
      const on = message === playing, ready = message.parts.length > 0, state = on ? "正在唸" : replayable && ready ? "點一下重播" : "";
      if (message.label.textContent !== state) message.label.textContent = state;
      if (message.foot.hidden !== !(on || ready)) this.follow(() => { message.foot.hidden = !(on || ready); });
      message.line.classList.toggle("playing", on);
      message.bubble.disabled = !(replayable && ready);
    }
  }

  /** 這次工作結束：沒翻完的只留原文。 */
  settle() {
    this.hearing("");
    this.passages = [];
    for (const message of this.messages) {
      if (!message.pending) continue;
      message.pending = false;
      message.translation.remove();
    }
    this.mark(null, true);
  }

  clear() {
    this.messages = [];
    this.last = 0;
    this.box.replaceChildren();
  }
}
