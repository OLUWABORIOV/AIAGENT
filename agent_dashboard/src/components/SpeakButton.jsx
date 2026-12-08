import React, { useEffect, useRef, useState } from "react";
import { Square, Volume2 } from "lucide-react";

export default function SpeakButton({ text }) {
  const [speaking, setSpeaking] = useState(false);
  const activeRef = useRef(false);
  const supported =
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof SpeechSynthesisUtterance !== "undefined";

  useEffect(() => {
    return () => {
      if (activeRef.current && supported) {
        window.speechSynthesis.cancel();
        activeRef.current = false;
      }
    };
  }, [supported]);

  if (!supported || !text) {
    return null;
  }

  const handleToggle = () => {
    const synth = window.speechSynthesis;
    if (speaking) {
      synth.cancel();
      activeRef.current = false;
      setSpeaking(false);
      return;
    }

    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => {
      activeRef.current = false;
      setSpeaking(false);
    };
    utterance.onerror = () => {
      activeRef.current = false;
      setSpeaking(false);
    };
    activeRef.current = true;
    setSpeaking(true);
    synth.speak(utterance);
  };

  return (
    <button
      type="button"
      className={`speak-button${speaking ? " active" : ""}`}
      onClick={handleToggle}
      aria-label={speaking ? "Stop reading response" : "Listen to response"}
    >
      {speaking ? <Square size={12} /> : <Volume2 size={13} />}
      <span>{speaking ? "Stop" : "Listen"}</span>
    </button>
  );
}
