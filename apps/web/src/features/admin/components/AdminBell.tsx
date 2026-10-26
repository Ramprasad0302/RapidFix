import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import type { Role } from '@fixora/shared-types';
import { notificationLink } from '@fixora/shared-utils';
import { cx } from '@fixora/ui';
import { notificationApi } from '../../../lib/endpoints';
import { timeAgo } from '../../../lib/format';

/** Top-bar bell for staff: unread badge, and a panel with the latest notifications (opening it marks them read). */
export function AdminBell({ role }: { role: Role | undefined }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const unread = useQuery({ queryKey: ['notifications', 'unread'], queryFn: notificationApi.unreadCount, refetchInterval: 60_000 }).data?.count ?? 0;
  const list = useQuery({ queryKey: ['notifications', 'list'], queryFn: notificationApi.list, enabled: open });
  const readAll = useMutation({
    mutationFn: notificationApi.readAll,
    onSuccess: () => qc.setQueryData(['notifications', 'unread'], { count: 0 }),
  });

  const hasUnread = list.data?.some((n) => !n.readAt);
  const markAllRead = readAll.mutate;
  useEffect(() => {
    if (open && hasUnread) markAllRead();
  }, [open, hasUnread, markAllRead]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        className="relative flex size-10 items-center justify-center rounded-full text-slate-700 hover:bg-slate-100"
      >
        <Bell className="size-5.5" aria-hidden />
        {unread > 0 && (
          <span className="absolute top-1 right-1 flex min-w-4.5 items-center justify-center rounded-full bg-danger px-1 text-[10px] leading-4.5 font-bold text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          className="fixed top-[calc(env(safe-area-inset-top)+68px)] right-3 left-3 z-40 flex max-h-[70vh] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl sm:absolute sm:top-12 sm:left-auto sm:right-0 sm:w-96"
        >
          <p className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-900">Notifications</p>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {list.isPending && <p className="px-4 py-6 text-center text-sm text-slate-500">Loading…</p>}
            {list.isError && !list.data && (
              <button type="button" onClick={() => void list.refetch()} className="w-full px-4 py-6 text-center text-sm text-fixora-blue">
                Couldn’t load notifications. Tap to retry.
              </button>
            )}
            {list.isSuccess && list.data.length === 0 && <p className="px-4 py-8 text-center text-sm text-slate-500">No notifications yet.</p>}
            <ul>
              {list.data?.slice(0, 30).map((n) => (
                <li key={n.id} className="border-b border-slate-100 last:border-0">
                  <Link
                    to={role ? notificationLink(role, n.type, n.data) : '/admin'}
                    onClick={() => setOpen(false)}
                    className={cx('block px-4 py-3 hover:bg-slate-50', !n.readAt && 'bg-fixora-blue-soft/60')}
                  >
                    <span className="flex items-start justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900">{n.title}</span>
                      <span className="shrink-0 text-xs text-slate-400">{timeAgo(n.createdAt)}</span>
                    </span>
                    <span className="mt-0.5 block text-sm text-slate-600">{n.body}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
