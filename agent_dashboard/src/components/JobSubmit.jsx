import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleHelp,
  LoaderCircle,
  Mic,
  Send,
  Square,
  X,
} from "lucide-react";
import { ApiError, submitJob } from "../api";
import SpeakButton from "./SpeakButton";
import StatusPill from "./StatusPill";

const MAX_AUDIO_SECS = 120;

const suggestions = [
  "Summarize the key ideas in a topic",
  "Explain a tricky technical concept",
  "Help me plan my next project",
];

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

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIndex = result.indexOf(",");
      if (commaIndex === -1) {
        reject(new Error("Could not read recorded audio."));
        return;
      }
      resolve(result.slice(commaIndex + 1));
    };
    reader.onerror = () => reject(new Error("Could not read recorded audio."));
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

  const [isRecording, setIsRecording] = useState(false);
  const [recordingSecs, setRecordingSecs] = useState(0);
  const [audioClip, setAudioClip] = useState(null);

  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const timerRef = useRef(null);
  const chunksRef = useRef([]);
  const recordingSecsRef = useRef(0);
  const clipUrlRef = useRef(null);
  const mountedRef = useRef(true);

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

  const clearAudioClip = () => {
    if (clipUrlRef.current) {
      URL.revokeObjectURL(clipUrlRef.current);
      clipUrlRef.current = null;
    }
    setAudioClip(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTimer();
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore recorder shutdown error on unmount.
        }
      }
      stopMediaTracks();
      if (clipUrlRef.current) {
        URL.revokeObjectURL(clipUrlRef.current);
        clipUrlRef.current = null;
      }
    };
  }, []);

  const stopRecording = () => {
    stopTimer();
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    } else {
      stopMediaTracks();
      setIsRecording(false);
    }
  };

  const startRecording = async () => {
    if (isRecording || loading) return;

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setError("Audio recording is not supported in this browser.");
      return;
    }

    setError(null);
    clearAudioClip();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      chunksRef.current = [];
      recordingSecsRef.current = 0;
      setRecordingSecs(0);

      const preferredMime = pickAudioMimeType();
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        stopTimer();
        stopMediaTracks();
        if (mountedRef.current) {
          setIsRecording(false);
          setError("Could not capture audio from your microphone.");
        }
      };

      recorder.onstop = async () => {
        stopTimer();
        stopMediaTracks();

        const durationSecs = Math.max(1, recordingSecsRef.current);
        const rawMime = recorder.mimeType || preferredMime || "audio/webm";
        const mimeType = rawMime.split(";")[0].trim().toLowerCase() || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        recorderRef.current = null;

        if (!mountedRef.current) return;
        setIsRecording(false);

        if (blob.size === 0) {
          setError("No audio was recorded. Try speaking a bit longer.");
          return;
        }

        try {
          const data = await blobToBase64(blob);
          if (!mountedRef.current) return;
          const url = URL.createObjectURL(blob);
          clipUrlRef.current = url;
          setAudioClip({ data, mime_type: mimeType, url, durationSecs });
        } catch (readError) {
          if (mountedRef.current) {
            setError(readError instanceof Error ? readError.message : "Could not process audio.");
          }
        }
      };

      recorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);

      timerRef.current = setInterval(() => {
        recordingSecsRef.current += 1;
        setRecordingSecs(recordingSecsRef.current);
        if (recordingSecsRef.current >= MAX_AUDIO_SECS) {
          stopRecording();
        }
      }, 1000);
    } catch (micError) {
      stopTimer();
      stopMediaTracks();
      setIsRecording(false);
      const message =
        micError && typeof micError === "object" && "name" in micError && micError.name === "NotAllowedError"
          ? "Microphone permission was denied. Allow mic access in your browser to record audio."
          : "Could not access your microphone.";
      setError(message);
    }
  };

  const canSend =
    !loading &&
    !isRecording &&
    Boolean(userId.trim()) &&
    (Boolean(question.trim()) || Boolean(audioClip));

  const submitTask = async () => {
    const cleanedQuestion = question.trim();
    const cleanedUserId = userId.trim();
    if ((!cleanedQuestion && !audioClip) || !cleanedUserId || loading || isRecording) {
      return;
    }

    setLoading(true);
    setError(null);
    setSubmittedJob(null);

    const attachedAudio = audioClip
      ? { data: audioClip.data, mime_type: audioClip.mime_type }
      : null;
    const displayTitle =
      cleanedQuestion || `Voice message (${formatDuration(audioClip.durationSecs)})`;

    try {
      const job = await submitJob({
        question: cleanedQuestion,
        user_id: cleanedUserId,
        audio: attachedAudio,
      });
      const completeJob = { ...job, question: displayTitle, user_id: cleanedUserId };
      onJobSubmit(completeJob);
      setSubmittedJob(completeJob);
      setQuestion("");
      clearAudioClip();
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

  const handleSubmit = async (event) => {
    event.preventDefault();
    await submitTask();
  };

  const handleTextareaKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (canSend) {
        submitTask();
      }
    }
  };

  const startAnother = () => {
    setSubmittedJob(null);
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
          <p>Type a message or record audio. Your agent will take it from there.</p>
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
                  <strong>Couldn’t complete this message.</strong>
                  <span>{liveJob.error || "The agent service could not finish this task."}</span>
                </div>
              )}

              {liveJob.answer && (
                <div className="task-answer submit-live-answer">
                  <div className="task-answer-header">
                    <span className="task-detail-label">AGENT RESPONSE</span>
                    <SpeakButton text={liveJob.answer} />
                  </div>
                  <p>{liveJob.answer}</p>
                </div>
              )}

              <div className="success-actions">
                <button className="button button-primary" onClick={startAnother}>
                  New message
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
                  <strong>Message your agent</strong>
                  <small>Write a prompt, record a voice message, or combine both.</small>
                </div>
              </div>

              <label className="field-label" htmlFor="task-question">Your message</label>
              <div className="chat-composer">
                <textarea
                  id="task-question"
                  className="task-textarea"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder="Ask a question, paste context, or tap Record audio to speak…"
                  maxLength={4000}
                />

                {audioClip && (
                  <div className="audio-clip-bar">
                    <audio
                      className="audio-clip-player"
                      controls
                      src={audioClip.url}
                      preload="metadata"
                    />
                    <span className="audio-clip-meta">
                      Voice · {formatDuration(audioClip.durationSecs)}
                    </span>
                    <button
                      type="button"
                      className="audio-clip-remove"
                      onClick={clearAudioClip}
                      aria-label="Remove voice recording"
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}

                <div className="chat-composer-bar">
                  <div className="composer-actions-left">
                    <button
                      type="button"
                      className={`voice-button${isRecording ? " recording" : ""}`}
                      onClick={isRecording ? stopRecording : startRecording}
                      disabled={loading}
                      aria-pressed={isRecording}
                    >
                      {isRecording ? (
                        <>
                          <span className="voice-rec-dot" aria-hidden="true" />
                          <Square size={12} />
                          <span>Stop · {formatDuration(recordingSecs)}</span>
                        </>
                      ) : (
                        <>
                          <Mic size={14} />
                          <span>{audioClip ? "Re-record" : "Record audio"}</span>
                        </>
                      )}
                    </button>
                    <span className="composer-shortcut">Ctrl+Enter to send</span>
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

              {error && (
                <div className="form-error" role="alert">
                  <strong>Couldn’t send this message</strong>
                  <span>{error}</span>
                </div>
              )}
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
                <span><strong>You send a task</strong><small>Type a question or record a voice message.</small></span>
              </div>
              <span className="journey-line" />
              <div className="journey-step">
                <span className="journey-icon"><i className="ti ti-sparkles" aria-hidden="true" /></span>
                <span><strong>Your agent gets to work</strong><small>Gemini processes your text or audio in the background.</small></span>
              </div>
              <span className="journey-line" />
              <div className="journey-step">
                <span className="journey-icon"><i className="ti ti-message-check" aria-hidden="true" /></span>
                <span><strong>Your answer is ready</strong><small>Read it inline or click Listen to hear it aloud.</small></span>
              </div>
            </div>
          </section>
          <section className="privacy-note">
            <i className="ti ti-lock" aria-hidden="true" />
            <p>
              <strong>Your request is sent to your agent service.</strong><br />
              Only include text or audio you’re comfortable sending to that service.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
