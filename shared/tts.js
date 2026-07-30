/* tts.js — text-to-speech with ElevenLabs as the primary engine and
 * the browser's built-in speechSynthesis as a fallback.
 *
 * Behavior:
 *   - If the user has set an ElevenLabs API key AND a voice ID, calls
 *     api.elevenlabs.io with the chosen model and plays back the MP3
 *     stream through an <audio> element. Each new speak() call cancels
 *     any in-flight playback so the agent never talks over itself.
 *   - If ElevenLabs isn't configured, or the call fails for any
 *     reason, falls back to speechSynthesis with the configured
 *     voice/rate/pitch.
 *   - speak() resolves once playback ends (so the caller can chain).
 *
 * Why "any reason" includes failure: this is customer-facing, so we
 * never want a missing TTS to swallow the assistant's output — the
 * user can still read the transcript, and if voice fails silently we
 * keep going with the system voice on the next utterance.
 */

const ELEVEN_HOST = 'https://api.elevenlabs.io';
const DEFAULT_MODEL = 'eleven_turbo_v2_5';

let currentAudio = null;
let currentObjectUrl = null;
let speakSeq = 0;

export function stopAll() {
  if (currentAudio) {
    try { currentAudio.pause(); } catch (_e) {}
    currentAudio.src = '';
    currentAudio = null;
  }
  if (currentObjectUrl) {
    try { URL.revokeObjectURL(currentObjectUrl); } catch (_e) {}
    currentObjectUrl = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch (_e) {}
  }
}

/* Public entrypoint. prefs is the loaded chrome.storage.local snapshot. */
export async function speak(text, prefs) {
  if (!text || !prefs || prefs.voiceEnabled === false) return;
  stopAll();
  const seq = ++speakSeq;

  const useEleven = prefs.elevenLabsKey && prefs.elevenLabsVoiceId;
  if (useEleven) {
    try {
      await speakViaElevenLabs(text, prefs, seq);
      return;
    } catch (e) {
      // Fall through to the system voice; surface error to the console
      // so power users can debug, but don't disrupt the chat.
      console.warn('[RC Agent] ElevenLabs TTS failed, falling back:', e && e.message || e);
    }
  }
  await speakViaSystem(text, prefs, seq);
}

/* ── ElevenLabs ─────────────────────────────────────────── */

async function speakViaElevenLabs(text, prefs, seq) {
  const voiceId = prefs.elevenLabsVoiceId;
  const model = prefs.elevenLabsModel || DEFAULT_MODEL;
  const url = `${ELEVEN_HOST}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  const body = {
    text,
    model_id: model,
    voice_settings: {
      stability: clamp(prefs.elevenLabsStability, 0.0, 1.0, 0.5),
      similarity_boost: clamp(prefs.elevenLabsSimilarity, 0.0, 1.0, 0.75),
      style: clamp(prefs.elevenLabsStyle, 0.0, 1.0, 0.0),
      use_speaker_boost: prefs.elevenLabsSpeakerBoost !== false,
    },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key': prefs.elevenLabsKey,
      'Content-Type': 'application/json',
      'Accept': 'audio/mpeg',
    },
    body: JSON.stringify(body),
  });
  if (seq !== speakSeq) return; // a newer utterance superseded us

  if (!res.ok) {
    const errText = await safeText(res);
    throw new Error(`ElevenLabs HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const blob = await res.blob();
  if (seq !== speakSeq) return;

  const objectUrl = URL.createObjectURL(blob);
  const audio = new Audio(objectUrl);
  currentAudio = audio;
  currentObjectUrl = objectUrl;

  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (currentObjectUrl === objectUrl) {
        try { URL.revokeObjectURL(objectUrl); } catch (_e) {}
        currentObjectUrl = null;
      }
      if (currentAudio === audio) currentAudio = null;
      resolve();
    };
    audio.addEventListener('ended', finish, { once: true });
    audio.addEventListener('error', finish, { once: true });
    audio.play().catch(finish);
  });
}

/* ── speechSynthesis fallback ───────────────────────────── */

async function speakViaSystem(text, prefs, seq) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  return new Promise((resolve) => {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.rate = (typeof prefs.voiceRate === 'number') ? prefs.voiceRate : 1.0;
      u.pitch = (typeof prefs.voicePitch === 'number') ? prefs.voicePitch : 1.0;
      if (prefs.voiceName) {
        const voice = window.speechSynthesis.getVoices().find((v) => v.name === prefs.voiceName);
        if (voice) u.voice = voice;
      }
      u.addEventListener('end', () => resolve(), { once: true });
      u.addEventListener('error', () => resolve(), { once: true });
      if (seq !== speakSeq) { resolve(); return; }
      window.speechSynthesis.speak(u);
    } catch (_e) {
      resolve();
    }
  });
}

/* ── ElevenLabs voice discovery ─────────────────────────── */

export async function listElevenLabsVoices(apiKey) {
  if (!apiKey) throw new Error('Missing ElevenLabs API key.');
  const res = await fetch(`${ELEVEN_HOST}/v1/voices`, {
    method: 'GET',
    headers: {
      'xi-api-key': apiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) {
    const t = await safeText(res);
    throw new Error(`ElevenLabs HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const out = await res.json();
  // Normalize to {voice_id, name, labels, preview_url}
  return (out.voices || []).map((v) => ({
    voice_id: v.voice_id,
    name: v.name,
    labels: v.labels || {},
    preview_url: v.preview_url || null,
    category: v.category || 'generated',
  }));
}

/* ── helpers ────────────────────────────────────────────── */

function clamp(n, lo, hi, dflt) {
  const v = (typeof n === 'number') ? n : dflt;
  return Math.max(lo, Math.min(hi, v));
}

async function safeText(res) {
  try { return await res.text(); } catch (_e) { return ''; }
}
