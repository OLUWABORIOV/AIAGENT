import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleHelp,
  LoaderCircle,
  Mic,
  Send,
  Square,
  Volume2,
} from "lucide-react";
import { ApiError, submitJob, transcribeAudio } from "../api";
import SpeakButton from "./SpeakButton";
import StatusPill from "./StatusPill";

const MAX_AUDIO_SECS = 90;

const suggestions = [
  "Summarize the key ideas in a topic",
  "Explain a tricky technical concept",
  "Help me plan my next project",
];

function getSpeechRecognitionCtor() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function isBraveBrowser() {
  return typeof navigator !== "undefined" && Boolean(navigator.brave);
}

function pickAudioMimeType() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function formatDuration(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function joinInstruction(prefix, spoken) {
  const base = prefix.trimEnd();
  const addition = spoken.trim();
  if (!base) return addition.slice(0, 4000);
  if (!addition) return base.slice(0, 4000);
  return `${base} ${addition}`.slice(0, 4000);
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIndex = result.indexOf(",");
      if (commaIndex === -1) {
        reject(new Error("Could not read voice input."));
        return;
      }
      resolve(result.slice(commaIndex + 1));
    };
    reader.onerror = () => reject(new Error("Could not read voice input."));
    reader.readAsDataURL(blob);
  });
}

export default function JobSubmit({
  jobs = [],
  onJobSubmit,
  onViewHistory,
  onUnauthorized,
  apiStatus = "offline",
}) {
  const [question, setQuestion] = useState("");
  const [userId, setUserId] = useState("user_1");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [submittedJob, setSubmittedJob] = useState(null);

  const [listeningMode, setListeningMode] = useState(null); // null | "starting" | "speech" | "fallback"
  const [listeningSecs, setListeningSecs] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceAutoSend, setVoiceAutoSend] = useState(false);
  const [autoSpeakReply, setAutoSpeakReply] = useState(false);

  const recognitionRef = useRef(null);
  const speechApiBlockedRef = useRef(false);
  const switchedToFallbackRef = useRef(false);
  const userStoppedRef = useRef(false);
  const speechStartedAtRef = useRef(0);
  const gotSpeechResultRef = useRef(false);
  const prefixRef = useRef("");
  const latestSpokenRef = useRef("");

  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const timerRef = useRef(null);
  const chunksRef = useRef([]);
  const listeningSecsRef = useRef(0);
  const mountedRef = useRef(true);

  const voiceAutoSendRef = useRef(voiceAutoSend);
  voiceAutoSendRef.current = voiceAutoSend;

  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  const isListening = listeningMode !== null;

  const stopTimer = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const stopMediaTracks = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTimer();
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore SpeechRecognition cleanup error on unmount.
        }
        recognitionRef.current = null;
      }
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore MediaRecorder cleanup error on unmount.
        }
      }
      stopMediaTracks();
    };
  }, []);

  const submitTask = async (overrideText, { autoSpeak = false } = {}) => {
    const cleanedQuestion = (typeof overrideText === "string" ? overrideText : question).trim();
    const cleanedUserId = userIdRef.current.trim();
    if (!cleanedQuestion || !cleanedUserId || loadingRef.current) {
      return;
    }

    setLoading(true);
    setError(null);
    setSubmittedJob(null);
    setAutoSpeakReply(autoSpeak);

    try {
      const job = await submitJob({
        question: cleanedQuestion,
        user_id: cleanedUserId,
      });
      const completeJob = { ...job, question: cleanedQuestion, user_id: cleanedUserId };
      onJobSubmit(completeJob);
      setSubmittedJob(completeJob);
      setQuestion("");
    } catch (submitError) {
      if (submitError instanceof ApiError && submitError.status === 401) {
        onUnauthorized?.();
      }
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Could not submit the task. Please try again.",
      );
    } finally {
      setLoading(false);
    }
  };

  const submitTaskRef = useRef(submitTask);
  submitTaskRef.current = submitTask;

  const stopFallbackCapture = () => {
    stopTimer();
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    } else {
      stopMediaTracks();
      setListeningMode(null);
    }
  };

  const startFallbackCapture = async () => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setListeningMode(null);
      setError("Voice input is not supported in this browser.");
      return;
    }

    setListeningMode("starting");

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      chunksRef.current = [];
      listeningSecsRef.current = 0;
      setListeningSecs(0);
      setListeningMode("fallback");

      const preferredMime = pickAudioMimeType();
      let recorder;
      if (preferredMime) {
        try {
          recorder = new MediaRecorder(stream, { mimeType: preferredMime });
        } catch {
          recorder = new MediaRecorder(stream);
        }
      } else {
        recorder = new MediaRecorder(stream);
      }

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        stopTimer();
        stopMediaTracks();
        if (mountedRef.current) {
          setListeningMode(null);
          setError("Could not capture voice from your microphone.");
        }
      };

      recorder.onstop = async () => {
        stopTimer();
        stopMediaTracks();

        const rawMime = recorder.mimeType || preferredMime || "audio/webm";
        const mimeType = rawMime.split(";")[0].trim().toLowerCase() || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        recorderRef.current = null;

        if (!mountedRef.current) return;
        setListeningMode(null);

        if (blob.size === 0) {
          setError("No speech was captured. Try speaking a bit longer.");
          return;
        }

        setTranscribing(true);
        try {
          const data = await blobToBase64(blob);
          const result = await transcribeAudio({ data, mime_type: mimeType });
          if (!mountedRef.current) return;

          const transcript = (result?.text || "").trim();
          if (!transcript) {
            setError("Couldn’t hear any words. Please try speaking again.");
            return;
          }

          const combined = joinInstruction(prefixRef.current, transcript);
          setQuestion(combined);
          if (voiceAutoSendRef.current && combined.trim()) {
            await submitTaskRef.current(combined, { autoSpeak: true });
          }
        } catch (transcribeError) {
          if (!mountedRef.current) return;
          if (transcribeError instanceof ApiError && transcribeError.status === 401) {
            onUnauthorized?.();
          }
          setError(
            transcribeError instanceof Error
              ? transcribeError.message
              : "Could not transcribe voice input.",
          );
        } finally {
          if (mountedRef.current) {
            setTranscribing(false);
          }
        }
      };

      recorderRef.current = recorder;
      recorder.start(250);

      timerRef.current = setInterval(() => {
        listeningSecsRef.current += 1;
        setListeningSecs(listeningSecsRef.current);
        if (listeningSecsRef.current >= MAX_AUDIO_SECS) {
          stopFallbackCapture();
        }
      }, 1000);
    } catch (micError) {
      stopTimer();
      stopMediaTracks();
      setListeningMode(null);
      const message =
        micError && typeof micError === "object" && "name" in micError && micError.name === "NotAllowedError"
          ? "Microphone permission was denied. Allow mic access in your browser to use voice."
          : "Could not access your microphone.";
      setError(message);
    }
  };

  const startVoiceDictation = () => {
    if (isListening || transcribing || loading) return;

    setError(null);
    prefixRef.current = question;
    latestSpokenRef.current = question;
    switchedToFallbackRef.current = false;
    userStoppedRef.current = false;
    gotSpeechResultRef.current = false;

    const SpeechRecognition = getSpeechRecognitionCtor();
    if (!SpeechRecognition || speechApiBlockedRef.current || isBraveBrowser()) {
      startFallbackCapture();
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang =
        (typeof navigator !== "undefined" && navigator.language) || "en-US";

      recognition.onresult = (event) => {
        gotSpeechResultRef.current = true;
        let finalText = "";
        let interimText = "";
        for (let i = 0; i < event.results.length; i += 1) {
          const piece = event.results[i][0]?.transcript || "";
          if (event.results[i].isFinal) {
            finalText += `${piece} `;
          } else {
            interimText += piece;
          }
        }
        const combined = joinInstruction(prefixRef.current, `${finalText}${interimText}`);
        latestSpokenRef.current = combined;
        setQuestion(combined);
      };

      recognition.onerror = (event) => {
        const code = event?.error;
        if (code === "not-allowed") {
          setError("Microphone permission was denied. Allow mic access in your browser to use voice.");
          return;
        }

        if (
          code === "network" ||
          code === "service-not-allowed" ||
          code === "language-not-supported" ||
          code === "audio-capture" ||
          (code === "aborted" && !userStoppedRef.current)
        ) {
          // Browser speech service is blocked or unsupported (e.g. Brave); switch to mic + Gemini transcription.
          speechApiBlockedRef.current = true;
          switchedToFallbackRef.current = true;
          try {
            recognition.abort();
          } catch {
            // Ignore abort error during fallback switch.
          }
          recognitionRef.current = null;
          startFallbackCapture();
          return;
        }

        if (code !== "aborted" && code !== "no-speech") {
          setError("Could not capture speech. Please try again.");
        }
      };

      recognition.onend = () => {
        recognitionRef.current = null;
        if (switchedToFallbackRef.current || !mountedRef.current) {
          return;
        }

        if (
          !userStoppedRef.current &&
          !gotSpeechResultRef.current &&
          Date.now() - speechStartedAtRef.current < 2000
        ) {
          // SpeechRecognition exited immediately without capturing anything; fall back to mic + Gemini transcription.
          speechApiBlockedRef.current = true;
          startFallbackCapture();
          return;
        }

        setListeningMode(null);
        const spokenText = latestSpokenRef.current.trim();
        if (voiceAutoSendRef.current && spokenText) {
          submitTaskRef.current(spokenText, { autoSpeak: true });
        }
      };

      recognitionRef.current = recognition;
      speechStartedAtRef.current = Date.now();
      setListeningMode("speech");
      recognition.start();
    } catch {
      recognitionRef.current = null;
      startFallbackCapture();
    }
  };

  const stopVoiceDictation = () => {
    userStoppedRef.current = true;
    if (listeningMode === "speech" && recognitionRef.current) {
      recognitionRef.current.stop();
    } else if (listeningMode === "fallback") {
      stopFallbackCapture();
    }
  };

  const canSend =
    !loading &&
    !isListening &&
    !transcribing &&
    Boolean(userId.trim()) &&
    Boolean(question.trim());

  const handleSubmit = async (event) => {
    event.preventDefault();
    await submitTask();
  };

  const handleTextareaKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent?.isComposing) {
      event.preventDefault();
      if (canSend) {
        submitTask();
      }
    }
  };

  const startAnother = () => {
    setSubmittedJob(null);
    setAutoSpeakReply(false);
    setError(null);
  };

  const liveJob = submittedJob
    ? jobs.find((item) => item.job_id === submittedJob.job_id) || submittedJob
    : null;

  return (
    <div className="screen-page submit-page fade-in">
      <header className="screen-heading">
        <div>
          <span className="eyebrow">A FRESH START</span>
          <h1>What can I help with?</h1>
          <p>Speak or type your instruction. Your agent will take it from there.</p>
        </div>
        <span className={`screen-heading-note ${apiStatus}`}>
          <span className={`health-dot ${apiStatus}`} />
          {apiStatus === "online"
            ? "Connected to agent service"
            : apiStatus === "waking"
              ? "Waking up agent service…"
              : "Agent service offline"}
        </span>
      </header>

      <div className="submit-layout">
        <section className="submit-card">
          {liveJob ? (
            <div className="submit-success">
              <span className="success-mark"><Check size={21} strokeWidth={2.4} /></span>
              <span className="eyebrow">
                {liveJob.status === "completed" ? "RESPONSE READY" : "TASK ACCEPTED"}
              </span>
              <h2>
                {liveJob.status === "completed"
                  ? "Here is your answer."
                  : liveJob.status === "failed" || liveJob.status === "unavailable"
                    ? "This task needs attention."
                    : "Your agent is on it."}
              </h2>
              <p className="success-question">{liveJob.question}</p>
              <div className="success-meta">
                <StatusPill status={liveJob.status || "queued"} />
                <code title={liveJob.job_id}>ID · {liveJob.job_id}</code>
              </div>

              {(liveJob.status === "queued" || liveJob.status === "running") && (
                <div className="task-progress-note submit-progress-note">
                  <span className="health-dot online" />
                  Working in the background. Your answer will appear right here automatically.
                </div>
              )}

              {(liveJob.status === "failed" || liveJob.status === "unavailable") && (
                <div className="task-error-note submit-error-note">
                  <strong>Couldn’t complete this instruction.</strong>
                  <span>{liveJob.error || "The agent service could not finish this task."}</span>
                </div>
              )}

              {liveJob.answer && (
                <div className="task-answer submit-live-answer">
                  <div className="task-answer-header">
                    <span className="task-detail-label">AGENT RESPONSE</span>
                    <SpeakButton text={liveJob.answer} autoSpeak={autoSpeakReply} />
                  </div>
                  <p>{liveJob.answer}</p>
                </div>
              )}

              <div className="success-actions">
                <button className="button button-primary" onClick={startAnother}>
                  New instruction
                </button>
                <button className="button button-secondary" onClick={onViewHistory}>
                  View in history <ArrowRight size={15} />
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit}>
              <div className="form-section-heading">
                <span className="form-step">01</span>
                <div>
                  <strong>Give your agent an instruction</strong>
                  <small>Type below or click Speak to dictate your instruction directly.</small>
                </div>
              </div>

              <label className="field-label" htmlFor="task-question">Your instruction</label>
              <div className="chat-composer">
                <textarea
                  id="task-question"
                  className="task-textarea"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder="Speak or type your instruction… (Enter to send, Shift+Enter for a new line)"
                  maxLength={4000}
                  required
                />

                <div className="chat-composer-bar">
                  <div className="composer-actions-left">
                    <button
                      type="button"
                      className={`voice-button${listeningMode === "speech" || listeningMode === "fallback" ? " recording" : ""}${transcribing || listeningMode === "starting" ? " transcribing" : ""}`}
                      onClick={isListening ? stopVoiceDictation : startVoiceDictation}
                      disabled={loading || transcribing || listeningMode === "starting"}
                      aria-pressed={isListening}
                    >
                      {transcribing ? (
                        <>
                          <LoaderCircle className="button-spinner" size={14} />
                          <span>Transcribing…</span>
                        </>
                      ) : listeningMode === "starting" ? (
                        <>
                          <LoaderCircle className="button-spinner" size={14} />
                          <span>Starting mic…</span>
                        </>
                      ) : listeningMode === "fallback" ? (
                        <>
                          <span className="voice-rec-dot" aria-hidden="true" />
                          <Square size={12} />
                          <span>Stop · {formatDuration(listeningSecs)}</span>
                        </>
                      ) : listeningMode === "speech" ? (
                        <>
                          <span className="voice-rec-dot" aria-hidden="true" />
                          <Square size={12} />
                          <span>Listening… Stop</span>
                        </>
                      ) : (
                        <>
                          <Mic size={14} />
                          <span>Speak</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      className={`voice-mode-toggle${voiceAutoSend ? " active" : ""}`}
                      onClick={() => setVoiceAutoSend((prev) => !prev)}
                      aria-pressed={voiceAutoSend}
                      title="Automatically send when you finish speaking and read the answer aloud"
                    >
                      <Volume2 size={13} />
                      <span>Auto-send voice</span>
                    </button>
                  </div>

                  <div className="composer-actions-right">
                    <span className="composer-count">{question.length.toLocaleString()} / 4,000</span>
                    <button
                      className="button button-primary composer-send-button"
                      type="submit"
                      disabled={!canSend}
                    >
                      {loading ? (
                        <>
                          <LoaderCircle className="button-spinner" size={14} />
                          <span>Sending…</span>
                        </>
                      ) : (
                        <>
                          <Send size={14} />
                          <span>Send</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {error && (
                <div className="form-error" role="alert">
                  <strong>Couldn’t process this instruction</strong>
                  <span>{error}</span>
                </div>
              )}

              <div className="suggestions">
                <span className="suggestions-label">NEED A STARTING POINT?</span>
                <div className="suggestion-list">
                  {suggestions.map((suggestion) => (
                    <button
                      className="suggestion-chip"
                      key={suggestion}
                      type="button"
                      onClick={() => setQuestion(suggestion)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-divider" />
              <div className="form-section-heading identity-heading">
                <span className="form-step">02</span>
                <div>
                  <strong>Workspace identity</strong>
                  <small>Used to group your tasks and apply the per-user queue limit.</small>
                </div>
              </div>
              <label className="field-label" htmlFor="workspace-id">Workspace ID</label>
              <input
                id="workspace-id"
                className="workspace-input"
                value={userId}
                onChange={(event) => setUserId(event.target.value)}
                maxLength={64}
                pattern="[A-Za-z0-9_\-]+"
                title="Use letters, numbers, underscores, or hyphens."
                required
              />
              <p className="field-help">
                <CircleHelp size={13} /> Up to 3 tasks can run at once for this workspace.
              </p>
            </form>
          )}
        </section>

        <aside className="submit-aside">
          <section className="how-card">
            <span className="eyebrow">A LITTLE REASSURANCE</span>
            <h2>It’s a short journey.</h2>
            <div className="journey">
              <div className="journey-step">
                <span className="journey-icon"><i className="ti ti-send" aria-hidden="true" /></span>
                <span><strong>Speak or type</strong><small>Click Speak to dictate your instruction into the box, or turn on Auto-send voice.</small></span>
              </div>
              <span className="journey-line" />
              <div className="journey-step">
                <span className="journey-icon"><i className="ti ti-sparkles" aria-hidden="true" /></span>
                <span><strong>Your agent gets to work</strong><small>Gemini executes your instruction asynchronously in the background.</small></span>
              </div>
              <span className="journey-line" />
              <div className="journey-step">
                <span className="journey-icon"><i className="ti ti-message-check" aria-hidden="true" /></span>
                <span><strong>Your answer is ready</strong><small>Read it inline or click Listen to hear the response aloud.</small></span>
              </div>
            </div>
          </section>
          <section className="privacy-note">
            <i className="ti ti-lock" aria-hidden="true" />
            <p>
              <strong>Your instruction is sent to your agent service.</strong><br />
              Only include information you’re comfortable sending to that service.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
