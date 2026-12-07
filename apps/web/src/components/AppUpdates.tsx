import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, RefreshCw, Smartphone } from 'lucide-react';
import { Button } from '@fixora/ui';
import { trustApi } from '../lib/endpoints';
import { isNativeApp, nativeState } from '../lib/nativeApp';
import { Dialog } from './Dialog';

/** "1.5.15" < "1.5.16" (missing parts count as 0). */
export function olderThan(a: string, b: string) {
  if (!a || !b) return false;
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}

const store = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const save = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};
const DAY = 24 * 60 * 60_000;

/**
 * App-wide update prompts:
 *  - inside the Android / iPhone app: "Update RapidFix" when the store has a newer version
 *    (Admin → Settings → app.latestVersion.*); blocking below app.minVersion.*;
 *  - everywhere: "A new version is ready — Refresh" after the website is redeployed;
 *  - phone browsers: a one-time "Get the RapidFix app" with the right store link.
 */
export function AppUpdates() {
  const cfg = useQuery({ queryKey: ['app-config'], queryFn: trustApi.appConfig, staleTime: 10 * 60_000 }).data;
  const [dismissed, setDismissed] = useState(false);
  const [newBuild, setNewBuild] = useState(false);
  const [getApp, setGetApp] = useState(false);
  const [now] = useState(() => Date.now());

  // 1. Native app older than the store version.
  const native = isNativeApp() ? nativeState() : null;
  const info = native && cfg?.app ? cfg.app[native.platform] : undefined;
  const forced = !!(native && info?.min && olderThan(native.version, info.min));
  const outdated = !!(native && info && olderThan(native.version, info.latest));
  const snoozed = Number(store(`rapidfix.updateSnooze.${info?.latest}`) ?? 0) > now;
  const showUpdate = outdated && (forced || (!dismissed && !snoozed));

  // 2. Website redeployed while this page was open.
  useEffect(() => {
    let first: string | null = null;
    const check = async () => {
      try {
        const r = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
        if (!r.ok) return;
        const { build } = (await r.json()) as { build?: string };
        if (!build) return;
        if (first === null) first = build;
        else if (build !== first) setNewBuild(true);
      } catch {
        /* offline */
      }
    };
    void check();
    const id = window.setInterval(check, 5 * 60_000);
    const onVis = () => document.visibilityState === 'visible' && void check();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  // 3. Phone browser (not the app): suggest the app once a week, on customer pages.
  useEffect(() => {
    if (isNativeApp()) return;
    const ua = navigator.userAgent;
    if (!/Android|iPhone|iPad/i.test(ua)) return;
    if (/^\/(admin|technician|partner|login|delete-account|privacy|terms)/.test(window.location.pathname)) return;
    if (Number(store('rapidfix.getAppSeen') ?? 0) > Date.now() - 7 * DAY) return;
    const t = window.setTimeout(() => setGetApp(true), 8000);
    return () => window.clearTimeout(t);
  }, []);

  const browserPlatform = /iPhone|iPad/i.test(typeof navigator !== 'undefined' ? navigator.userAgent : '') ? 'ios' : 'android';
  const storeLink = (p: 'android' | 'ios') => cfg?.app?.[p].store ?? (p === 'ios' ? 'https://apps.apple.com/in/app/id6819501405' : 'https://play.google.com/store/apps/details?id=in.rapidfix.app');

  if (showUpdate && native && info) {
    return (
      <Dialog
        open
        variant="center"
        dismissible={!forced}
        onClose={() => {
          setDismissed(true);
          save(`rapidfix.updateSnooze.${info.latest}`, String(Date.now() + DAY));
        }}
        title="Update RapidFix"
      >
        <div className="flex flex-col items-center gap-4 text-center">
          <span className="flex size-16 items-center justify-center rounded-2xl bg-fixora-blue-soft text-fixora-blue">
            <Download className="size-8" aria-hidden />
          </span>
          <p className="text-[15px] text-slate-600">
            A new version of RapidFix ({info.latest}) is available with improvements and fixes.
            {forced ? ' Please update to keep using the app.' : ' Update now for the best experience.'}
          </p>
          <a href={info.store} target="_blank" rel="noopener" className="w-full">
            <Button size="lg" fullWidth leftIcon={<Download className="size-5" />}>
              Update now
            </Button>
          </a>
          {!forced && (
            <button
              className="text-sm font-medium text-slate-500"
              onClick={() => {
                setDismissed(true);
                save(`rapidfix.updateSnooze.${info.latest}`, String(Date.now() + DAY));
              }}
            >
              Later
            </button>
          )}
        </div>
      </Dialog>
    );
  }

  if (newBuild) {
    return (
      <div className="fixed inset-x-3 bottom-[max(1rem,env(safe-area-inset-bottom))] z-[60] mx-auto flex max-w-md items-center gap-3 rounded-2xl bg-fixora-navy px-4 py-3 text-white shadow-raised" role="status">
        <RefreshCw className="size-5 shrink-0 text-fixora-cyan" aria-hidden />
        <span className="flex-1 text-sm font-medium">A new version of RapidFix is ready.</span>
        <button onClick={() => window.location.reload()} className="rounded-full bg-white px-4 py-1.5 text-sm font-semibold text-fixora-navy">
          Refresh
        </button>
      </div>
    );
  }

  if (getApp) {
    const close = () => {
      setGetApp(false);
      save('rapidfix.getAppSeen', String(Date.now()));
    };
    return (
      <Dialog open variant="sheet" onClose={close} title="Get the RapidFix app">
        <div className="flex flex-col items-center gap-4 text-center">
          <span className="flex size-16 items-center justify-center rounded-2xl bg-fixora-blue-soft text-fixora-blue">
            <Smartphone className="size-8" aria-hidden />
          </span>
          <p className="text-[15px] text-slate-600">Book faster, track your technician live and get instant booking alerts in the RapidFix app.</p>
          <a href={storeLink(browserPlatform)} target="_blank" rel="noopener" className="w-full" onClick={close}>
            <Button size="lg" fullWidth leftIcon={<Download className="size-5" />}>
              {browserPlatform === 'ios' ? 'Download on the App Store' : 'Get it on Google Play'}
            </Button>
          </a>
          <button className="text-sm font-medium text-slate-500" onClick={close}>
            Continue in browser
          </button>
        </div>
      </Dialog>
    );
  }
  return null;
}
