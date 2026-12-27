import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { api, loadAuth, saveAuth } from './api.js';
import { reducer, initialState, derive } from './matchState.js';
import { useMatchSocket } from './useMatchSocket.js';
import Header, { alertsEnabled } from './components/Header.jsx';
import Scoreboard from './components/Scoreboard.jsx';
import Feed from './components/Feed.jsx';
import Predict from './components/Predict.jsx';
import Chat from './components/Chat.jsx';
import Ask from './components/Ask.jsx';
import Scorecard from './components/Scorecard.jsx';
import AuthDialog from './components/AuthDialog.jsx';
import AdminBar from './components/AdminBar.jsx';
import Toasts, { useToasts } from './components/Toasts.jsx';

const TABS = [
  { id: 'live', label: 'Live' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
  { id: 'scorecard', label: 'Scorecard' },
];

const matchIdFromUrl = () => new URLSearchParams(window.location.search).get('match') || 'demo';

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return matches;
}

/**
 * Wicket alert while the app is open: an on-page toast, plus a system notification when the
 * tab is in the background and alerts are on. It needs no push service, and it uses the same
 * tag as the server's Web Push message, so a fan never gets both.
 */
function wicketAlert(ball, toast) {
  const title = `WICKET! ${ball.dismissed} is out`;
  const body = `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs}) — ${ball.bowler} strikes`;
  toast({ title, body, tone: 'accent' });
  if (document.visibilityState !== 'hidden' || !alertsEnabled() || !('Notification' in window) || Notification.permission !== 'granted') return;
  navigator.serviceWorker?.ready
    .then((reg) => reg.showNotification(title, { body, tag: `wicket-${ball.matchId}-${ball.seq}`, icon: '/icon-192.png', badge: '/badge-96.png', data: { url: `/?match=${ball.matchId}` } }))
    .catch(() => {});
}

export default function App() {
  const [matchId] = useState(matchIdFromUrl);
  const [auth, setAuth] = useState(loadAuth);
  const [authOpen, setAuthOpen] = useState(false);
  const [tab, setTab] = useState(() => {
    const t = window.location.hash.replace('#', '');
    return TABS.some((x) => x.id === t) ? t : 'live';
  });
  const [state, dispatch] = useReducer(reducer, initialState);
  const [announcement, setAnnouncement] = useState('');
  const { toasts, push: toast, dismiss } = useToasts();
  const stateRef = useRef(state);
  stateRef.current = state;
  const [myPredVersion, setMyPredVersion] = useState(0);
  const wide = useMediaQuery('(min-width: 1024px)');
  const tabs = wide ? TABS.filter((t) => t.id !== 'live') : TABS;
  const activeTab = wide && tab === 'live' ? 'predict' : tab;

  const load = useCallback(async () => {
    try {
      const data = await api(`/api/matches/${encodeURIComponent(matchId)}/live`);
      dispatch({ type: 'loaded', data });
    } catch (err) {
      dispatch({ type: 'error', error: err.status === 404 ? `Match "${matchId}" was not found.` : err.message });
    }
  }, [matchId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${tab}`);
  }, [tab]);

  // Validate a stored token once; drop it if the server no longer accepts it.
  useEffect(() => {
    if (!auth?.token) return;
    api('/api/auth/me', { token: auth.token })
      .then((r) => { if (r?.user) setAuth((a) => ({ ...a, user: r.user })); })
      .catch((err) => { if (err.status === 401) { setAuth(null); saveAuth(null); } });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshSide = useCallback(async () => {
    // Chat and leaderboard updates aren't replayed, so catch up on them after a reconnect.
    const [chat, lb] = await Promise.all([
      api(`/api/matches/${encodeURIComponent(matchId)}/chat`).catch(() => null),
      api(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`).catch(() => null),
    ]);
    if (chat) dispatch({ type: 'chat_history', messages: chat.messages });
    if (lb) dispatch({ type: 'leaderboard', leaderboard: lb.leaderboard });
  }, [matchId]);

  const onMessage = useCallback((msg) => {
    switch (msg.type) {
      case 'hello':
        // The server has no ball as new as ours (e.g. it was reset): reload the scorecard.
        if (msg.resync) load();
        break;
      case 'gap':
        // Some missed balls were pruned from history: the snapshot is the source of truth.
        load();
        break;
      case 'replay_done':
        if (msg.reconnect) refreshSide();
        break;
      case 'new_game':
        if (msg.innings) dispatch({ type: 'new_game', innings: msg.innings });
        toast({ title: `New game started (game ${msg.game})`, body: 'Predictions are open for the first over.' });
        break;
      case 'fatal':
        toast({ title: 'Live updates stopped', body: 'This match is no longer available.' });
        break;
      case 'ball':
        dispatch({ type: 'ball', ball: msg });
        if (msg.isWicket) {
          setAnnouncement(`Wicket! ${msg.dismissed} out. ${msg.battingTeam} ${msg.score.runs} for ${msg.score.wickets}.`);
          // Only fresh wickets: balls replayed after a long disconnect don't set off a burst of alerts.
          if (stateRef.current.status === 'ready' && msg.seq > stateRef.current.lastSeq && Date.now() - msg.ts < 60_000) wicketAlert(msg, toast);
        }
        else if (msg.runsBat === 6 || msg.runsBat === 4) setAnnouncement(`${msg.runsBat === 6 ? 'Six' : 'Four'} by ${msg.batter}. ${msg.battingTeam} ${msg.score.runs} for ${msg.score.wickets}.`);
        if (msg.gameResult) toast({ title: 'Match result', body: msg.gameResult, tone: 'accent' });
        break;
      case 'commentary':
        dispatch({ type: 'commentary', seq: msg.ballSeq, text: msg.text, source: msg.source });
        break;
      case 'chat':
        dispatch({ type: 'chat', message: msg.message });
        break;
      case 'leaderboard':
        dispatch({ type: 'leaderboard', leaderboard: msg.leaderboard });
        break;
      case 'innings_summary':
        dispatch({ type: 'summary', summary: msg });
        toast({ title: `Innings over: ${msg.battingTeam} ${msg.score}`, body: msg.highlights?.[0], tone: 'accent' });
        break;
      case 'over_complete':
        dispatch({ type: 'over_complete', data: msg });
        setMyPredVersion((v) => v + 1);
        break;
      default:
    }
  }, [toast, load, refreshSide]);

  const wsStatus = useMatchSocket({
    matchId,
    enabled: state.status === 'ready',
    getLastSeq: () => stateRef.current.lastSeq,
    onMessage,
  });

  const derived = useMemo(() => derive(state), [state]);

  const onAuth = (a) => {
    setAuth(a);
    saveAuth(a);
    setAuthOpen(false);
    toast({ title: `Welcome, ${a.user.name}!`, body: 'You can now predict overs and chat.' });
  };
  const logout = () => { setAuth(null); saveAuth(null); };
  const needLogin = () => setAuthOpen(true);

  if (state.status === 'loading') {
    return (
      <div className="app">
        <Header status="connecting" auth={auth} onLogin={needLogin} onLogout={logout} />
        <main className="main" aria-busy="true">
          <div className="card skeleton score-skeleton" aria-label="Loading live score" />
          <div className="card skeleton" style={{ height: 220 }} />
        </main>
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="app">
        <Header status="offline" auth={auth} onLogin={needLogin} onLogout={logout} />
        <main className="main">
          <div className="card state-card" role="alert">
            <h2>Couldn't load the match</h2>
            <p className="muted">{state.error}</p>
            <button type="button" className="btn primary" onClick={() => { dispatch({ type: 'retry' }); load(); }}>Try again</button>
          </div>
        </main>
      </div>
    );
  }

  const panel = {
    live: <Feed balls={state.balls} />,
    predict: (
      <Predict
        matchId={matchId}
        open={derived.open}
        board={derived.board}
        auth={auth}
        leaderboard={state.leaderboard}
        lastOver={state.lastOver}
        version={myPredVersion}
        onNeedLogin={needLogin}
        toast={toast}
      />
    ),
    chat: <Chat matchId={matchId} messages={state.chat} auth={auth} onNeedLogin={needLogin} />,
    ask: <Ask matchId={matchId} />,
    scorecard: <Scorecard innings={derived.scorecard} summaries={state.summaries} result={derived.board?.result} />,
  }[activeTab];

  const tabNav = (
    <nav className="tabs" role="tablist" aria-label="Match sections" style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`tab-${t.id}`}
          aria-selected={activeTab === t.id}
          aria-controls="panel"
          tabIndex={activeTab === t.id ? 0 : -1}
          className={`tab ${activeTab === t.id ? 'active' : ''}`}
          onClick={() => setTab(t.id)}
          onKeyDown={(e) => {
            const i = tabs.findIndex((x) => x.id === activeTab);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
              setTab(next.id);
              document.getElementById(`tab-${next.id}`)?.focus();
            }
          }}
        >
          {t.label}
          {t.id === 'chat' && activeTab !== 'chat' && state.chat.length > 0 && <span className="dot" aria-hidden="true" />}
        </button>
      ))}
    </nav>
  );
  const tabPanel = (
    <section id="panel" role="tabpanel" aria-labelledby={`tab-${activeTab}`} className="panel" tabIndex={-1}>
      {panel}
    </section>
  );
  const top = (
    <>
      {state.offlineSnapshot && (
        <div className="banner" role="status">You're offline — showing the last saved scorecard. It will catch up automatically.</div>
      )}
      <Scoreboard board={derived.board} match={state.match} flash={state.flash} />
      {auth?.user?.role === 'admin' && <AdminBar matchId={matchId} token={auth.token} toast={toast} />}
    </>
  );

  return (
    <div className="app">
      <a className="skip-link" href="#panel">Skip to content</a>
      <Header status={wsStatus} auth={auth} onLogin={needLogin} onLogout={logout} matchId={matchId} toast={toast} />
      {wide ? (
        <main className="main wide">
          <div className="col">
            {top}
            <Feed balls={state.balls} />
          </div>
          <div className="col side">
            {tabNav}
            {tabPanel}
          </div>
        </main>
      ) : (
        <main className="main">
          {top}
          {tabNav}
          {tabPanel}
        </main>
      )}
      <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
      <Toasts toasts={toasts} onDismiss={dismiss} />
      {authOpen && <AuthDialog onClose={() => setAuthOpen(false)} onAuth={onAuth} />}
    </div>
  );
}
