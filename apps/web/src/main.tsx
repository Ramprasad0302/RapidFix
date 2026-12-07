import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { authActions } from './store/auth';
import './index.css';

// Clickjacking guard: the CDN in front of rapidfix.in strips X-Frame-Options / frame-ancestors,
// so refuse to run inside another site's frame.
if (window.top !== window.self) {
  try {
    window.top!.location.href = window.location.href;
  } catch {
    document.documentElement.innerHTML = '';
    throw new Error('RapidFix cannot be shown inside another website.');
  }
}

// Restore the saved session from the httpOnly cookie while the splash shows.
void authActions.bootstrap();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
