import { LESSONS } from "./lessons.js";
import { judge, spokenOutcome } from "./check.js";

const SPEEDS = [
  { id: "slow", label: "慢", rate: 0.72 },
  { id: "normal", label: "正常", rate: 0.9 },
  { id: "fast", label: "稍快", rate: 1.05 },
];
const STORE_KEY = "jp-nc-simple-v1";
const VERDICT = {
  good: "说得对。",
  close: "差不多。看一下标准回答。",
  try: "没关系。听一遍标准回答，再记一下。",
  "audio-only": "录音留下了。",
};

const root = document.querySelector("#root");
const state = {
  view: "home",
  lessonId: LESSONS[0].id,
  step: "listen",
  line: 0,
  q: 0,
  phase: "answer",
  draft: "",
  verdict: "",
  speed: "normal",
  loop: false,
  playing: false,
  listening: false,
  heardText: "",
  recordingUrl: "",
  hasRecording: false,
  micNote: "",
  voiceNote: "",
  done: {},
  last: null,
  installOpen: true,
  offline: false,
};

let seq = 0;
let keepAlive = 0;
let aliveUtter = null;
let cachedVoice = undefined;
let rec = null;
let micGen = 0;
let micStream = null;
let recorder = null;
let recordChunks = [];
let audioContext = null;
let silenceTimer = 0;
let maxTimer = 0;
let heardSpeech = false;
let recognitionRestarts = 0;
let finishing = false;
let expectResult = false;
let resultShown = false;
let deferredInstall = null;

function lesson() {
  return LESSONS.find((item) => item.id === state.lessonId) || LESSONS[0];
}

function rate() {
  return SPEEDS.find((item) => item.id === state.speed)?.rate ?? 0.9;
}

function sayOf(jp, reading) {
  return (reading || jp || "").trim();
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function readingHtml(jp, reading) {
  if (!reading || reading.replace(/\s/g, "") === jp.replace(/\s/g, "")) return "";
  return `<span class="reading" lang="ja">${esc(reading)}</span>`;
}

function load() {
  let data = null;
  try {
    data = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
  } catch {
    data = null;
  }
  if (data && typeof data === "object") {
    if (SPEEDS.some((item) => item.id === data.speed)) state.speed = data.speed;
    if (data.done && typeof data.done === "object") state.done = data.done;
    if (data.last && data.last.id) state.last = data.last;
    state.installOpen = !data.installHidden;
  } else {
    try {
      const old = localStorage.getItem("jp-nc-speech-speed");
      if (old === "0.6") state.speed = "slow";
      else if (old === "1") state.speed = "fast";
    } catch {
      /* ignore */
    }
  }
  state.offline = navigator.onLine === false;
}

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      speed: state.speed,
      done: state.done,
      last: state.last,
      installHidden: !state.installOpen,
    }));
  } catch {
    /* private mode */
  }
}

function remember() {
  state.last = { id: state.lessonId, step: state.step, q: state.q };
  save();
}

function standalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}

function canSpeak() {
  return typeof speechSynthesis !== "undefined" && typeof SpeechSynthesisUtterance !== "undefined";
}

function currentVoice() {
  if (!canSpeak()) return null;
  const list = speechSynthesis.getVoices();
  if (!list.length) return cachedVoice || null;
  cachedVoice = list.find((voice) => (voice.lang || "").toLowerCase().replace("_", "-") === "ja-jp")
    || list.find((voice) => (voice.lang || "").toLowerCase().startsWith("ja"))
    || null;
  return cachedVoice;
}

function stopAudio() {
  seq += 1;
  if (keepAlive) clearInterval(keepAlive);
  keepAlive = 0;
  try {
    if (typeof speechSynthesis !== "undefined" && (speechSynthesis.speaking || speechSynthesis.pending)) {
      speechSynthesis.cancel();
    }
  } catch { /* ignore */ }
}

function haltMic() {
  expectResult = false;
  finishing = true;
  micGen += 1;
  state.listening = false;
  clearInterval(silenceTimer);
  clearTimeout(maxTimer);
  silenceTimer = 0;
  maxTimer = 0;
  const current = rec;
  rec = null;
  try { current && current.abort(); } catch { /* ignore */ }
  try {
    if (recorder && recorder.state !== "inactive") recorder.stop();
  } catch { /* ignore */ }
  recorder = null;
  recordChunks = [];
  stopMicStream();
  closeAudioContext();
}

function stopPlayback() {
  state.playing = false;
  stopAudio();
  haltMic();
}

function speakLines(texts, hooks = {}) {
  if (state.listening) return;
  stopAudio();
  const session = seq;
  if (!canSpeak()) {
    state.voiceNote = "这台设备不能朗读。请看着字学。";
    hooks.onDone?.(true);
    return;
  }
  const voices = speechSynthesis.getVoices();
  if (voices.length && !currentVoice()) {
    state.voiceNote = "没找到日语语音。iPhone 可到「设置 → 辅助功能 → 朗读内容 → 语音」下载日语。文字还可以看。";
  }
  keepAlive = setInterval(() => {
    if (session !== seq) return;
    try {
      if (speechSynthesis.speaking && !speechSynthesis.paused) {
        speechSynthesis.pause();
        speechSynthesis.resume();
      }
    } catch { /* ignore */ }
  }, 12000);

  const step = (index) => {
    if (session !== seq) return;
    if (index >= texts.length) {
      clearInterval(keepAlive);
      hooks.onDone?.(false);
      return;
    }
    hooks.onItem?.(index);
    const utter = new SpeechSynthesisUtterance(texts[index]);
    aliveUtter = utter;
    utter.lang = "ja-JP";
    utter.rate = rate();
    const voice = currentVoice();
    if (voice) utter.voice = voice;
    utter.onend = () => {
      if (session !== seq) return;
      window.setTimeout(() => step(index + 1), 50);
    };
    utter.onerror = (event) => {
      if (session !== seq) return;
      const code = event.error || "";
      if (code === "interrupted" || code === "canceled" || code === "cancelled") return;
      clearInterval(keepAlive);
      state.voiceNote = "没有读出来。请再点一次。";
      hooks.onDone?.(true);
    };
    try {
      speechSynthesis.speak(utter);
    } catch {
      clearInterval(keepAlive);
      state.voiceNote = "没有读出来。请再点一次。";
      hooks.onDone?.(true);
    }
  };
  step(0);
}

function highlightLine() {
  document.querySelectorAll(".line").forEach((el, index) => {
    el.classList.toggle("now", index === state.line);
  });
  const label = document.getElementById("play-state");
  if (label) label.textContent = state.playing ? `正在听第 ${state.line + 1} 句` : "点「播放全部」，或点其中一句。";
  const button = document.getElementById("play-all");
  if (button) button.textContent = state.playing ? "停止" : "播放全部";
  document.querySelector(".line.now")?.scrollIntoView({ block: "nearest" });
}

function playAllFrom(start) {
  const lines = lesson().lines;
  if (!lines.length) return;
  const begin = Math.max(0, Math.min(start, lines.length - 1));
  state.line = begin;
  state.playing = "all";
  state.voiceNote = "";
  const texts = lines.slice(begin).map((line) => sayOf(line.jp, line.reading));
  render();
  speakLines(texts, {
    onItem(index) {
      state.line = begin + index;
      highlightLine();
    },
    onDone(failed) {
      if (state.playing !== "all") return;
      if (!failed && state.loop && state.view === "study" && state.step === "listen") {
        playAllFrom(0);
        return;
      }
      state.playing = false;
      render();
    },
  });
}

function playIndex(index) {
  const lines = lesson().lines;
  const total = lines.length;
  if (!total) return;
  let next = index;
  if (next < 0) next = 0;
  if (next >= total) next = state.loop ? 0 : total - 1;
  state.line = next;
  state.playing = "one";
  state.voiceNote = "";
  render();
  speakLines([sayOf(lines[next].jp, lines[next].reading)], {
    onDone() {
      if (state.playing !== "one") return;
      state.playing = false;
      render();
    },
  });
}

function micMessage(code) {
  if (code === "not-allowed" || code === "service-not-allowed") {
    return "麦克风被关掉了。请到 iPhone「设置 → Safari → 麦克风」里允许。也可以直接在下面打字。";
  }
  if (code === "no-speech") return "没有听到声音。请再说一次，或直接打字。";
  if (code === "network") return "语音识别需要联网。这题可以打字回答。";
  if (code === "language-not-supported") return "这台手机暂时不能识别日语。请直接打字。";
  return "这次没识别出来。请再说一次，或直接打字。";
}

function stopMicStream() {
  if (!micStream) return;
  micStream.getTracks().forEach((track) => {
    try { track.stop(); } catch { /* ignore */ }
  });
  micStream = null;
}

function closeAudioContext() {
  if (!audioContext) return;
  audioContext.close().catch(() => {});
  audioContext = null;
}

function dropRecording() {
  if (state.recordingUrl) {
    try { URL.revokeObjectURL(state.recordingUrl); } catch { /* ignore */ }
  }
  state.recordingUrl = "";
  state.hasRecording = false;
}

function releaseSpeaker() {
  stopAudio();
  try { speechSynthesis.cancel(); } catch { /* ignore */ }
}

function recorderMime() {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
  const types = ["audio/mp4", "audio/aac", "audio/webm;codecs=opus", "audio/webm"];
  return types.find((type) => {
    try { return MediaRecorder.isTypeSupported(type); } catch { return false; }
  }) || "";
}

function paintHeard(text) {
  state.heardText = text;
  state.draft = text;
  const node = document.getElementById("heard-text");
  if (node) node.textContent = text || "……";
}

function answerTranscript() {
  const input = document.getElementById("answer");
  const typed = input ? input.value.trim() : "";
  return (state.heardText || typed || state.draft || "").trim();
}

function micDeniedMessage(error) {
  const name = error && error.name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "麦克风被关掉了。请到 iPhone「设置 → Safari → 麦克风」里允许，然后重新点「说日语」。";
  }
  return "麦克风打不开。请再点一次「说日语」。";
}

function startSpoken() {
  if (state.listening) {
    finishSpoken();
    return;
  }
  releaseSpeaker();
  dropRecording();
  clearInterval(silenceTimer);
  clearTimeout(maxTimer);
  micGen += 1;
  const gen = micGen;
  finishing = false;
  expectResult = false;
  resultShown = false;
  heardSpeech = false;
  recognitionRestarts = 0;
  recordChunks = [];
  recorder = null;
  state.listening = true;
  state.playing = false;
  state.phase = "answer";
  state.verdict = "";
  state.heardText = "";
  state.draft = "";
  state.micNote = "";
  state.hasRecording = false;
  render();
  primeAudio();
  startRecognition(gen);
  startRecorder(gen);
}

function primeAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    if (!audioContext) audioContext = new AC();
    audioContext.resume();
  } catch { /* silence detection is optional */ }
}

function startRecognition(gen) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    state.micNote = "这部手机不能把话转成文字，但会留下录音。";
    return;
  }
  let recognition;
  try {
    recognition = new SR();
  } catch {
    state.micNote = "这部手机不能把话转成文字，但会留下录音。";
    return;
  }
  rec = recognition;
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  recognition.lang = "ja-JP";
  recognition.interimResults = true;
  recognition.continuous = !ios;
  recognition.maxAlternatives = 1;
  recognition.onresult = (event) => {
    if (gen !== micGen) return;
    let text = "";
    for (let i = 0; i < event.results.length; i += 1) text += event.results[i][0].transcript;
    text = text.trim();
    if (!text || text.length < state.heardText.length) return;
    paintHeard(text);
    if (state.phase === "result" && state.verdict === "audio-only") {
      resultShown = false;
      showSpokenResult();
    }
  };
  recognition.onerror = (event) => {
    if (gen !== micGen) return;
    const code = event.error || "";
    if (code === "aborted" || code === "no-speech" || code === "audio-capture") return;
    if (!state.heardText) state.micNote = micMessage(code);
  };
  recognition.onend = () => {
    if (gen !== micGen || rec !== recognition) return;
    if (state.listening && recognitionRestarts < 2) {
      recognitionRestarts += 1;
      try { recognition.start(); return; } catch { /* recording still continues */ }
    }
    if (rec === recognition) rec = null;
  };
  try {
    recognition.start();
  } catch {
    rec = null;
    state.micNote = "这部手机不能把话转成文字，但会留下录音。";
  }
}

function startRecorder(gen) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
    state.micNote = state.micNote || "这台手机不能录音。请再点一次「说日语」。";
    return;
  }
  const pending = navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  pending.then((stream) => {
    if (gen !== micGen) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    micStream = stream;
    const type = recorderMime();
    try {
      recorder = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
    } catch {
      try { recorder = new MediaRecorder(stream); } catch { recorder = null; }
    }
    if (!recorder) {
      state.micNote = "这台手机没能开始录音。请再点一次「说日语」。";
      return;
    }
    const blobType = recorder.mimeType || type || "audio/mp4";
    recordChunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) recordChunks.push(event.data);
    };
    recorder.onstop = () => {
      const blob = new Blob(recordChunks, { type: blobType });
      recordChunks = [];
      stopMicStream();
      closeAudioContext();
      if (expectResult && blob.size > 200) {
        if (state.recordingUrl) URL.revokeObjectURL(state.recordingUrl);
        state.recordingUrl = URL.createObjectURL(blob);
        state.hasRecording = true;
      }
      if (!expectResult) return;
      if (state.heardText) showSpokenResult();
      else setTimeout(() => { if (expectResult) showSpokenResult(); }, 450);
    };
    try {
      recorder.start();
    } catch {
      state.micNote = "这台手机没能开始录音。请再点一次「说日语」。";
      return;
    }
    watchSilence(stream, gen);
    maxTimer = setTimeout(() => {
      if (gen === micGen && state.listening) finishSpoken();
    }, 20000);
  }).catch((error) => {
    if (gen !== micGen) return;
    state.micNote = micDeniedMessage(error);
    state.listening = false;
    try { rec && rec.abort(); } catch { /* ignore */ }
    render();
  });
}

function watchSilence(stream, gen) {
  if (!audioContext) return;
  try {
    const source = audioContext.createMediaStreamSource(stream);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    let silentFor = 0;
    const started = Date.now();
    silenceTimer = setInterval(() => {
      if (gen !== micGen || !state.listening) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const sample = (data[i] - 128) / 128;
        sum += sample * sample;
      }
      const rms = Math.sqrt(sum / data.length);
      if (rms > 0.02) {
        heardSpeech = true;
        silentFor = 0;
      } else if (heardSpeech) {
        silentFor += 200;
        if (silentFor >= 1400 && Date.now() - started > 700) finishSpoken();
      } else if (Date.now() - started > 8000) {
        finishSpoken();
      }
    }, 200);
  } catch { /* she can tap 说完了 */ }
}

function finishSpoken() {
  if (finishing) return;
  finishing = true;
  expectResult = true;
  state.listening = false;
  clearInterval(silenceTimer);
  clearTimeout(maxTimer);
  silenceTimer = 0;
  maxTimer = 0;
  const active = recorder && recorder.state === "recording";
  try { if (rec) rec.stop(); } catch { /* ignore */ }
  if (active) {
    try { recorder.requestData(); } catch { /* not supported */ }
    try { recorder.stop(); return; } catch { /* show what we have */ }
  }
  micGen += 1;
  stopMicStream();
  closeAudioContext();
  showSpokenResult();
}

function showSpokenResult() {
  if (resultShown) {
    if (state.phase === "result" && state.verdict === "audio-only" && state.heardText) {
      resultShown = false;
    } else return;
  }
  resultShown = true;
  finishing = false;
  state.listening = false;
  const transcript = answerTranscript();
  state.heardText = transcript;
  state.draft = transcript;
  const outcome = spokenOutcome({ transcript, hasRecording: state.hasRecording });
  if (outcome.kind === "empty") {
    state.phase = "answer";
    state.verdict = "";
    state.micNote = "没有听到声音。请靠近手机，再点「说日语」。";
    render();
    return;
  }
  if (outcome.kind === "audio-only") {
    state.phase = "result";
    state.verdict = "audio-only";
    state.micNote = "";
    render({ scroll: "result" });
    return;
  }
  state.verdict = judge(outcome.text, lesson().questions[state.q]);
  state.phase = "result";
  state.micNote = "";
  render({ scroll: "result" });
}

function grade() {
  if (state.listening) {
    finishSpoken();
    return;
  }
  const transcript = answerTranscript();
  state.heardText = transcript;
  state.draft = transcript;
  const outcome = spokenOutcome({ transcript, hasRecording: state.hasRecording });
  if (outcome.kind === "empty") {
    state.phase = "answer";
    state.micNote = "没有听到声音。请再点「说日语」。";
    render();
    return;
  }
  resultShown = false;
  showSpokenResult();
}

function openLesson(id) {
  stopPlayback();
  state.view = "study";
  state.lessonId = id;
  state.step = "listen";
  state.line = 0;
  state.q = 0;
  state.phase = "answer";
  state.draft = "";
  state.heardText = "";
  dropRecording();
  state.verdict = "";
  state.micNote = "";
  state.voiceNote = "";
  remember();
  render({ scroll: true });
}

function continueStudy() {
  const last = state.last;
  if (!last || !LESSONS.some((item) => item.id === last.id)) {
    openLesson(LESSONS[0].id);
    return;
  }
  stopPlayback();
  state.view = "study";
  state.lessonId = last.id;
  state.step = ["listen", "words", "ask", "done"].includes(last.step) ? last.step : "listen";
  state.q = Number(last.q) || 0;
  const questions = lesson().questions;
  if (state.q < 0 || state.q >= questions.length) state.q = 0;
  state.line = 0;
  state.phase = "answer";
  state.draft = "";
  state.heardText = "";
  dropRecording();
  state.verdict = "";
  state.micNote = "";
  state.voiceNote = "";
  render({ scroll: true });
  if (state.step === "ask") speakLines([sayOf(questions[state.q].ask, questions[state.q].askReading)], {});
}

function goHome() {
  stopPlayback();
  state.view = "home";
  render({ scroll: true });
}

function nextStep() {
  stopPlayback();
  state.voiceNote = "";
  if (state.step === "listen") {
    state.step = "words";
    remember();
    render({ scroll: true });
    return;
  }
  if (state.step === "words") {
    state.step = "ask";
    state.q = 0;
    state.phase = "answer";
    state.draft = "";
    state.heardText = "";
    dropRecording();
    state.verdict = "";
    state.micNote = "";
    remember();
    render({ scroll: true });
    const question = lesson().questions[0];
    speakLines([sayOf(question.ask, question.askReading)], {});
  }
}

function nextQuestion() {
  stopAudio();
  haltMic();
  state.voiceNote = "";
  const questions = lesson().questions;
  if (state.q + 1 >= questions.length) {
    state.step = "done";
    state.done[lesson().id] = true;
    remember();
    render({ scroll: true });
    return;
  }
  state.q += 1;
  state.phase = "answer";
  state.draft = "";
  state.heardText = "";
  dropRecording();
  state.verdict = "";
  state.micNote = "";
  resultShown = false;
  remember();
  render({ scroll: true });
  const question = questions[state.q];
  speakLines([sayOf(question.ask, question.askReading)], {});
}

function setSpeed(id) {
  if (!SPEEDS.some((item) => item.id === id)) return;
  state.speed = id;
  save();
  if (state.view === "study" && state.step === "listen" && state.playing === "all") {
    playAllFrom(state.line);
    return;
  }
  if (state.view === "study" && state.step === "listen" && state.playing === "one") {
    playIndex(state.line);
    return;
  }
  render();
}

function offlineBar() {
  if (!state.offline) return "";
  return `<p class="offline">现在没有网络。课文还能看。朗读要用手机里已经下载的日语语音。</p>`;
}

function speedHtml() {
  const buttons = SPEEDS.map((item) => `
    <button type="button" data-act="speed" data-speed="${item.id}" aria-pressed="${state.speed === item.id}">${item.label}</button>
  `).join("");
  return `<div class="speed" role="group" aria-label="语速"><span class="speed-label">语速</span><div class="speed-btns">${buttons}</div></div>`;
}

function installHtml() {
  if (standalone()) return "";
  if (!state.installOpen) {
    return `<button type="button" class="btn quiet" data-act="show-install">添加到手机</button>`;
  }
  const installButton = deferredInstall
    ? `<button type="button" class="btn primary" data-act="install-app">安装到手机</button>`
    : "";
  return `
    <section class="install" id="install-tip">
      <h2>添加到手机</h2>
      <p>把这一页加到主屏幕，下次点图标就能学。第一次请连着网络打开；之后没有网络也能看课文。</p>
      <p>iPhone：请用 Safari 打开这一页。点屏幕下方的「分享」（方框加向上的箭头），再点「添加到主屏幕」。</p>
      <p>iPhone 上的 Chrome 和 Edge 不能这样安装。</p>
      <p>安卓：用 Chrome 打开，点菜单里的「安装应用」或「添加到主屏幕」。</p>
      ${installButton}
      <button type="button" class="btn quiet" data-act="hide-install">知道了</button>
    </section>
  `;
}

function renderHome() {
  const cards = LESSONS.map((item) => {
    let badge = "";
    if (state.done[item.id]) badge = `<span class="badge">学过</span>`;
    else if (state.last?.id === item.id) badge = `<span class="badge">学到这</span>`;
    return `
      <li>
        <button type="button" class="lesson" data-act="open" data-id="${esc(item.id)}">
          <span class="no">${item.no}</span>
          <span class="lesson-text">
            <span class="lesson-title">${esc(item.title)}</span>
            <span class="lesson-theme">${esc(item.theme)}</span>
          </span>
          ${badge}
        </button>
      </li>
    `;
  }).join("");
  const last = state.last && LESSONS.find((item) => item.id === state.last.id);
  const resume = last
    ? `<button type="button" class="btn primary" data-act="continue">继续：第 ${last.no} 课 ${esc(last.title)}</button>`
    : "";
  root.innerHTML = `
    <div class="page home">
      ${offlineBar()}
      <header>
        <h1>日语新概念课</h1>
        <p class="sub">先听一段短对话，再看词语，然后开口回答。说不了可以打字。</p>
      </header>
      ${installHtml()}
      ${resume}
      ${speedHtml()}
      <p class="count">共 ${LESSONS.length} 课，点开就能学。</p>
      <ul class="stack" style="margin-top:12px">${cards}</ul>
    </div>
  `;
}

function stepper() {
  const order = ["listen", "words", "ask"];
  const current = state.step === "done" ? 3 : order.indexOf(state.step);
  const labels = ["1 听", "2 词语", "3 问答"];
  return `<div class="stepper" aria-label="学习步骤">${labels.map((label, index) => {
    const cls = index === current ? "on" : index < current ? "did" : "";
    return `<span class="${cls}">${label}</span>`;
  }).join("")}</div>`;
}

function studyHeader(item) {
  const names = { listen: "听对话", words: "词语和句型", ask: "开口回答", done: "本课完成" };
  const extra = state.step === "listen"
    ? `<p class="jp-title" lang="ja">${esc(item.titleJp)}</p><p class="theme">${esc(item.theme)}</p>`
    : "";
  return `
    <button type="button" class="back" data-act="home">← 课表</button>
    ${stepper()}
    <p class="kicker">第 ${item.no} 课 · ${names[state.step]}</p>
    <h1>${esc(item.title)}</h1>
    ${extra}
    ${state.step === "done" ? "" : speedHtml()}
  `;
}

function htmlListen(item) {
  const lines = item.lines.map((line, index) => `
    <button type="button" class="line ${index === state.line ? "now" : ""}" data-act="line" data-i="${index}">
      <span class="who">${esc(line.who)}</span>
      <span>
        <span class="jp" lang="ja">${esc(line.jp)}</span>
        ${readingHtml(line.jp, line.reading)}
        <span class="zh">${esc(line.zh)}</span>
      </span>
    </button>
  `).join("");
  const note = state.voiceNote ? `<p class="voice-note">${esc(state.voiceNote)}</p>` : "";
  return `
    ${note}
    <p id="play-state" class="status">${state.playing ? `正在听第 ${state.line + 1} 句` : "点「播放全部」，或点其中一句。"}</p>
    <button type="button" class="btn primary" id="play-all" data-act="play">${state.playing ? "停止" : "播放全部"}</button>
    <button type="button" class="btn ${state.loop ? "on" : ""}" data-act="loop" aria-pressed="${state.loop}">${state.loop ? "重复：开" : "重复：关"}</button>
    <div class="split">
      <button type="button" data-act="prev">上一句</button>
      <button type="button" data-act="next-line">下一句</button>
    </div>
    <div class="stack" style="margin-top:14px">${lines}</div>
  `;
}

function htmlWords(item) {
  const words = item.words.map((word) => `
    <button type="button" class="card" data-act="speak" data-text="${esc(sayOf(word.jp, word.reading))}">
      <span class="jp" lang="ja">${esc(word.jp)}</span>
      ${readingHtml(word.jp, word.reading)}
      <span class="zh">${esc(word.zh)}</span>
    </button>
  `).join("");
  const patterns = item.patterns.map((pattern) => `
    <button type="button" class="card" data-act="speak" data-text="${esc(sayOf(pattern.example, pattern.exampleReading))}">
      <span class="pattern" lang="ja">${esc(pattern.jp)}</span>
      ${readingHtml(pattern.jp, pattern.reading)}
      <span class="zh">${esc(pattern.zh)}</span>
      <span class="ex-label">例句</span>
      <span class="jp" lang="ja">${esc(pattern.example)}</span>
      ${readingHtml(pattern.example, pattern.exampleReading)}
      <span class="zh">${esc(pattern.exampleZh)}</span>
    </button>
  `).join("");
  const note = state.voiceNote ? `<p class="voice-note">${esc(state.voiceNote)}</p>` : "";
  return `
    ${note}
    <h2>词语</h2>
    <p class="tip">点一下就能听。</p>
    <div class="stack">${words}</div>
    <h2>句型</h2>
    <div class="stack">${patterns}</div>
  `;
}

function htmlAsk(item) {
  const question = item.questions[state.q];
  const prompt = `
    <p class="q-count">第 ${state.q + 1} 题，共 ${item.questions.length} 题</p>
    <div class="prompt">
      <p class="jp" lang="ja">${esc(question.ask)}</p>
      ${readingHtml(question.ask, question.askReading)}
      <p class="zh">${esc(question.askZh)}</p>
      <button type="button" class="btn" data-act="hear-ask">再听问题</button>
    </div>
    <p class="hint">提示：${esc(question.hint)}</p>
  `;
  const recording = recordingHtml();
  if (state.phase === "result") {
    const heard = state.verdict === "audio-only"
      ? `<p class="zh">这台手机没有把你的话转成文字。请播放上面的录音，对照标准回答。</p>`
      : `<p class="yours"><span>你说的</span><span class="jp" id="heard-text" lang="ja">${esc(state.heardText)}</span></p>`;
    return `
      ${prompt}
      <div class="result ${esc(state.verdict)}" aria-live="polite">
        <h2>${esc(VERDICT[state.verdict] || "")}</h2>
        ${recording}
        ${heard}
        <p class="model-label">标准回答</p>
        <p class="jp" lang="ja">${esc(question.model)}</p>
        ${readingHtml(question.model, question.modelReading)}
        <p class="zh">${esc(question.modelZh)}</p>
        <button type="button" class="btn" data-act="hear-model">听标准回答</button>
        <button type="button" class="btn" data-act="retry">再说一次</button>
      </div>
    `;
  }
  const note = state.voiceNote ? `<p class="voice-note">${esc(state.voiceNote)}</p>` : "";
  const status = state.listening
    ? "正在听。请说日语。说完再点一次。"
    : "点「说日语」。说完后，这里会留下你的录音，并写出听到的日语。";
  const live = state.listening || state.heardText
    ? `<div class="heard"><span class="model-label">听到的日语</span><p class="jp" id="heard-text" lang="ja">${esc(state.heardText) || "……"}</p></div>`
    : "";
  return `
    ${prompt}
    ${note}
    <p class="status" id="listen-status">${status}</p>
    <button type="button" class="btn ${state.listening ? "live" : "primary"}" data-act="mic">${state.listening ? "说完了" : "说日语"}</button>
    ${state.micNote ? `<p class="mic-note" id="mic-note">${esc(state.micNote)}</p>` : `<p class="mic-note" id="mic-note" hidden></p>`}
    ${live}
    ${recording}
    <details class="fallback">
      <summary>不能录音时再打字</summary>
      <form id="answer-form">
        <label for="answer">在这里打日语</label>
        <input id="answer" name="answer" type="text" lang="ja" enterkeyhint="done" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="在这里打日语" value="${esc(state.draft)}" />
        <button type="submit" class="btn">看打的对不对</button>
      </form>
    </details>
  `;
}

function recordingHtml() {
  if (!state.recordingUrl) return "";
  return `<div class="player"><p class="model-label">你的录音</p><audio controls playsinline preload="auto" src="${esc(state.recordingUrl)}"></audio></div>`;
}

function htmlDone(item) {
  return `
    <div class="done">
      <p class="zh">你听了对话，也开口说了。可以再听一遍，或去下一课。</p>
      <button type="button" class="btn" data-act="again">再学一遍</button>
    </div>
    <p class="tip">第 ${item.no} 课 · ${esc(item.title)}</p>
  `;
}

function dockHtml() {
  let label = "下一步";
  let act = "next-step";
  if (state.step === "listen") label = "下一步：词语";
  else if (state.step === "words") label = "下一步：开口回答";
  else if (state.step === "ask" && state.phase === "answer") {
    label = state.listening ? "说完了" : "说日语";
    act = "mic";
  } else if (state.step === "ask") {
    const last = state.q + 1 >= lesson().questions.length;
    label = last ? "学完了" : "下一题";
    act = "next-q";
  } else if (state.step === "done") {
    const index = LESSONS.findIndex((item) => item.id === state.lessonId);
    label = index + 1 < LESSONS.length ? "下一课" : "回课表";
    act = "next-lesson";
  }
  return `<div class="dock"><div class="dock-inner"><button type="button" class="btn primary" data-act="${act}">${label}</button></div></div>`;
}

function render(options = {}) {
  if (state.view === "home") renderHome();
  else {
    const item = lesson();
    const body = state.step === "listen" ? htmlListen(item)
      : state.step === "words" ? htmlWords(item)
      : state.step === "ask" ? htmlAsk(item)
      : htmlDone(item);
    root.innerHTML = `<div class="page study">${offlineBar()}${studyHeader(item)}${body}</div>${dockHtml()}`;
  }
  if (options.scroll === "result") document.querySelector(".result")?.scrollIntoView({ block: "center" });
  else if (options.scroll) window.scrollTo(0, 0);
}

function onClick(event) {
  const el = event.target.closest("[data-act]");
  if (!el || !root.contains(el)) return;
  const act = el.dataset.act;
  if (act === "open") openLesson(el.dataset.id);
  else if (act === "continue") continueStudy();
  else if (act === "home") goHome();
  else if (act === "speed") setSpeed(el.dataset.speed);
  else if (act === "play") {
    if (state.playing) {
      state.playing = false;
      stopAudio();
      render();
    } else playAllFrom(0);
  } else if (act === "loop") {
    state.loop = !state.loop;
    render();
  } else if (act === "prev") playIndex(state.line - 1);
  else if (act === "next-line") playIndex(state.line + 1);
  else if (act === "line") playIndex(Number(el.dataset.i));
  else if (act === "speak") speakLines([el.dataset.text || ""], {});
  else if (act === "next-step") nextStep();
  else if (act === "grade") grade();
  else if (act === "next-q") nextQuestion();
  else if (act === "hear-ask") {
    const question = lesson().questions[state.q];
    speakLines([sayOf(question.ask, question.askReading)], {});
  } else if (act === "hear-model") {
    const question = lesson().questions[state.q];
    speakLines([sayOf(question.model, question.modelReading)], {});
  } else if (act === "retry") {
    stopAudio();
    haltMic();
    dropRecording();
    state.phase = "answer";
    state.draft = "";
    state.heardText = "";
    state.verdict = "";
    state.micNote = "";
    resultShown = false;
    finishing = false;
    render({ scroll: true });
  } else if (act === "mic") {
    if (state.listening) finishSpoken();
    else startSpoken();
  } else if (act === "again") {
    stopPlayback();
    dropRecording();
    state.step = "listen";
    state.line = 0;
    state.q = 0;
    state.phase = "answer";
    state.draft = "";
    state.heardText = "";
    remember();
    render({ scroll: true });
  } else if (act === "next-lesson") {
    const index = LESSONS.findIndex((item) => item.id === state.lessonId);
    const next = LESSONS[index + 1];
    if (!next) goHome();
    else openLesson(next.id);
  } else if (act === "hide-install") {
    state.installOpen = false;
    save();
    render();
  } else if (act === "show-install") {
    state.installOpen = true;
    save();
    render();
    document.getElementById("install-tip")?.scrollIntoView({ block: "start" });
  } else if (act === "install-app" && deferredInstall) {
    deferredInstall.prompt();
    deferredInstall.userChoice.finally(() => {
      deferredInstall = null;
      render();
    });
  }
}

function registerSW() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

function boot() {
  load();
  root.addEventListener("click", onClick);
  root.addEventListener("input", (event) => {
    if (event.target.id === "answer") state.draft = event.target.value;
  });
  root.addEventListener("submit", (event) => {
    if (event.target.id !== "answer-form") return;
    event.preventDefault();
    if (state.step === "ask" && state.phase === "answer") grade();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) event.preventDefault();
  });
  window.addEventListener("offline", () => { state.offline = true; render(); });
  window.addEventListener("online", () => { state.offline = false; render(); });
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstall = event;
    if (state.view === "home") render();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstall = null;
    state.installOpen = false;
    save();
    render();
  });
  window.addEventListener("pagehide", () => {
    stopAudio();
    try { rec && rec.abort(); } catch { /* ignore */ }
  });
  if (canSpeak()) {
    speechSynthesis.addEventListener?.("voiceschanged", () => { currentVoice(); });
    currentVoice();
  }
  registerSW();
  render();
}

boot();
