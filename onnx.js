// 模型下載（存進瀏覽器，下次不必重新下載）與 ONNX Runtime 的共用設定。
import * as ort from "./vendor/ort.wasm.min.mjs";

export { ort };
ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.logLevel = "error";

// ONNX Runtime 每個模型都預訂 4 GB，實際只用幾百 MB；iPhone 會因此拒絕，所以把上限改成 1 GB
const { Memory } = WebAssembly, LIMIT = 16384;
WebAssembly.Memory = function (options) { return new Memory(options.maximum > LIMIT ? { ...options, maximum: LIMIT } : options); };
WebAssembly.Memory.prototype = Memory.prototype;

export const IPHONE = /iPhone|iPad/.test(globalThis.navigator?.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

const CACHE = "pocket-models-1";     // 模型檔有變更時改這個名稱
const at = (name) => new URL(`./models/${name}`, import.meta.url).href;

/** GitHub 單一檔案上限 100 MB，語音辨識模型因此分成三份。 */
export const PARTS = { "asr.onnx": ["asr.onnx.0", "asr.onnx.1", "asr.onnx.2"] };
export const GROUPS = {
  speech: { files: ["main.onnx", "flow.onnx", "encoder.onnx", "embedding.f16", "bos.f32", "config.json", "vocab.tsv", "decoder.onnx"], bytes: 214_352_616 },
  ears: { files: ["asr.onnx", "asr.json", "asr_tokens.txt", "vad.onnx"], bytes: 240_807_108 },
  speaker: { files: ["speaker.onnx"], bytes: 28_281_165 },
  english: { files: ["en.main.onnx", "en.flow.onnx", "en.encoder.onnx", "en.embedding.f16", "en.bos.f32", "en.config.json", "en.vocab.tsv", "decoder.onnx",
    "en.voice.anna.f16", "en.voice.vera.f16", "en.voice.charles.f16", "en.voice.michael.f16"], bytes: 217_723_336 },
  japanese: { files: ["ja.main.onnx", "ja.flow.onnx", "ja.encoder.onnx", "ja.embedding.f16", "ja.bos.f32", "ja.config.json", "ja.vocab.tsv", "ja.decoder.onnx"], bytes: 203_707_976 },
};

/** 公開的網站沒有模仿聲音唸英文用的編碼器，英文只能用內建聲音。 */
export function withoutEnglishCloning() {
  GROUPS.english.files = GROUPS.english.files.filter((name) => name !== "en.encoder.onnx");
  GROUPS.english.bytes -= 39_184_302;
}

export async function cached(group) {
  const cache = await globalThis.caches?.open(CACHE);
  if (!cache) return false;
  const names = GROUPS[group].files.flatMap((name) => PARTS[name] ?? [name]);
  return (await Promise.all(names.map((name) => cache.match(at(name))))).every(Boolean);
}

/** 刪掉瀏覽器裡不再使用的舊翻譯模型。 */
export async function tidy() {
  const cache = await globalThis.caches?.open(CACHE);
  for (const request of await cache?.keys() ?? []) if (/\/models\/(zhen|enzh)\./.test(request.url)) await cache.delete(request);
}

/** 讀取檔案，每收到一塊就呼叫 onBytes(位元組數)。 */
export async function read(name, onBytes = () => {}) {
  const cache = await globalThis.caches?.open(CACHE);
  const blobs = [];      // 內容由瀏覽器保管，最後才放進記憶體，不會同時有兩份
  for (const part of PARTS[name] ?? [name]) {
    const url = at(part), hit = await cache?.match(url);
    if (hit) {
      const blob = await hit.blob();
      blobs.push(blob);
      onBytes(blob.size);
      continue;
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`下載 ${part} 失敗（${response.status}）`);
    const reader = response.body.getReader();
    let received = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
      onBytes(value.length);
    }
    // 空間不足等原因存不進去時仍可使用，只是下次要重新下載
    const blob = new Blob(received);
    received = null;
    await cache?.put(url, new Response(blob)).catch(() => {});
    blobs.push(blob);
  }
  const all = new Uint8Array(blobs.reduce((n, blob) => n + blob.size, 0));
  let offset = 0;
  for (const blob of blobs) {
    const reader = blob.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      all.set(value, offset);
      offset += value.length;
    }
  }
  return all;
}

export const readText = async (name, onBytes) => new TextDecoder().decode(await read(name, onBytes));

/**
 * 把模型檔（protobuf 格式）的權重改標成「在外部檔案的第幾個位元組」，傳回剩下的結構。
 * 直接載入整個檔案時，權重會先複製兩三份，用掉的記憶體不會還回來；這樣只留一份。
 */
function outline(bytes) {
  const text = new TextEncoder();
  const number = (value) => {
    const out = [];
    for (; value > 127; value = Math.floor(value / 128)) out.push((value % 128) | 128);
    return [...out, value];
  };
  const field = (id, parts) => [Uint8Array.from([...number(id * 8 + 2), ...number(parts.reduce((n, part) => n + part.length, 0))]), ...parts];
  /** 逐一處理 from 到 to 的欄位；change(編號, 內容起點, 終點) 傳回新的內容，或 undefined 表示照舊。 */
  const rewrite = (from, to, change) => {
    const out = [];
    let at = from;
    const next = () => {
      let value = 0, scale = 1, byte;
      do {
        byte = bytes[at++];
        value += (byte & 127) * scale;
        scale *= 128;
      } while (byte & 128);
      return value;
    };
    while (at < to) {
      const begin = at, tag = next(), kind = tag % 8;
      let changed;
      if (kind === 0) next();
      else if (kind === 1) at += 8;
      else if (kind === 5) at += 4;
      else if (kind === 2) {
        const size = next(), start = at;
        at += size;
        changed = change(Math.floor(tag / 8), start, at);
      } else throw new Error("模型檔案的內容不對");
      out.push(...changed ?? [bytes.subarray(begin, at)]);
    }
    if (at !== to) throw new Error("模型檔案的內容不對");
    return out;
  };
  const entry = (key, value) => field(13, [...field(1, [text.encode(key)]), ...field(2, [text.encode(String(value))])]);
  const tensorAt = (from, to) => {
    let moved = false;
    const parts = rewrite(from, to, (id, start, end) => {
      if (id !== 9 || end - start < 1024) return undefined;          // 9 是權重
      moved = true;
      return [...entry("location", "weights"), ...entry("offset", start), ...entry("length", end - start)];
    });
    return moved ? [...parts, Uint8Array.of(14 * 8, 1)] : parts;      // 14 是「內容在外部」，要放最後才會蓋過原本的值
  };
  const graphAt = (from, to) => rewrite(from, to, (id, start, end) => id === 5 ? field(5, tensorAt(start, end)) : undefined);
  const parts = rewrite(0, bytes.length, (id, start, end) => id === 7 ? field(7, graphAt(start, end)) : undefined);
  const all = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}

export async function session(name, threads, onBytes) {
  ort.env.wasm.numThreads = threads;
  const bytes = await read(name, onBytes);
  try {
    return await ort.InferenceSession.create(outline(bytes), {
      executionProviders: ["wasm"], graphOptimizationLevel: "all", externalData: [{ path: "weights", data: bytes }],
      extra: { session: { intra_op: { allow_spinning: "0" } } },     // 等待時不要空轉，否則幾個模型會互相搶 CPU
    });
  } finally {
    bytes.buffer.transfer?.(0);        // 立刻還給系統，不等瀏覽器自己整理
  }
}

export const tensor = (values, shape) => new ort.Tensor("float32", values, shape);
export const zeros = (shape) => tensor(new Float32Array(shape.reduce((a, b) => a * b, 1)), shape);

/** 各執行緒共用的時鐘（毫秒）。 */
export const clock = () => performance.timeOrigin + performance.now();

/** 在 Worker 內依序處理要求：handlers[type](data, reply)；reply 送出途中的資料。 */
export function serve(handlers, urgent = {}) {
  let chain = Promise.resolve();
  self.onmessage = ({ data }) => {
    if (urgent[data.type]) return urgent[data.type](data);
    chain = chain.then(async () => {
      const send = (part) => postMessage({ id: data.id, part });
      try {
        postMessage({ id: data.id, done: true, result: await handlers[data.type](data, send) });
      } catch (error) {
        postMessage({ id: data.id, done: true, error: String(error?.message ?? error) });
      }
    });
  };
}

/** 呼叫 serve 的另一端。 */
export class Remote {
  constructor(file) {
    this.worker = new Worker(new URL(file, import.meta.url), { type: "module" });
    this.calls = new Map();
    this.next = 0;
    this.worker.onmessage = ({ data }) => {
      const call = this.calls.get(data.id);
      if (!call) return;
      if (!data.done) return call.onPart?.(data.part);
      this.calls.delete(data.id);
      if (data.error) call.reject(Object.assign(new Error(data.error), { worker: true }));
      else call.resolve(data.result);
    };
    this.worker.onerror = (event) => {
      const error = Object.assign(new Error(event.message || `無法啟動 ${file}`), { worker: true });
      for (const call of this.calls.values()) call.reject(error);
      this.calls.clear();
    };
  }

  call(type, data = {}, onPart) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      this.calls.set(id, { resolve, reject, onPart });
      this.worker.postMessage({ id, type, ...data });
    });
  }

  tell(type, data = {}) { this.worker.postMessage({ type, ...data }); }

  close() {
    this.worker.terminate();
    for (const call of this.calls.values()) call.reject(new Error("已停止"));
    this.calls.clear();
  }
}
