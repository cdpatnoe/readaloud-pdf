// Dedicated ES Module Web Worker for Offline Neural TTS (Piper VITS + ONNX Runtime Web)
// Keeps the ONNX InferenceSession and compiled Piper phonemizer WASM/data warm in memory
// off the main thread so sentence synthesis runs in ~150-300ms instead of rebuilding per sentence.

const VITS_WEB_ESM_URL = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web@1.0.3/+esm';
const PIPER_MODULE_URL = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web@1.0.3/dist/piper-DeOu3H9E.js/+esm';
const ORT_ESM_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/+esm';

const CUSTOM_PIPER_VOICES = {
  'en_IN-spicor-medium':
    '../../../../navgurukul-ai-labs/text-to-speech-en-IN-piper/resolve/main/en_IN-dataset=spicor-english-base=ljspeech-epochs=1089.onnx'
};

let vitsMetaPromise = null;
let ortModulePromise = null;
let piperFactoryPromise = null;
let piperAssetsPromise = null;

// Active persistent ONNX inference session (reused across all sentences for the same voice!)
let activeSession = null; // { voiceId, session, config }
let activeSessionPromise = null;
let activeSessionVoiceId = null;

// Serialize worker operations so only one ONNX run / session switch happens at a time
let workerQueue = Promise.resolve();

function postProgress(id, stage, detail, pct) {
  self.postMessage({
    type: 'progress',
    id,
    stage,
    detail: detail || '',
    pct: typeof pct === 'number' ? pct : null
  });
}

async function getVitsMeta() {
  if (!vitsMetaPromise) {
    vitsMetaPromise = import(VITS_WEB_ESM_URL)
      .then((mod) => {
        const pathMap = { ...(mod.PATH_MAP || {}), ...CUSTOM_PIPER_VOICES };
        return {
          HF_BASE: mod.HF_BASE,
          ONNX_BASE: mod.ONNX_BASE,
          WASM_BASE: mod.WASM_BASE,
          PATH_MAP: pathMap
        };
      })
      .catch((err) => {
        vitsMetaPromise = null;
        throw err;
      });
  }
  return vitsMetaPromise;
}

async function getOrtModule() {
  if (!ortModulePromise) {
    ortModulePromise = Promise.all([import(ORT_ESM_URL), getVitsMeta()])
      .then(([ortMod, meta]) => {
        const ort = ortMod.default && ortMod.default.InferenceSession ? ortMod.default : ortMod;
        ort.env.allowLocalModels = false;
        ort.env.wasm.wasmPaths = meta.ONNX_BASE;
        ort.env.wasm.simd = true;
        // We are already inside a dedicated Web Worker; disable ORT's nested proxy worker.
        ort.env.wasm.proxy = false;
        // Only enable multi-threaded WASM when Cross-Origin Isolation (SharedArrayBuffer) is active.
        ort.env.wasm.numThreads = self.crossOriginIsolated
          ? Math.min(4, Math.max(1, navigator.hardwareConcurrency || 2))
          : 1;
        return ort;
      })
      .catch((err) => {
        ortModulePromise = null;
        throw err;
      });
  }
  return ortModulePromise;
}

async function getPiperFactory() {
  if (!piperFactoryPromise) {
    piperFactoryPromise = import(PIPER_MODULE_URL)
      .then((mod) => mod.createPiperPhonemize)
      .catch((err) => {
        piperFactoryPromise = null;
        throw err;
      });
  }
  return piperFactoryPromise;
}

// Fetch and pre-compile piper_phonemize.wasm + espeak-ng data package ONCE per worker lifetime.
async function getPiperAssets() {
  if (!piperAssetsPromise) {
    piperAssetsPromise = (async () => {
      const meta = await getVitsMeta();
      const wasmUrl = `${meta.WASM_BASE}.wasm`;
      const dataUrl = `${meta.WASM_BASE}.data`;

      const [wasmRes, dataRes] = await Promise.all([fetch(wasmUrl), fetch(dataUrl)]);
      if (!wasmRes.ok) throw new Error(`Failed to fetch phonemizer WASM (${wasmRes.status})`);
      if (!dataRes.ok) throw new Error(`Failed to fetch phonemizer data (${dataRes.status})`);

      const [wasmBytes, dataBuffer] = await Promise.all([
        wasmRes.arrayBuffer(),
        dataRes.arrayBuffer()
      ]);

      let wasmModule = null;
      try {
        wasmModule = await WebAssembly.compile(wasmBytes);
      } catch (_) {
        wasmModule = null;
      }

      return {
        wasmUrl,
        dataUrl,
        wasmBytes: new Uint8Array(wasmBytes),
        wasmModule,
        dataBuffer
      };
    })().catch((err) => {
      piperAssetsPromise = null;
      throw err;
    });
  }
  return piperAssetsPromise;
}

// --- OPFS helpers (100% compatible with existing vits-web 'piper/' directory) ---
async function getPiperOpfsDir(create = false) {
  if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle('piper', { create });
  } catch (_) {
    return null;
  }
}

async function readOpfsFile(filename) {
  try {
    const dir = await getPiperOpfsDir(false);
    if (!dir) return null;
    const handle = await dir.getFileHandle(filename);
    return await handle.getFile();
  } catch (_) {
    return null;
  }
}

async function writeOpfsFile(filename, blobOrBuffer) {
  try {
    const dir = await getPiperOpfsDir(true);
    if (!dir) return;
    const handle = await dir.getFileHandle(filename, { create: true });
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      await writable.write(blobOrBuffer);
      await writable.close();
    } else if (typeof handle.createSyncAccessHandle === 'function') {
      const access = await handle.createSyncAccessHandle();
      try {
        const bytes =
          blobOrBuffer instanceof Uint8Array
            ? blobOrBuffer
            : new Uint8Array(
                blobOrBuffer instanceof ArrayBuffer
                  ? blobOrBuffer
                  : await blobOrBuffer.arrayBuffer()
              );
        access.truncate(0);
        access.write(bytes, { at: 0 });
        access.flush();
      } finally {
        access.close();
      }
    }
  } catch (_) {
    // Non-fatal: voice still runs from memory if OPFS write is restricted
  }
}

async function isVoiceCachedInOpfs(voiceId) {
  const meta = await getVitsMeta();
  const relPath = meta.PATH_MAP[voiceId];
  if (!relPath) return false;
  const onnxName = relPath.split('/').pop();
  const jsonName = onnxName + '.json';
  const [onnxFile, jsonFile] = await Promise.all([readOpfsFile(onnxName), readOpfsFile(jsonName)]);
  return Boolean(onnxFile && onnxFile.size > 100000 && jsonFile && jsonFile.size > 100);
}

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Voice download failed (HTTP ${res.status})`);
  }
  const total = Number(res.headers.get('Content-Length') || 0);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (onProgress) onProgress(buf.byteLength, buf.byteLength);
    return new Uint8Array(buf);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastReportedPct = -1;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (onProgress && total > 0) {
      const pct = Math.min(100, Math.round((loaded * 100) / total));
      if (pct !== lastReportedPct) {
        lastReportedPct = pct;
        onProgress(loaded, total);
      }
    }
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function loadOrDownloadVoiceFiles(voiceId, allowDownload, reqId) {
  const meta = await getVitsMeta();
  const relPath = meta.PATH_MAP[voiceId];
  if (!relPath) {
    throw new Error(`Unknown offline voice: ${voiceId}`);
  }
  const onnxUrl = `${meta.HF_BASE}/${relPath}`;
  const jsonUrl = `${onnxUrl}.json`;
  const onnxName = relPath.split('/').pop();
  const jsonName = onnxName + '.json';

  let [onnxFile, jsonFile] = await Promise.all([readOpfsFile(onnxName), readOpfsFile(jsonName)]);
  const hasValidOnnx = Boolean(onnxFile && onnxFile.size > 100000);
  const hasValidJson = Boolean(jsonFile && jsonFile.size > 100);

  if ((!hasValidOnnx || !hasValidJson) && !allowDownload) {
    return null;
  }

  let jsonText;
  if (hasValidJson) {
    jsonText = await jsonFile.text();
  } else {
    const jsonBytes = await fetchWithProgress(jsonUrl, null);
    jsonText = new TextDecoder('utf-8').decode(jsonBytes);
    await writeOpfsFile(jsonName, jsonBytes);
  }

  let onnxBytes;
  if (hasValidOnnx) {
    onnxBytes = new Uint8Array(await onnxFile.arrayBuffer());
  } else {
    postProgress(reqId, 'downloading', 'Downloading offline voice… 0%', 0);
    onnxBytes = await fetchWithProgress(onnxUrl, (loaded, total) => {
      const pct = total > 0 ? Math.min(100, Math.round((loaded * 100) / total)) : 0;
      postProgress(reqId, 'downloading', `Downloading offline voice… ${pct}%`, pct);
    });
    await writeOpfsFile(onnxName, onnxBytes);
  }

  return {
    config: JSON.parse(jsonText),
    onnxBytes
  };
}

async function ensureVoiceSession(voiceId, allowDownload, reqId) {
  if (activeSession && activeSession.voiceId === voiceId) {
    return activeSession;
  }

  if (activeSessionPromise && activeSessionVoiceId === voiceId) {
    return activeSessionPromise;
  }

  activeSessionVoiceId = voiceId;
  activeSessionPromise = (async () => {
    // Release previous voice's ONNX session before loading a new voice to avoid WASM OOM
    if (activeSession && activeSession.voiceId !== voiceId) {
      const old = activeSession;
      activeSession = null;
      try {
        if (old.session && typeof old.session.release === 'function') {
          await old.session.release();
        }
      } catch (_) {}
    }

    postProgress(reqId, 'engine', 'Loading AI voice engine…', null);

    // Load runtime, phonemizer WASM/data, and voice weights in parallel!
    const [ort, , , files] = await Promise.all([
      getOrtModule(),
      getPiperFactory(),
      getPiperAssets(),
      loadOrDownloadVoiceFiles(voiceId, allowDownload, reqId)
    ]);

    if (!files) {
      return null;
    }

    postProgress(reqId, 'model', 'Warming up AI voice model…', null);

    const session = await ort.InferenceSession.create(files.onnxBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    // Release raw ONNX byte buffer promptly so mobile WASM/JS heap stays lean
    files.onnxBytes = null;

    activeSession = {
      voiceId,
      session,
      config: files.config
    };
    return activeSession;
  })().finally(() => {
    activeSessionPromise = null;
    activeSessionVoiceId = null;
  });

  return activeSessionPromise;
}

// Fast phonemization using pre-compiled WebAssembly.Module + cached in-memory espeak-ng data buffer
async function phonemizeText(text, espeakVoice) {
  const [createPiperPhonemize, assets] = await Promise.all([getPiperFactory(), getPiperAssets()]);
  const sanitized = String(text || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized) return [];
  const inputJson = JSON.stringify([{ text: sanitized }]);

  return new Promise((resolve, reject) => {
    let settled = false;
    const stderrLines = [];
    const finish = (err, ids) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(ids);
    };

    const opts = {
      print: (line) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed && Array.isArray(parsed.phoneme_ids)) {
            const validIds = parsed.phoneme_ids.filter((n) => Number.isFinite(n));
            finish(null, validIds);
          }
        } catch (_) {}
      },
      printErr: (line) => {
        if (line && String(line).trim()) {
          stderrLines.push(String(line).trim());
        }
      },
      locateFile: (path) => {
        if (path.endsWith('.wasm')) return assets.wasmUrl;
        if (path.endsWith('.data')) return assets.dataUrl;
        return path;
      },
      getPreloadedPackage: () => assets.dataBuffer
    };

    if (assets.wasmModule) {
      opts.instantiateWasm = (imports, receiveInstance) => {
        WebAssembly.instantiate(assets.wasmModule, imports).then(
          (instance) => receiveInstance(instance, assets.wasmModule),
          (err) => finish(err)
        );
        return {};
      };
    } else {
      opts.wasmBinary = assets.wasmBytes;
    }

    createPiperPhonemize(opts)
      .then((instance) => {
        try {
          instance.callMain([
            '-l',
            espeakVoice,
            '--input',
            inputJson,
            '--espeak_data',
            '/espeak-ng-data'
          ]);
          if (!settled) {
            if (stderrLines.length > 0) {
              finish(new Error(stderrLines.join(' | ').slice(0, 200)));
            } else {
              finish(null, []);
            }
          }
        } catch (err) {
          finish(err);
        }
      })
      .catch((err) => finish(err));
  });
}

// Convert Float32 ONNX waveform directly to silence-trimmed 16-bit PCM Int16Array
// (skips the wasted WAV encode -> Blob -> ArrayBuffer -> WAV decode round-trip)
function float32ToTrimmedInt16Pcm(floatSamples, sampleRate) {
  const numSamples = floatSamples.length;
  if (numSamples === 0) {
    return new Int16Array(0);
  }

  const rawSamples = new Int16Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    const s = floatSamples[i];
    rawSamples[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : (s * 32768) | 0;
  }

  // Frame-based adaptive RMS energy trimming (10ms frames)
  const frameSize = Math.max(1, Math.round(sampleRate * 0.01));
  const numFrames = Math.ceil(numSamples / frameSize);
  const frameRms = new Float32Array(numFrames);
  let peakRms = 0;

  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSize;
    const end = Math.min(numSamples, start + frameSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = rawSamples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    frameRms[f] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms < 200) {
    return new Int16Array(0);
  }

  const speechThreshold = Math.max(400, peakRms * 0.045);
  let firstFrame = 0;
  while (firstFrame < numFrames && frameRms[firstFrame] < speechThreshold) firstFrame++;
  if (firstFrame >= numFrames) {
    return new Int16Array(0);
  }

  let lastFrame = numFrames - 1;
  while (lastFrame > firstFrame && frameRms[lastFrame] < speechThreshold) lastFrame--;

  // Keep 10ms lead and 20ms tail so final consonants are preserved without dead air
  const startSample = Math.max(0, (firstFrame - 1) * frameSize);
  const endSample = Math.min(numSamples, (lastFrame + 3) * frameSize);
  const trimmed = new Int16Array(endSample - startSample);
  trimmed.set(rawSamples.subarray(startSample, endSample));

  // Tiny 5ms linear fade-in/out prevents splice clicks between stitched sentences
  const fadeSamples = Math.min(Math.round(sampleRate * 0.005), Math.floor(trimmed.length / 4));
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    trimmed[i] = Math.round(trimmed[i] * gain);
    trimmed[trimmed.length - 1 - i] = Math.round(trimmed[trimmed.length - 1 - i] * gain);
  }

  return trimmed;
}

async function handleSynthesize(msg) {
  const { id, text, voiceId, allowDownload = true } = msg;
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    const empty = new Int16Array(0);
    self.postMessage(
      { type: 'result', id, sampleRate: 22050, pcmBuffer: empty.buffer },
      [empty.buffer]
    );
    return;
  }

  const ort = await getOrtModule();
  const state = await ensureVoiceSession(voiceId, allowDownload, id);
  if (!state) {
    throw new Error('Voice not downloaded yet');
  }

  postProgress(id, 'synthesizing', 'Generating audio…', null);

  const { session, config } = state;
  const espeakVoice = (config.espeak && config.espeak.voice) || 'en-us';
  const phonemeIds = await phonemizeText(cleanText, espeakVoice);

  if (!phonemeIds || phonemeIds.length === 0) {
    const empty = new Int16Array(0);
    const sampleRate = (config.audio && config.audio.sample_rate) || 22050;
    self.postMessage(
      { type: 'result', id, sampleRate, pcmBuffer: empty.buffer },
      [empty.buffer]
    );
    return;
  }

  const sampleRate = (config.audio && config.audio.sample_rate) || 22050;
  const noiseScale = (config.inference && config.inference.noise_scale) ?? 0.667;
  const lengthScale = (config.inference && config.inference.length_scale) ?? 1.0;
  const noiseW = (config.inference && config.inference.noise_w) ?? 0.8;

  const inputIds = BigInt64Array.from(phonemeIds, (v) => BigInt(v));
  const inputLengths = BigInt64Array.from([BigInt(phonemeIds.length)]);
  const scales = Float32Array.from([noiseScale, lengthScale, noiseW]);

  const feeds = {
    input: new ort.Tensor('int64', inputIds, [1, phonemeIds.length]),
    input_lengths: new ort.Tensor('int64', inputLengths, [1]),
    scales: new ort.Tensor('float32', scales, [3])
  };

  if (config.speaker_id_map && Object.keys(config.speaker_id_map).length > 0) {
    feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
  }

  const results = await session.run(feeds);
  const outputTensor = results.output || results[Object.keys(results)[0]];
  const trimmedPcm = float32ToTrimmedInt16Pcm(outputTensor.data, sampleRate);

  // Release ONNX tensors promptly to keep mobile WASM memory low
  for (const tensor of Object.values(results)) {
    if (tensor && typeof tensor.dispose === 'function') {
      try { tensor.dispose(); } catch (_) {}
    }
  }
  for (const tensor of Object.values(feeds)) {
    if (tensor && typeof tensor.dispose === 'function') {
      try { tensor.dispose(); } catch (_) {}
    }
  }

  self.postMessage(
    {
      type: 'result',
      id,
      sampleRate,
      pcmBuffer: trimmedPcm.buffer
    },
    [trimmedPcm.buffer]
  );
}

async function handleWarmup(msg) {
  const { id, voiceId, allowDownload = false } = msg;
  const state = await ensureVoiceSession(voiceId, allowDownload, id);
  self.postMessage({
    type: 'result',
    id,
    warmed: Boolean(state),
    voiceId
  });
}

async function handleDownload(msg) {
  const { id, voiceId } = msg;
  await loadOrDownloadVoiceFiles(voiceId, true, id);
  // Warm up the newly downloaded voice right away so the first Read tap is instant!
  await ensureVoiceSession(voiceId, false, id);
  self.postMessage({
    type: 'result',
    id,
    downloaded: true,
    voiceId
  });
}

async function handleCheckCached(msg) {
  const { id, voiceId } = msg;
  const cached = await isVoiceCachedInOpfs(voiceId);
  self.postMessage({
    type: 'result',
    id,
    cached,
    voiceId
  });
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;

  // Lightweight OPFS existence check can run immediately without waiting behind synthesis
  if (msg.type === 'checkCached') {
    handleCheckCached(msg).catch((err) => {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: err && err.message ? err.message : String(err)
      });
    });
    return;
  }

  workerQueue = workerQueue
    .then(async () => {
      if (msg.type === 'warmup') {
        await handleWarmup(msg);
      } else if (msg.type === 'download') {
        await handleDownload(msg);
      } else if (msg.type === 'synthesize') {
        await handleSynthesize(msg);
      }
    })
    .catch((err) => {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: err && err.message ? err.message : String(err)
      });
    });
});
