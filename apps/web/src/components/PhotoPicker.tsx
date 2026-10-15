import { useEffect, useMemo, useRef } from 'react';
import { Camera, X } from 'lucide-react';
import { mediaUrl } from '../lib/api';

/** Pick up to `max` photos (camera or gallery) with thumbnails; the parent uploads them. */
export function PhotoPicker({ files, onChange, max = 5, label = 'Add photo' }: { files: File[]; onChange(files: File[]): void; max?: number; label?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  return (
    <div className="flex flex-wrap gap-2">
      {urls.map((u, i) => (
        <span key={u} className="relative">
          <img src={u} alt={`Photo ${i + 1}`} className="size-20 rounded-xl object-cover" />
          <button
            type="button"
            aria-label="Remove photo"
            onClick={() => onChange(files.filter((_, j) => j !== i))}
            className="absolute -top-1.5 -right-1.5 flex size-6 items-center justify-center rounded-full bg-slate-900 text-white"
          >
            <X className="size-3.5" />
          </button>
        </span>
      ))}
      {files.length < max && (
        <button
          type="button"
          onClick={() => ref.current?.click()}
          className="flex size-20 flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-slate-300 text-xs text-slate-600"
        >
          <Camera className="size-6 text-fixora-blue" aria-hidden />
          {label}
        </button>
      )}
      <input
        ref={ref}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = '';
          onChange([...files, ...picked].slice(0, max));
        }}
      />
    </div>
  );
}

/** Uploaded photos as tappable thumbnails. */
export function PhotoStrip({ photos, alt }: { photos: string[]; alt: string }) {
  if (photos.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {photos.map((p, i) => (
        <a key={p} href={mediaUrl(p)!} target="_blank" rel="noopener noreferrer">
          <img src={mediaUrl(p)!} alt={`${alt} ${i + 1}`} className="size-20 rounded-xl object-cover" loading="lazy" />
        </a>
      ))}
    </div>
  );
}
