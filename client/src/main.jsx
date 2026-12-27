import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
  // The first page load happens before the worker controls the page, so its scorecard fetch
  // isn't cached. Fetch the snapshot once more through the worker so offline works right away.
  const warm = () => {
    const match = new URLSearchParams(window.location.search).get('match') || 'demo';
    fetch(`/api/matches/${encodeURIComponent(match)}/live`).catch(() => {});
  };
  if (!navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener('controllerchange', warm, { once: true });
}
