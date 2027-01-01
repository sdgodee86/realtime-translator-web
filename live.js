// 合成流程：整段文字合成，以及文字陸續到來時的連續唸。
import { clock } from "./onnx.js";
import { RATE, SilenceTrimmer, Stretcher, join, longestPause } from "./sound.js";
import * as text from "./text.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 整段文字已經有了：切成模型一次能唸的長度，依序合成並接著播。input 是 [{text, language}]，tts[language] 是各語言的合成模型。 */
export async function speak({ tts, player, input, stopped, onPassage }) {
  const start = clock(), missed = [], said = [];
  let passage = null;
  const audio = [];
  let first = 0, busy = 0;
  const pieces = input.flatMap(({ text: part, language }) => {
    const rules = text.RULES[language];
    return rules.split(text.clean(rules.readable(part.trim()))).map((piece) => [piece, language]);
  });
  for (const [piece, language] of pieces) {
    if (stopped()) break;
    if (tts[language].say) {
      if (await player.say(tts[language], piece, stopped, onPassage)) said.push({ language, say: piece });
      else if (!stopped()) missed.push(piece);
      continue;
    }
    if (!passage) {
      passage = player.begin();
      onPassage?.(passage);
    }
    const begin = clock(), before = audio.length;
    const trimmer = new SilenceTrimmer(RATE, (pcm) => {
      audio.push(pcm);
      player.write(pcm);
    }, longestPause(language));
    await tts[language].call("extend", { text: piece, fresh: true, final: true }, (pcm) => {
      first ||= clock();
      trimmer.add(pcm);
    });
    trimmer.finish();
    busy += clock() - begin;
    if (stopped()) break;
    if (audio.length === before) missed.push(piece);
    else player.write(new Float32Array(RATE * (/[。！？.?!]$/.test(piece) ? 0.3 : 0.12)));
  }
  player.flush();
  if (passage) passage.endsAt = player.endsAt;
  const pcm = join(audio);
  return { missed, said, take: pcm.length ? { pcm, passage, start, first: first - start, busy, speed: 1 } : null };
}

/**
 * 連續唸：湊滿幾個字就開始，新的字接著已經唸出的聲音往下唸，只有標點才停頓。
 * whole 為真時，收到的都是完整的子句（譯文），有多少就唸多少，不必等後面的字。
 * tts[language] 是各語言的合成模型；子句可以各有 language，語言改變時先唸完前面的。
 * 子句的 message 會跟著傳給 onPassage(passage, message) 與 onTake，用來標示正在唸哪一句。
 * clauses 是陸續收到的 {text, at, last: 這句說完了, paused: 說話的人停了一下, end: 不會再有了}。
 */
export async function flow({ tts, player, pace, clauses, typing, whole = false, language = "zh", stopped, onTake, onPassage }) {
  let rules = text.RULES[language];
  const missed = [];
  let pending = "", heardAt = 0, arrived = 0, ended = false, release = false, planned = 0, current = null, message = null;
  while (!stopped()) {
    while (!ended && clauses.length) {
      if (whole && (pending || current)) break;       // 完整的句子一次唸一句
      const next = clauses[0].language ?? language;
      if (!clauses[0].end && next !== language) {
        if (pending || current) break;
        language = next;
        rules = text.RULES[language];
      }
      const clause = clauses.shift();
      if (clause.end) {
        ended = true;
        break;
      }
      if (!pending) heardAt = clause.at;
      message = clause.message;
      release = Boolean(clause.paused || clause.last);
      pending = rules.join(pending, clause.text);
      arrived = clock();
      if (clause.last) pending = rules.close(pending);
    }
    if (!current) pending = text.clean(pending);
    if (!pending) {
      if (ended) break;
      await sleep(15);
      continue;
    }
    const now = clock(), left = (player.endsAt - now) / 1000;
    // 打字停下來、聲音也快唸完時，把扣住的最後幾個字唸完
    const idle = typing && now - arrived > 1000 && left < 0.1;
    const { text: part, complete, rest } = rules.nextPassage(pending, ended || idle || whole), count = text.count(part);
    const fresh = !current || count !== current.count || (release && !current.released);
    const early = current ? left > 1.4 * planned + 0.15 && !release : count < (pace.quick ? 2 : 3) && !release;
    if (!complete && (!fresh || early)) {
      await sleep(15);
      continue;
    }
    if (tts[language].say) {       // 手機內建的語音，一次唸一段
      if (await player.say(tts[language], part, stopped, (passage) => onPassage?.(passage, message))) onTake({ message, said: { language, say: part } });
      else if (!stopped()) missed.push(part);
      pending = rest;
      heardAt = clock();
      continue;
    }
    const isNew = !current;
    if (isNew) {
      if (!complete) player.delay(pace.delay);      // 先等一下，之後才有餘裕等後面的字
      const audio = [], passage = player.begin();
      onPassage?.(passage, message);
      const stretcher = new Stretcher(RATE, (pcm) => {
        audio.push(pcm);
        player.write(pcm);
      });
      current = { audio, passage, stretcher, trimmer: new SilenceTrimmer(RATE, (pcm) => stretcher.add(pcm), longestPause(language)),
        heardAt, start: now, first: 0, busy: 0, length: 0, count: 0, released: false };
    }
    const active = current;
    active.stretcher.speed = whole ? 1 : pace.speed(count - (active.length / RATE) * pace.natural);
    if (fresh || !active.released) {
      await tts[language].call("extend", { text: part, fresh: isNew, final: complete, release }, (pcm) => {
        if (stopped()) return;
        active.first ||= clock() - active.start;
        active.length += pcm.length;
        active.trimmer.add(pcm);
      });
    }
    active.count = count;
    active.released = release;
    active.busy += clock() - now;
    if (!complete) {
      planned = Math.max((clock() - now) / 1000, 0.8 * planned);
      continue;
    }
    if (stopped()) break;
    active.trimmer.finish();
    active.stretcher.finish();
    player.flush();
    active.passage.endsAt = player.endsAt;
    if (!active.audio.length) {
      if (text.speaks(part)) missed.push(part);
    } else {
      const { passage, start, first, busy, stretcher } = active;
      pace.spoke(count, active.length / RATE, passage.stall / 1000);
      onTake({ text: part, language, message, pcm: join(active.audio), passage, start, first, busy, heardAt: active.heardAt, speed: stretcher.speed });
      player.write(new Float32Array(RATE * (/[。！？.?!]$/.test(part) ? 0.3 : 0.12)));
    }
    current = null;
    pending = rest;
    heardAt = clock();
  }
  return { missed };
}
