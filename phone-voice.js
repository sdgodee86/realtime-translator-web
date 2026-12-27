// iPhone 內建的英文語音。用它唸英文就不必載入英文合成模型，省下手機的記憶體。
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class PhoneVoice {
  /** 要在使用者按下按鈕時呼叫，iPhone 之後才准網頁出聲。 */
  static wake() {
    const silence = new SpeechSynthesisUtterance(" ");
    silence.volume = 0;
    speechSynthesis.speak(silence);
  }

  /** 唸完才回來；stopped() 為真時立刻安靜。onStart 在真正出聲時呼叫。 */
  async say(text, stopped, onStart) {
    const speech = new SpeechSynthesisUtterance(text), voices = speechSynthesis.getVoices().filter(({ lang }) => /^en/i.test(lang));
    speech.lang = "en-US";
    const voice = voices.find(({ lang, default: usual }) => usual && /^en/i.test(lang)) ?? voices.find(({ lang }) => /US/i.test(lang)) ?? voices[0];
    if (voice) speech.voice = voice;
    let started = false, ended = false;
    speech.onstart = () => {
      started = true;
      onStart();
    };
    speech.onend = speech.onerror = () => { ended = true; };
    speechSynthesis.speak(speech);
    // 有時不會通知唸完了，所以另外限制時間
    const begin = performance.now(), longest = 5000 + text.length * 200;
    while (!ended && !stopped() && performance.now() - begin < (started ? longest : 4000)) await wait(30);
    speechSynthesis.cancel();
    return started;
  }

  tell() {}          // 停止由 say 的 stopped() 處理

  close() { speechSynthesis.cancel(); }
}
