import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/classicTheme.css';

if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        const notifyUpdate = () => {
          window.dispatchEvent(new CustomEvent('barakah:sw-update-available', { detail: { registration: reg } }));
        };
        if (reg.waiting && navigator.serviceWorker.controller) {
          notifyUpdate();
        }
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              notifyUpdate();
            }
          });
        });
      })
      .catch(() => {});
  });
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
