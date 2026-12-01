/** Gentle answer check for short beginner replies. */

export function normalize(value) {
  let text = String(value ?? "").normalize("NFKC").toLowerCase();
  text = text.replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
  text = text.replace(/(\d{1,2})[:：](\d{2})/g, (_, hour, minute) => `${hour}時${Number(minute)}分`);
  text = text.replace(/[\s　]+/g, "");
  text = text.replace(/[、。！？!?．，,.\u30fb·~～「」『』"'“”‘’()（）\[\]【】\-‐−―]/g, "");
  return text;
}

function pool(question) {
  return [question.model, question.modelReading, ...(question.accepts || [])].filter(Boolean);
}

const NUMBER_CHAR = /[0-9〇零一二三四五六七八九十百千万億よんしごろくななはちきゅうじゅうひゃくせんじ]/;

/** True when `answer` appears without being glued onto a larger number. */
function includesPhrase(input, answer) {
  let from = 0;
  while (from < input.length) {
    const at = input.indexOf(answer, from);
    if (at < 0) return false;
    const prev = input[at - 1] || "";
    const head = answer[0] || "";
    if (!(NUMBER_CHAR.test(prev) && NUMBER_CHAR.test(head))) return true;
    from = at + 1;
  }
  return false;
}

function matchesAccept(input, question) {
  for (const raw of pool(question)) {
    const answer = normalize(raw);
    if (!answer) continue;
    if (input === answer) return true;
    // Long enough phrase: extra polite words around it still count.
    if (answer.length >= 4 && includesPhrase(input, answer)) return true;
    // Short word: only the word itself, or with はい / です.
    if (answer.length >= 2 && answer.length < 4) {
      if (input === `${answer}です` || input === `はい${answer}` || input === `はい${answer}です`) return true;
    }
    // User said most of a longer model answer.
    if (input.length >= 4 && answer.includes(input) && input.length >= Math.ceil(answer.length * 0.72)) return true;
  }
  return false;
}

function matchesGroups(input, question) {
  for (const group of question.groups || []) {
    if (group.length && group.every((part) => input.includes(normalize(part)))) return true;
  }
  return false;
}

function matchesKeyword(input, question) {
  return (question.keywords || []).some((part) => {
    const key = normalize(part);
    return key && input.includes(key);
  });
}

function judgeOpen(input, kind) {
  if (kind === "name") {
    const polite = input.includes("です") || input.includes("ともうします") || input.includes("と申します");
    if (polite && input.length >= 3) return "good";
    if (input.length >= 2) return "close";
    return "try";
  }
  if (kind === "time") {
    if (/(時|じ)/.test(input) || /[0-9]/.test(input)) return "good";
    return "try";
  }
  if (kind === "count") {
    if (/(人|にん|ひとり|ふたり)/.test(input) || /[0-9]/.test(input)) return "good";
    return "try";
  }
  if (kind === "order") {
    if (input.includes("ください") || input.includes("お願い") || input.includes("おねがい")) return "good";
    if (input.includes("です") && input.length >= 4) return "good";
    if (input.length >= 2) return "close";
    return "try";
  }
  return "try";
}

/**
 * What to show after she speaks.
 * A recording counts even when speech-to-text returned nothing.
 * @returns {{kind:"text", text:string} | {kind:"audio-only"} | {kind:"empty"}}
 */
export function spokenOutcome({ transcript, hasRecording }) {
  const text = String(transcript || "").trim();
  if (text) return { kind: "text", text };
  if (hasRecording) return { kind: "audio-only" };
  return { kind: "empty" };
}

/** @returns {"empty"|"good"|"close"|"try"} */
export function judge(input, question) {
  const text = normalize(input);
  if (!text) return "empty";
  if (question.open) {
    const open = judgeOpen(text, question.open);
    if (open === "good" || open === "close") return open;
  }
  if (matchesAccept(text, question)) return "good";
  if (matchesGroups(text, question)) return "good";
  if (matchesKeyword(text, question)) return "close";
  return "try";
}
