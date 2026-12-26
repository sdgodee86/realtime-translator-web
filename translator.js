// 在瀏覽器裡執行的翻譯模型（騰訊 Hy-MT3 1.8B，用 wllama 執行）。提示詞和 start_translator.py 相同。
// 用 start-translator.bat 開啟網頁時不會用到這個檔案，翻譯由那個程式負責。
import { Wllama, LoggerWithoutDebug } from "./vendor/wllama.min.js";

const MODEL = "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf";
export const BYTES = 1_348_432_160;
const TARGETS = { zh: "繁体中文", en: "英语" };
const WORDS = { 内用: "在店里吃", 外带: "打包带走" };      // 模型會誤解的台灣說法，翻譯前先換掉；可以自己加（用簡體字）

const engine = () => new Wllama({ default: new URL("./vendor/wllama.wasm", import.meta.url).href }, { suppressNativeLog: true, logger: LoggerWithoutDebug });

/** 模型是否已經下載完。 */
export async function stored() {
  const models = await engine().modelManager.getModels().catch(() => []);
  return models.some((model) => model.url === MODEL);
}

/** 舊的 Intel 內建顯示卡比處理器還慢，不使用。 */
async function graphics() {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter || !WebAssembly.Suspending) return false;
  return !(adapter.info?.vendor === "intel" && /^gen-/.test(adapter.info.architecture));
}

export class Translator {
  /** 下載（只需一次）並啟動模型；onProgress(已下載的位元組數)，下載完是 null。 */
  static async open(signal, onProgress) {
    const model = await engine().modelManager.getModelOrDownload({ url: MODEL }, { signal, progressCallback: ({ loaded }) => onProgress(loaded) });
    onProgress(null);
    for (const gpu of await graphics() ? [true, false] : [false]) {
      signal.throwIfAborted();
      const translator = new Translator();
      translator.gpu = gpu;
      translator.wllama = engine();
      try {
        const cores = navigator.hardwareConcurrency || 4;
        await translator.wllama.loadModel(model, { n_ctx: 2048, n_parallel: 2, n_threads: gpu ? 2 : Math.max(1, Math.min(6, cores >> 1)), ...(gpu ? {} : { n_gpu_layers: 0 }) });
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

  async ask(text, to, signal) {
    if (to === "en") for (const [word, known] of Object.entries(WORDS)) text = text.replaceAll(word, known);
    const { choices } = await this.wllama.createChatCompletion({
      messages: [{ role: "user", content: `将以下文本翻译为${TARGETS[to]}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}` }],
      temperature: 0, repeat_penalty: 1.05, max_tokens: 400, cache_prompt: true,
      id_slot: to === "zh" ? 0 : 1,          // 兩個方向各記住自己的提示詞，不必每次重算
      abortSignal: signal,
    });
    return choices[0].message.content.trim();
  }

  close() { this.wllama.exit().catch(() => {}); }
}
