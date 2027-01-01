// 在瀏覽器裡執行的翻譯模型（騰訊 Hy-MT3 1.8B，用 wllama 執行）。提示詞和 start_translator.py 相同。
// 用 start-translator.bat 開啟網頁時不會用到這個檔案，翻譯由那個程式負責。
import { Wllama, LoggerWithoutDebug } from "./vendor/wllama.min.js";
import { IPHONE } from "./onnx.js";

const MODELS = {
  standard: { bytes: 1_348_432_160, chinese: "繁体中文",
    url: "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf" },
  // 壓縮得更小的版本，手機或網址加上 ?model=small 時使用。它直接寫繁體會寫錯字，所以請它寫簡體，再由網頁轉成繁體
  small: { bytes: 871_855_936, chinese: "中文", end: 120020,
    url: "https://huggingface.co/mradermacher/Hy-MT3-1.8B-i1-GGUF/resolve/cd6e3cb93f4c2d90bcc474d1f2fd95ec2d52c2af/Hy-MT3-1.8B.i1-Q3_K_S.gguf" },
};
export const MOBILE = IPHONE || (navigator.userAgentData?.mobile ?? /Android/.test(navigator.userAgent));
const asked = new URLSearchParams(location.search).get("model");
export const SMALL = asked === "small" || (MOBILE && asked !== "standard");
const MODEL = MODELS[SMALL ? "small" : "standard"];
export const BYTES = MODEL.bytes;
const TARGETS = { zh: MODEL.chinese, en: "英语", ja: "日语" };
const WORDS = { 内用: "在店里吃", 外带: "打包带走" };      // 模型會誤解的台灣說法，翻譯前先換掉；可以自己加（用簡體字）

const engine = () => {
  const wllama = new Wllama({ default: new URL("./vendor/wllama.wasm", import.meta.url).href }, { suppressNativeLog: true, logger: LoggerWithoutDebug });
  wllama.setCompat(null);        // 舊的瀏覽器也用同一個檔案，只是不能用顯示卡；預設會去別的網站下載另一版
  return wllama;
};
const CACHE = "translator-model-1";       // 有些手機瀏覽器（例如華為）不准網頁存檔案，模型改放這裡

/** 瀏覽器能不能執行翻譯程式（要有 relaxed SIMD 指令；iPhone 是 iOS 27.3 起才有）。 */
export const SUPPORTED = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11]));
export const TOO_OLD = `這個瀏覽器太舊，不能翻譯，請更新${IPHONE ? "到 iOS 27.3 以上" : "瀏覽器"}`;

/** 模型是否已經下載完。 */
export async function stored() {
  if (await (await globalThis.caches?.open(CACHE))?.match(MODEL.url)) return true;
  const models = await engine().modelManager.getModels().catch(() => []);
  return models.some((model) => model.url === MODEL.url);
}

/** 瀏覽器能不能讓網頁存檔案。 */
async function filesAllowed() {
  try {
    const folder = await navigator.storage.getDirectory();
    await folder.getFileHandle("test", { create: true });
    await folder.removeEntry("test");
    return true;
  } catch {
    return false;
  }
}

/** 下載模型（已經下載過就直接讀取），傳回檔案內容。 */
async function download(signal, onProgress) {
  if (await filesAllowed()) {
    const model = await engine().modelManager.getModelOrDownload({ url: MODEL.url }, { signal, progressCallback: ({ loaded }) => onProgress(loaded) });
    return (await model.open())[0];
  }
  const cache = await globalThis.caches?.open(CACHE), hit = await cache?.match(MODEL.url);
  if (hit) return hit.blob();
  const response = await fetch(MODEL.url, { signal });
  if (!response.ok) throw new Error(`下載失敗（${response.status}）`);
  let loaded = 0;
  const counted = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    onProgress(loaded += chunk.length);
    controller.enqueue(chunk);
  } }));
  const blob = await new Response(counted).blob();
  if (blob.size !== MODEL.bytes) throw new Error("下載不完整，請再試一次");
  // 存不進去時仍可使用，只是下次要重新下載
  await cache?.put(MODEL.url, new Response(blob)).catch(() => {});
  return blob;
}

/** 小模型的檔案把「結束」的代號寫錯，翻完不會停；換成正確的代號。 */
async function corrected(file) {
  const head = new Uint8Array(await file.slice(0, 16e6).arrayBuffer()), key = new TextEncoder().encode("tokenizer.ggml.eos_token_id");
  let at = head.indexOf(key[0]);
  while (at >= 0 && !key.every((byte, i) => head[at + i] === byte)) at = head.indexOf(key[0], at + 1);
  if (at < 0) throw new Error("模型檔案的內容不對");
  at += key.length + 4;          // 名稱後面是 4 個位元組的類型，再來才是代號
  return new Blob([file.slice(0, at), new Uint32Array([MODEL.end]), file.slice(at + 4)]);
}

/** 舊的 Intel 內建顯示卡比處理器還慢，不使用。 */
async function graphics() {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter || !WebAssembly.Suspending) return false;
  return !(adapter.info?.vendor === "intel" && /^gen-/.test(adapter.info.architecture));
}

export class Translator {
  /** 下載（只需一次）並啟動模型；onProgress(已下載的位元組數)，下載完是 null，並附上是不是用顯示卡。 */
  static async open(signal, onProgress) {
    const file = await download(signal, onProgress);
    const files = [MODEL.end ? await corrected(file) : file];
    for (const gpu of await graphics() ? [true, false] : [false]) {
      signal.throwIfAborted();
      onProgress(null, gpu);
      const translator = new Translator();
      translator.gpu = gpu;
      translator.wllama = engine();
      try {
        const cores = navigator.hardwareConcurrency || 4;
        await translator.wllama.loadModel(files, { n_ctx: IPHONE ? 1024 : 2048, n_parallel: 2, ...(IPHONE ? { n_batch: 256, n_ubatch: 128 } : {}), n_threads: gpu ? 2 : Math.max(1, Math.min(6, cores >> 1)), ...(gpu ? {} : { n_gpu_layers: 0 }) });
        await translator.ask("Good morning.", "zh", signal);       // 先各翻一句，正式使用時才不必等它準備
        await translator.ask("早安。", "en", signal);
        return translator;
      } catch (error) {
        translator.close();
        if (!gpu || signal.aborted) throw error;
        console.warn("顯示卡無法執行翻譯模型，改用處理器", error);
      }
    }
  }

  slots = ["zh", "en"];      // 兩個位置各記住一個方向的提示詞，不必每次重算
  recent = 0;

  async ask(text, to, signal) {
    if (!this.slots.includes(to)) this.slots[1 - this.recent] = to;
    this.recent = this.slots.indexOf(to);
    if (to !== "zh") for (const [word, known] of Object.entries(WORDS)) text = text.replaceAll(word, known);
    const { choices } = await this.wllama.createChatCompletion({
      messages: [{ role: "user", content: `将以下文本翻译为${TARGETS[to]}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}` }],
      temperature: 0, repeat_penalty: 1.05, max_tokens: 400, cache_prompt: true,
      id_slot: this.recent,
      abortSignal: signal,
    });
    return choices[0].message.content.trim();
  }

  close() { this.wllama.exit().catch(() => {}); }
}
