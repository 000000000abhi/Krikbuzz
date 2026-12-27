import { buildScoreboard, buildScorecard, openOverFor } from '@shared/cricket.js';

export const initialState = {
  status: 'loading', // loading | ready | error
  error: null,
  offlineSnapshot: false,
  match: null,
  balls: [], // current game only, ascending seq
  lastSeq: 0,
  summaries: [],
  leaderboard: [],
  chat: [],
  lastOver: null,
  flash: null,
  openOverride: null, // server-announced open over (admin "new game") until the next ball
};

const MAX_CHAT = 100;

export function reducer(state, action) {
  switch (action.type) {
    case 'loaded': {
      const { match, summaries, leaderboard, chat, __offline } = action.data;
      const snapLast = action.data.balls.length ? action.data.balls[action.data.balls.length - 1].seq : (action.data.latestSeq ?? action.data.scoreboard?.lastSeq ?? 0);
      // Keep live balls that arrived while the snapshot was in flight (same game, newer seq),
      // so a reload during live play never drops a delivery.
      const game = action.data.balls[0]?.game;
      const newer = state.balls.filter((b) => b.seq > snapLast && (game === undefined || b.game === game));
      const balls = [...action.data.balls, ...newer];
      const lastSeq = balls.length ? balls[balls.length - 1].seq : snapLast;
      const serverOpen = newer.length ? null : action.data.open || null; // stale if balls arrived since
      return { ...state, status: 'ready', error: null, offlineSnapshot: Boolean(__offline), match, balls, lastSeq, summaries, leaderboard, chat, openOverride: serverOpen };
    }
    case 'error':
      return state.status === 'ready' ? state : { ...state, status: 'error', error: action.error };
    case 'retry':
      return { ...state, status: 'loading', error: null };
    case 'chat_history':
      return { ...state, chat: action.messages.slice(-MAX_CHAT) };
    case 'ball': {
      const ball = action.ball;
      if (ball.seq <= state.lastSeq) return state; // duplicate or already applied
      const sameGame = !state.balls.length || state.balls[0].game === ball.game;
      const balls = sameGame ? [...state.balls, ball] : [ball];
      const flash = ball.isWicket ? 'W' : ball.runsBat === 6 ? '6' : ball.runsBat === 4 ? '4' : null;
      return { ...state, balls, lastSeq: ball.seq, flash: flash ? { kind: flash, seq: ball.seq } : state.flash, offlineSnapshot: false, openOverride: null };
    }
    case 'commentary':
      return { ...state, balls: state.balls.map((b) => (b.seq === action.seq ? { ...b, commentary: action.text, commentarySource: action.source } : b)) };
    case 'chat':
      if (state.chat.some((m) => m.id === action.message.id)) return state;
      return { ...state, chat: [...state.chat, action.message].slice(-MAX_CHAT) };
    case 'leaderboard':
      return { ...state, leaderboard: action.leaderboard };
    case 'summary':
      return { ...state, summaries: [action.summary, ...state.summaries.filter((s) => s.innings !== action.summary.innings)].slice(0, 6) };
    case 'new_game':
      return { ...state, openOverride: { innings: action.innings, over: 0 } };
    case 'over_complete':
      return { ...state, lastOver: action.data };
    default:
      return state;
  }
}

export function derive(state) {
  if (!state.match) return { board: null, scorecard: [], open: null };
  const board = buildScoreboard(state.match, state.balls, state.match.maxOvers);
  const scorecard = buildScorecard(state.balls);
  const last = state.balls[state.balls.length - 1] || null;
  // The server's view wins when it announced one (e.g. after an admin "new game").
  const open = state.openOverride || openOverFor(last, state.match.maxOvers);
  return { board, scorecard, open, last };
}
