import React, { useState, useEffect, useCallback } from "react";
import Sidebar from "./components/Sidebar";
import Dashboard from "./components/Dashboard";
import JobSubmit from "./components/JobSubmit";
import JobList from "./components/JobList";
import Login from "./components/Login";
import { useJobPoller } from "./hooks/useJobPoller";
import { ApiError, getHealth, getSession, logout } from "./api";

const WAKE_GRACE_MS = 75_000;
const WAKE_POLL_MS = 4_000;
const STEADY_POLL_MS = 10_000;

export default function App() {
  const [page, setPage] = useState("dashboard");
  const [apiStatus, setApiStatus] = useState("waking");
  const [authState, setAuthState] = useState("checking");

  const handleUnauthorized = useCallback(() => {
    if (!import.meta.env.DEV) {
      setAuthState("locked");
    }
  }, []);

  const { jobs, addJob, startPolling } = useJobPoller({
    onUnauthorized: handleUnauthorized,
  });

  useEffect(() => {
    let active = true;
    getSession()
      .then((session) => {
        if (active) setAuthState(session.authenticated ? "authed" : "locked");
      })
      .catch(() => {
        if (active) setAuthState("locked");
      });
    return () => {
      active = false;
    };
  }, []);

  // Pre-warm and monitor API health on mount so Render starts waking up
  // while the user signs in, and distinguish cold starts from offline state.
  useEffect(() => {
    let active = true;
    let timerId = null;
    const startedAt = Date.now();
    let hasBeenOnline = false;

    const scheduleNext = (delay) => {
      if (active) {
        timerId = setTimeout(check, delay);
      }
    };

    const check = async () => {
      try {
        const health = await getHealth();
        const healthy = typeof health === "object" && health !== null ? health.status === "ok" : true;
        if (!active) return;

        if (healthy) {
          hasBeenOnline = true;
          setApiStatus("online");
          scheduleNext(STEADY_POLL_MS);
          return;
        }
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          handleUnauthorized();
        }
      }

      const stillWaking = !hasBeenOnline && Date.now() - startedAt < WAKE_GRACE_MS;
      setApiStatus(stillWaking ? "waking" : "offline");
      scheduleNext(stillWaking ? WAKE_POLL_MS : STEADY_POLL_MS);
    };

    check();
    return () => {
      active = false;
      if (timerId) clearTimeout(timerId);
    };
  }, [handleUnauthorized]);

  const handleJobSubmit = (job) => {
    addJob(job);
    startPolling(job.job_id);
  };

  const handleLogout = async () => {
    await logout();
    setAuthState("locked");
  };

  if (authState === "checking") {
    return (
      <main className="app-loading" aria-live="polite">
        <span className="loading-dot" />
        <span>Opening your workspace…</span>
      </main>
    );
  }

  if (authState === "locked") {
    return <Login apiStatus={apiStatus} onSuccess={() => setAuthState("authed")} />;
  }

  return (
    <div className="app-shell">
      <Sidebar
        active={page}
        setActive={setPage}
        apiStatus={apiStatus}
        onLogout={import.meta.env.DEV ? undefined : handleLogout}
      />

      <main className="app-main">
        {page === "dashboard" && (
          <Dashboard
            jobs={jobs}
            apiStatus={apiStatus}
            onSubmit={() => setPage("submit")}
            onHistory={() => setPage("history")}
          />
        )}
        {page === "submit" && (
          <JobSubmit
            jobs={jobs}
            onJobSubmit={handleJobSubmit}
            onViewHistory={() => setPage("history")}
            onUnauthorized={handleUnauthorized}
            apiStatus={apiStatus}
          />
        )}
        {page === "history" && (
          <JobList jobs={jobs} onNewTask={() => setPage("submit")} />
        )}
      </main>
    </div>
  );
}
